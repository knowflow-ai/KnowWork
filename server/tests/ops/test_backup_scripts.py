"""deploy/backup.sh、restore.sh 的流程（docker 用替身，记下每次调用；数据库与文件导出导入各自另有真跑的测试）：

备份：数据库没起来不备；各部分取齐、清单与校验和写好、目录只有自己能读；宿主暂停只在打包宿主数据那一会儿，出错也会恢复运行；
没做完的改名成 .failed；只留最近几份，只删本脚本建的完整备份。
恢复：校验和不对不动手；备份比安装包新的拒绝；这台已有数据要确认（或 --yes）才删；按顺序放回密钥与宿主数据 → 起库与存储 →
导回数据库并逐表比行数（对不上停下）→ 写回文件 → 交给 install.sh 起全套；恢复到新版本时版本号跟着改、补上新配置项。"""

import hashlib
import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]

FAKE_DOCKER = r"""#!/bin/sh
echo "docker $*" >> "$FAKE_LOG"
if [ "$1" = volume ]; then
  case "$2" in
    ls) [ -f "$FAKE_VOLUMES" ] && cat "$FAKE_VOLUMES"; exit 0 ;;
    rm) grep -vx "$3" "$FAKE_VOLUMES" > "$FAKE_VOLUMES.tmp" || true; mv "$FAKE_VOLUMES.tmp" "$FAKE_VOLUMES"; exit 0 ;;
  esac
fi
[ "$1" = compose ] || exit 0
shift
while [ $# -gt 0 ]; do
  case "$1" in -f|--project-directory|--env-file) shift 2 ;; *) break ;; esac
done
call="$*"
case "$call" in
  *"pg_database_size"*) echo "${FAKE_DB_BYTES:-1000}"; exit 0 ;;
  *"objects size"*) echo "${FAKE_FILE_BYTES:-2000}"; exit 0 ;;
  # 送进容器的脚本整段在参数里（注释里会提到别的文件名）：这两个先认
  *"postgres sh -s"*) cat > "$FAKE_DIR/dump-script"; printf 'DUMPDATA'; exit 0 ;;
  *"postgres sh -c"*)
    cat > "$FAKE_DIR/restored.dump"
    if [ -n "${FAKE_COUNTS_MISMATCH:-}" ]; then printf 'public.a\t3\npublic.b\t4\n'; else printf 'public.a\t3\npublic.b\t5\n'; fi
    exit 0 ;;
  *"pg_isready"*) [ -z "${FAKE_PG_DOWN:-}" ] || exit 1; exit 0 ;;
  *"rustfs curl"*) exit 0 ;;
  *"counts.tsv"*) printf 'public.a\t3\npublic.b\t5\n'; exit 0 ;;
  *"meta.tsv"*) printf 'alembic\t0066\npostgres\t17.6\ndatabase_bytes\t123\n'; exit 0 ;;
  *"postgres rm -rf"*) exit 0 ;;
  *"bootstrap -C /run/knowwork -cf"*) printf 'SECRETS'; exit 0 ;;
  *"bootstrap -C /run/knowwork -xf"*) cat > "$FAKE_DIR/secrets-in"; exit 0 ;;
  *"runtime-host -C /data/dsh -cf"*) [ "${FAKE_FAIL:-}" != host ] || exit 1; printf 'HOSTDATA'; exit 0 ;;
  *"runtime-host -C /data/dsh -xf"*) cat > "$FAKE_DIR/host-in"; exit 0 ;;
  *"objects export"*) [ "${FAKE_FAIL:-}" != files ] || exit 1; printf 'FILES'; echo '导出对象 2 个，共 5 字节' >&2; exit 0 ;;
  *"objects import"*) cat > "$FAKE_DIR/files-in"; echo '写回对象 2 个' >&2; exit 0 ;;
  *"ps --status running --services"*) echo runtime-host; exit 0 ;;
esac
exit 0
"""

FAKE_INSTALL = r"""#!/bin/sh
echo "install.sh $*" >> "$FAKE_LOG"
"""


def write(path: Path, content: str, mode: int = 0o644) -> None:
    path.write_text(content)
    path.chmod(mode)


