#!/bin/sh
# 备份数据库：在 postgres 容器里跑（deploy/backup.sh 用 `docker compose exec -T postgres sh -s` 把本脚本送进来）。
#
# 同一个快照里：导出整库（pg_dump -Fc，写到标准输出）、数各表行数、记下迁移版本，恢复后逐表比对（restore-db.sh）。
# 做法照 PostgreSQL 官方的快照导出：psql 开一个只读的可重复读事务、pg_export_snapshot() 导出快照编号，pg_dump 用
# --snapshot 接这个快照；导完再在同一个事务里数行。不停机：导出期间照常读写，导出的和数出来的都是快照那一刻的。
# 行数与版本写到 $KNOWWORK_BACKUP_WORK/counts.tsv、meta.tsv，backup.sh 再取。
set -eu

DB="${KNOWWORK_DB:-knowwork}"
SUPERUSER="${KNOWWORK_DB_SUPERUSER:-postgres}"
WORK="${KNOWWORK_BACKUP_WORK:-/tmp/knowwork-backup}"
WAIT_SECONDS=60

fail() { printf '[backup-db] %s\n' "$*" >&2; exit 1; }

rm -rf "$WORK"
mkdir -p "$WORK"
chmod 700 "$WORK"

# 超级用户不受行级安全限制，数出来的是全部行。先生成「每张表一条 count」再经 psql 的 \gexec 逐条执行（同一个事务、
# 同一个快照；不用 query_to_xml，那个要库编译时带 libxml）。表名经 %I 转义；只数普通表（分区的数据在各分区里）
psql -X -q -At -v ON_ERROR_STOP=1 -U "$SUPERUSER" -d "$DB" > "$WORK/psql.out" 2> "$WORK/psql.err" <<SQL &
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;
\o $WORK/snapshot.tmp
SELECT pg_export_snapshot();
\o
\! mv "$WORK/snapshot.tmp" "$WORK/snapshot"
\! i=0; while [ ! -e "$WORK/dump.done" ] && [ \$i -lt 86400 ]; do sleep 1; i=\$((i + 1)); done
\o $WORK/counts.tsv
SELECT format('SELECT %L || E''\\t'' || count(*) FROM %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
 ORDER BY n.nspname, c.relname
\gexec
\o $WORK/meta.tsv
SELECT CASE WHEN to_regclass('public.alembic_version') IS NULL THEN 'SELECT ''alembic'' || E''\\t'''
       ELSE 'SELECT ''alembic'' || E''\\t'' || coalesce(string_agg(version_num, '','' ORDER BY version_num), '''') '
            || 'FROM public.alembic_version' END
\gexec
SELECT 'postgres' || E'\\t' || current_setting('server_version');
SELECT 'database_bytes' || E'\\t' || pg_database_size(current_database());
\o
COMMIT;
SQL
psql_pid=$!

waited=0
while [ ! -e "$WORK/snapshot" ]; do
  if ! kill -0 "$psql_pid" 2>/dev/null; then
    cat "$WORK/psql.err" >&2
    fail "没能开出快照（库 ${DB} 连得上吗？）"
  fi
  [ "$waited" -lt "$WAIT_SECONDS" ] || { kill "$psql_pid" 2>/dev/null || true; fail "等了 ${WAIT_SECONDS} 秒还没开出快照"; }
  sleep 1
  waited=$((waited + 1))
done

status=0
pg_dump -U "$SUPERUSER" -d "$DB" -Fc --snapshot="$(tr -d '[:space:]' < "$WORK/snapshot")" || status=$?
touch "$WORK/dump.done"
wait "$psql_pid" || { cat "$WORK/psql.err" >&2; [ "$status" -ne 0 ] || status=1; }
[ "$status" -eq 0 ] || fail "导出数据库失败（退出码 ${status}）"
