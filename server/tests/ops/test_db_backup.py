"""备份恢复里的数据库部分（deploy/postgres/backup 下的 dump.sh、restore-db.sh）：用测试的嵌入式 PostgreSQL 真跑。

照生产的样子建库（表的属主角色、应用角色、库与 public 模式的权限照初始化脚本，表由真迁移建出、带行级安全与授权），
导出时同一个快照里数行：导出期间还有人在写，数出来的仍是快照那一刻的，导回刚初始化的空库后逐表完全相等；
属主、行级安全、策略、应用账号的权限与默认权限都原样回来；往已经有表的库里导拒绝。"""

import asyncio
import os
import subprocess
import uuid
from pathlib import Path

import pgserver
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from knowwork_server.db.migrate import upgrade_to_head

pytestmark = pytest.mark.anyio

REPO = Path(__file__).resolve().parents[3]
SCRIPTS = REPO / "deploy" / "postgres" / "backup"
PGBIN = Path(pgserver.__file__).parent / "pginstall" / "bin"


def socket_dir(database_url: str) -> str:
    return database_url.split("host=")[1]


def url_of(database_url: str, database: str, user: str = "postgres") -> str:
    return database_url.replace("postgres@", f"{user}@", 1).replace("/postgres?", f"/{database}?")


async def run(admin, *statements: str) -> None:
    async with admin.connect() as connection:
        for statement in statements:
            await connection.execute(text(statement))


async def like_initdb(admin, database_url: str, name: str, owner: str, app: str) -> None:
    """照 deploy/postgres/initdb/10-knowwork-roles.sh 建一个空库。"""
    await run(admin, f'CREATE DATABASE "{name}"')
    db = create_async_engine(url_of(database_url, name), isolation_level="AUTOCOMMIT")
    await run(db, f'ALTER DATABASE "{name}" OWNER TO {owner}', f'REVOKE ALL ON DATABASE "{name}" FROM PUBLIC',
              f'GRANT CONNECT ON DATABASE "{name}" TO {app}', f"ALTER SCHEMA public OWNER TO {owner}",
              "REVOKE CREATE ON SCHEMA public FROM PUBLIC", f"GRANT USAGE ON SCHEMA public TO {app}")
    await db.dispose()


async def rows(url: str, sql: str) -> list[tuple]:
    engine = create_async_engine(url)
    async with engine.connect() as connection:
        found = [tuple(row) for row in (await connection.execute(text(sql))).all()]
    await engine.dispose()
    return found


def script_env(database_url: str, database: str, work: Path, extra_path: Path | None = None) -> dict[str, str]:
    path = os.pathsep.join([*([str(extra_path)] if extra_path else []), str(PGBIN), os.environ["PATH"]])
    return {**os.environ, "PATH": path, "PGHOST": socket_dir(database_url), "KNOWWORK_DB": database,
            "KNOWWORK_DB_SUPERUSER": "postgres", "KNOWWORK_BACKUP_WORK": str(work)}


def parse_tsv(content: str) -> dict[str, str]:
    return dict(line.split("\t", 1) for line in content.splitlines() if line)


@pytest.fixture
async def cluster(database_url):
    """两个角色、两个库（源库迁移到最新、目标库空的），测完全部删掉。"""
    tag = uuid.uuid4().hex[:8]
    owner, app, source, target = f"kwo_{tag}", f"kwa_{tag}", f"bk_src_{tag}", f"bk_dst_{tag}"
    admin = create_async_engine(database_url, isolation_level="AUTOCOMMIT")
    await run(admin, f"CREATE ROLE {owner} LOGIN NOSUPERUSER NOBYPASSRLS",
              f"CREATE ROLE {app} LOGIN NOSUPERUSER NOBYPASSRLS")
    await like_initdb(admin, database_url, source, owner, app)
    await like_initdb(admin, database_url, target, owner, app)
    await upgrade_to_head(url_of(database_url, source, owner), app_role=app)
    yield {"owner": owner, "app": app, "source": source, "target": target}
    await run(admin, f'DROP DATABASE "{source}" WITH (FORCE)', f'DROP DATABASE "{target}" WITH (FORCE)',
              f"DROP ROLE {app}", f"DROP ROLE {owner}")
    await admin.dispose()