@pytest.fixture
def deploy(tmp_path):
    """一个部署目录：两个脚本与数据库那两个脚本原样拷过来，install.sh 与 docker 换成替身。"""
    root = tmp_path / "deploy"
    (root / "postgres" / "backup").mkdir(parents=True)
    for name in ("backup.sh", "restore.sh"):
        shutil.copy(REPO / "deploy" / name, root / name)
    for name in ("dump.sh", "restore-db.sh"):
        shutil.copy(REPO / "deploy" / "postgres" / "backup" / name, root / "postgres" / "backup" / name)
    write(root / ".env.example", "KNOWWORK_VERSION=v0.1.6\nKNOWWORK_PORT=8080\n")
    write(root / ".env", "KNOWWORK_VERSION=v0.1.6\nKNOWWORK_RUSTFS_ACCESS_KEY=ak\nKNOWWORK_RUSTFS_SECRET_KEY=sk\n"
                         "KNOWWORK_PUBLIC_BASE_URL=http://10.0.0.5:8080\n", 0o600)
    write(root / "install.sh", FAKE_INSTALL, 0o755)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    write(bin_dir / "docker", FAKE_DOCKER, 0o755)
    fake = tmp_path / "fake"
    fake.mkdir()
    return root


def run(deploy: Path, script: str, *args: str, **env: str) -> subprocess.CompletedProcess:
    tmp = deploy.parent
    environment = {**os.environ, "PATH": f"{tmp / 'bin'}{os.pathsep}{os.environ['PATH']}",
                   "FAKE_LOG": str(tmp / "calls.log"), "FAKE_DIR": str(tmp / "fake"),
                   "FAKE_VOLUMES": str(tmp / "volumes"), **env}
    # 新会话：没有控制终端，确认提示读不到人的输入（和无人值守时一样）
    return subprocess.run(["sh", str(deploy / script), *args], check=False, capture_output=True, text=True,
                          env=environment,
                          start_new_session=True, timeout=60)


def calls(deploy: Path) -> list[str]:
    log = deploy.parent / "calls.log"
    return log.read_text().splitlines() if log.exists() else []


def backups(deploy: Path) -> list[Path]:
    return sorted((deploy / "backups").glob("knowwork-*")) if (deploy / "backups").exists() else []


def made_backup(deploy: Path) -> Path:
    done = run(deploy, "backup.sh")
    assert done.returncode == 0, done.stderr
    (found,) = [path for path in backups(deploy) if not path.name.endswith(".failed")]
    return found


def test_a_backup_has_every_part_with_a_manifest_and_checksums(deploy):
    target = made_backup(deploy)
    assert oct(target.stat().st_mode & 0o777) == "0o700", "里面有主密钥：只有自己能读"
    assert (target / "database.dump").read_text() == "DUMPDATA" and (target / "files.tar").read_text() == "FILES"
    assert (target / "secrets.tar").read_text() == "SECRETS" and (target / "host-data.tar").read_text() == "HOSTDATA"
    assert (target / "env").read_text() == (deploy / ".env").read_text()
    assert (target / "database-counts.tsv").read_text() == "public.a\t3\npublic.b\t5\n"
    assert (deploy.parent / "fake" / "dump-script").read_text() == \
        (REPO / "deploy" / "postgres" / "backup" / "dump.sh").read_text(), "数据库那段脚本原样送进容器"
    manifest = (target / "manifest.txt").read_text()
    assert "version\tv0.1.6" in manifest and "alembic\t0066" in manifest and "files\t导出对象 2 个" in manifest
    for line in (target / "SHA256SUMS").read_text().splitlines():
        digest, name = line.split(maxsplit=1)
        assert hashlib.sha256((target / name.lstrip("*")).read_bytes()).hexdigest() == digest
    log = calls(deploy)
    pause = next(i for i, c in enumerate(log) if "pause runtime-host" in c and "unpause" not in c)
    host_tar = next(i for i, c in enumerate(log) if "runtime-host -C /data/dsh -cf" in c)
    unpause = next(i for i, c in enumerate(log) if "unpause runtime-host" in c)
    dump = next(i for i, c in enumerate(log) if "postgres sh -s" in c)
    files = next(i for i, c in enumerate(log) if "objects export" in c)
    assert dump < files, "先导数据库再导文件：之后新传的文件只是多出来，不会缺"
    assert pause < host_tar < unpause, "宿主只在打包宿主数据那一会儿暂停"


