#!/bin/sh
# 恢复数据库：在 postgres 容器里跑（deploy/restore.sh 用 `docker compose exec -T postgres sh -c "<本脚本>"`，备份的
# database.dump 从标准输入送进来）。只往刚初始化的空库里导（初始化脚本已按恢复回来的口令建好两个角色）：
# 库里已经有表就拒绝，不覆盖。整份在一个事务里导（--single-transaction），中途出错什么都不留。
# 导完 ANALYZE，再逐表数行写到标准输出（和备份时的 counts.tsv 同样格式），restore.sh 拿去比。
set -eu

DB="${KNOWWORK_DB:-knowwork}"
SUPERUSER="${KNOWWORK_DB_SUPERUSER:-postgres}"

fail() { printf '[restore-db] %s\n' "$*" >&2; exit "${2:-1}"; }

TABLES="FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'"

existing="$(psql -X -At -v ON_ERROR_STOP=1 -U "$SUPERUSER" -d "$DB" -c "SELECT count(*) $TABLES")" \
  || fail "连不上库 ${DB}"
[ "$existing" = 0 ] || fail "库 ${DB} 里已经有 ${existing} 张表：恢复只往刚初始化的空库里导" 3

pg_restore -U "$SUPERUSER" -d "$DB" --exit-on-error --single-transaction || fail "导入数据库失败（上面是 pg_restore 的输出）"
psql -X -q -v ON_ERROR_STOP=1 -U "$SUPERUSER" -d "$DB" -c "ANALYZE" >/dev/null
psql -X -q -At -v ON_ERROR_STOP=1 -U "$SUPERUSER" -d "$DB" <<SQL
SELECT format('SELECT %L || E''\\t'' || count(*) FROM %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname)
  $TABLES
 ORDER BY n.nspname, c.relname
\gexec
SQL