def concurrent_writer(directory: Path, database: str) -> Path:
    """替身 pg_dump：真正导出之前先往库里再写几行（模拟导出期间还有人在写），再交给真的 pg_dump。"""
    directory.mkdir()
    shim = directory / "pg_dump"
    shim.write_text(f"""#!/bin/sh
"{PGBIN}/psql" -X -q -U postgres -d {database} -c \\
  "INSERT INTO host_storage_record (unit, table_name, key, value) VALUES ('u1', 't', 'late-1', '1'), ('u1', 't', 'late-2', '2')"
exec "{PGBIN}/pg_dump" "$@"
""")
    shim.chmod(0o755)
    return directory


async def test_a_dump_restores_into_a_fresh_database_with_exactly_the_snapshot_counts(database_url, cluster, tmp_path):
    source, target = cluster["source"], cluster["target"]
    admin = create_async_engine(url_of(database_url, source), isolation_level="AUTOCOMMIT")
    await run(admin, "INSERT INTO host_storage_unit (name, version) VALUES ('u1', 1)",
              *[f"INSERT INTO host_storage_record (unit, table_name, key, value) VALUES ('u1', 't', 'k{i}', '{i}')"
                for i in range(5)])
    await admin.dispose()

    dump = tmp_path / "database.dump"
    work = tmp_path / "work"
    with dump.open("wb") as out:
        done = await asyncio.to_thread(subprocess.run, ["sh", str(SCRIPTS / "dump.sh")], stdout=out,
                                       stderr=subprocess.PIPE,
                                       env=script_env(database_url, source, work, concurrent_writer(tmp_path / "shim",
                                                                                                   source)))
    assert done.returncode == 0, done.stderr.decode()
    counts = parse_tsv((work / "counts.tsv").read_text())
    meta = parse_tsv((work / "meta.tsv").read_text())
    assert counts["public.host_storage_record"] == "5", "数的是快照那一刻：导出期间写的两行不算"
    assert (await rows(url_of(database_url, source), "SELECT count(*) FROM host_storage_record")) == [(7,)]
    versions = await rows(url_of(database_url, source), "SELECT version_num FROM alembic_version ORDER BY 1")
    assert meta["alembic"] == ",".join(v for (v,) in versions) and meta["postgres"]

    with dump.open("rb") as source_dump:
        restored = await asyncio.to_thread(subprocess.run, ["sh", "-c", (SCRIPTS / "restore-db.sh").read_text()],
                                           stdin=source_dump, capture_output=True,
                                           env=script_env(database_url, target, tmp_path / "unused"))
    assert restored.returncode == 0, restored.stderr.decode()
    assert parse_tsv(restored.stdout.decode()) == counts, "导回以后逐表行数和快照完全相等"

    for sql in ("SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
                ("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class "
                 "WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1"),
                "SELECT tablename, policyname, cmd, qual FROM pg_policies ORDER BY 1, 2",
                (f"SELECT table_name, privilege_type FROM information_schema.role_table_grants "
                 f"WHERE grantee = '{cluster['app']}' ORDER BY 1, 2"),
                "SELECT defaclrole::regrole::text, defaclobjtype, defaclacl::text FROM pg_default_acl ORDER BY 1, 2"):
        assert await rows(url_of(database_url, target), sql) == await rows(url_of(database_url, source), sql), sql
    assert {owner for _, owner in await rows(url_of(database_url, target),
            "SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public'")} == {cluster["owner"]}

    with dump.open("rb") as source_dump:
        again = await asyncio.to_thread(subprocess.run, ["sh", "-c", (SCRIPTS / "restore-db.sh").read_text()],
                                        stdin=source_dump, capture_output=True,
                                        env=script_env(database_url, target, tmp_path / "unused"))
    assert again.returncode == 3 and "已经有" in again.stderr.decode(), "库里有表就拒绝，不覆盖"


async def test_a_database_that_cannot_be_reached_fails_without_hanging(database_url, tmp_path):
    done = await asyncio.to_thread(subprocess.run, ["sh", str(SCRIPTS / "dump.sh")], capture_output=True, timeout=120,
                                   env=script_env(database_url, f"missing_{uuid.uuid4().hex[:6]}", tmp_path / "w"))
    assert done.returncode != 0 and "快照" in done.stderr.decode()