def test_no_backup_when_the_database_is_not_running(deploy):
    done = run(deploy, "backup.sh", FAKE_PG_DOWN="1")
    assert done.returncode != 0 and "数据库没在运行" in done.stderr
    assert backups(deploy) == []


@pytest.mark.parametrize("step", ["host", "files"])
def test_a_failed_backup_is_marked_and_the_host_is_not_left_paused(deploy, step):
    done = run(deploy, "backup.sh", FAKE_FAIL=step)
    assert done.returncode != 0
    assert [path.name.endswith(".failed") for path in backups(deploy)] == [True]
    paused = [c for c in calls(deploy) if c.endswith("pause runtime-host")]
    assert len([c for c in paused if "unpause" in c]) == len([c for c in paused if "unpause" not in c]), "暂停了就要恢复"


def test_only_the_newest_complete_backups_are_kept(deploy):
    base = deploy / "backups"
    base.mkdir()
    for name in ("knowwork-20260101-010101", "knowwork-20260102-010101", "knowwork-20260103-010101"):
        (base / name).mkdir()
        (base / name / "SHA256SUMS").write_text("")
    (base / "knowwork-20260104-010101.failed").mkdir()
    (base / "knowwork-20260105-010101").mkdir()  # 没有 SHA256SUMS：不是完整备份，不归脚本删
    (base / "notes").mkdir()
    done = run(deploy, "backup.sh", "--keep", "2")
    assert done.returncode == 0, done.stderr
    left = sorted(path.name for path in base.iterdir())
    assert left[:2] == ["knowwork-20260103-010101", "knowwork-20260104-010101.failed"]
    assert "knowwork-20260101-010101" not in left and "knowwork-20260102-010101" not in left
    assert "knowwork-20260105-010101" in left and "notes" in left and len(left) == 5


def test_a_restore_puts_everything_back_in_order_and_upgrades(deploy):
    target = made_backup(deploy)
    (deploy / ".env").unlink()  # 换了一台新机器
    write(deploy / ".env.example", "KNOWWORK_VERSION=v0.1.7\nKNOWWORK_PORT=8080\nKNOWWORK_NEW_SETTING=on\n")
    (deploy.parent / "calls.log").unlink()
    done = run(deploy, "restore.sh", str(target))
    assert done.returncode == 0, done.stderr
    env = (deploy / ".env").read_text()
    assert "KNOWWORK_VERSION=v0.1.7" in env and "KNOWWORK_RUSTFS_ACCESS_KEY=ak" in env
    assert "KNOWWORK_PUBLIC_BASE_URL=http://10.0.0.5:8080" in env and "KNOWWORK_NEW_SETTING=on" in env
    fake = deploy.parent / "fake"
    assert (fake / "secrets-in").read_text() == "SECRETS" and (fake / "host-in").read_text() == "HOSTDATA"
    assert (fake / "restored.dump").read_text() == "DUMPDATA" and (fake / "files-in").read_text() == "FILES"
    log = calls(deploy)
    order = [next(i for i, c in enumerate(log) if marker in c) for marker in
             ("bootstrap -C /run/knowwork -xf", "up -d postgres rustfs", "postgres sh -c", "objects import",
              "install.sh --timeout")]
    assert order == sorted(order), log


def test_a_backup_newer_than_the_package_is_refused(deploy):
    target = made_backup(deploy)
    write(deploy / ".env.example", "KNOWWORK_VERSION=v0.1.5\n")
    done = run(deploy, "restore.sh", str(target))
    assert done.returncode != 0 and "比这个安装包（v0.1.5）新" in done.stderr
    assert not [c for c in calls(deploy) if " up -d" in c or "-xf" in c]


def test_existing_data_is_only_wiped_after_confirmation(deploy):
    target = made_backup(deploy)
    (deploy.parent / "volumes").write_text("knowwork_pg-data\nknowwork_rustfs-data\nother_pg-data\n")
    refused = run(deploy, "restore.sh", str(target))
    assert refused.returncode != 0 and "要确认才能删现有数据" in refused.stderr
    assert (deploy.parent / "volumes").read_text().count("knowwork_") == 2, "没确认不删"
    done = run(deploy, "restore.sh", str(target), "--yes")
    assert done.returncode == 0, done.stderr
    assert (deploy.parent / "volumes").read_text() == "other_pg-data\n", "只删本套的卷"
    assert list(deploy.glob(".env.before-restore-*")), "原来的 .env 另存一份"


def test_a_restore_stops_when_the_counts_differ(deploy):
    target = made_backup(deploy)
    done = run(deploy, "restore.sh", str(target), FAKE_COUNTS_MISMATCH="1")
    assert done.returncode != 0 and "行数和备份时对不上" in done.stderr and "public.b" in done.stderr
    assert not [c for c in calls(deploy) if "objects import" in c or c.startswith("install.sh")]


def test_a_damaged_backup_is_refused_before_anything_changes(deploy):
    target = made_backup(deploy)
    (target / "files.tar").write_text("FILEZ")
    done = run(deploy, "restore.sh", str(target))
    assert done.returncode != 0 and "校验和对不上" in done.stderr
    assert not [c for c in calls(deploy) if "restore" in c or " up " in c]


def with_hooks(deploy: Path, *, hook_fails: bool = False) -> Path:
    hooks = deploy / "backup.d"
    hooks.mkdir()
    (hooks / "kb.volumes").write_text("etcd-data\nmilvus-data   # 检索引擎：恢复后从库里的正本重建\n")
    write(hooks / "kb.after-restore", f"""#!/bin/sh
echo "hook $KNOWWORK_DEPLOY_DIR $KNOWWORK_BACKUP_DIR $(pwd)" >> "$FAKE_LOG"
exit {1 if hook_fails else 0}
""", 0o755)
    return hooks


def test_extension_hooks_wipe_derived_volumes_and_run_after_the_restore(deploy):
    target = made_backup(deploy)
    with_hooks(deploy)
    (deploy.parent / "volumes").write_text("knowwork_pg-data\nknowwork_milvus-data\nknowwork_etcd-data\nother_milvus-data\n")
    done = run(deploy, "restore.sh", str(target), "--yes")
    assert done.returncode == 0, done.stderr
    assert (deploy.parent / "volumes").read_text() == "other_milvus-data\n", "派生的卷跟着本套的一起删"
    log = calls(deploy)
    install = next(i for i, c in enumerate(log) if c.startswith("install.sh"))
    hook = next(i for i, c in enumerate(log) if c.startswith("hook "))
    assert install < hook, "全套就绪以后才跑"
    assert log[hook] == f"hook {deploy} {target} {deploy}"


def test_a_failed_hook_says_the_data_is_back_and_exits_non_zero(deploy):
    target = made_backup(deploy)
    with_hooks(deploy, hook_fails=True)
    done = run(deploy, "restore.sh", str(target))
    assert done.returncode == 1
    assert "数据已经恢复好" in done.stdout and "kb.after-restore" in done.stdout


def test_files_an_extension_registers_are_backed_up_and_put_back(deploy):
    hooks = deploy / "backup.d"
    hooks.mkdir()
    (hooks / "license.files").write_text("license   # 授权文件\njdbc\nnot-there\n")
    (deploy / "license").mkdir()
    (deploy / "license" / "customer.license").write_text("LICENSE-BODY")
    target = made_backup(deploy)
    assert "extra-files.tar" in (target / "SHA256SUMS").read_text(), "也进校验和"
    shutil.rmtree(deploy / "license")  # 换了一台机器
    done = run(deploy, "restore.sh", str(target))
    assert done.returncode == 0, done.stderr
    assert (deploy / "license" / "customer.license").read_text() == "LICENSE-BODY"
    assert "license" in done.stdout


def test_a_registered_path_outside_the_deployment_is_refused(deploy):
    hooks = deploy / "backup.d"
    hooks.mkdir()
    (hooks / "bad.files").write_text("../etc\n")
    done = run(deploy, "backup.sh")
    assert done.returncode != 0 and "相对路径" in done.stderr


def test_no_backup_when_the_disk_cannot_hold_it(deploy):
    done = run(deploy, "backup.sh", FAKE_DB_BYTES=str(10**18))
    assert done.returncode != 0 and "盘只剩" in done.stderr and "--keep" in done.stderr
    assert backups(deploy) == [], "空间不够连目录都不建"
    log = calls(deploy)
    assert not [c for c in log if "postgres sh -s" in c], "没开始导"


def test_a_size_that_cannot_be_estimated_does_not_block_the_backup(deploy):
    done = run(deploy, "backup.sh", FAKE_DB_BYTES="not-a-number")
    assert done.returncode == 0, done.stderr
    assert "估不出这次备份要多大" in done.stdout
