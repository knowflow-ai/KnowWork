#!/bin/sh
# KnowWork 备份：数据库、文件、密钥、宿主数据和 .env 放进一个目录。不停机（宿主暂停几秒，见下）。
#
# 用法（在部署目录里，和 install.sh 同一个目录）：
#   ./backup.sh [--to 目录] [--keep 份数]
#   --to 目录     备份放在哪（默认本目录下的 backups/）；每次一个子目录 knowwork-<日期>-<时间>
#   --keep 份数   只留最近几份（默认 7；0 表示一份都不删）。只删本脚本建的 knowwork-* 目录
# 恢复用 restore.sh；定时备份、拷到别的机器见 guide/deploy.md「备份与恢复」。
#
# 各部分怎么取（为什么这样取见开头的注释和 deploy/postgres/backup/dump.sh）：
# - 数据库：postgres 容器里 pg_dump，同一个快照里数各表行数，恢复后逐表比对；
# - 文件：经 S3 接口整桶导出（python -m knowwork_server.ops.objects），附每个对象的大小与 sha256。借 worker 的配置起
#   临时容器跑（api 在宿主的内部网络上写死了地址，它运行时再起一个 api 容器分不到这个地址）；
# - 密钥卷：借 bootstrap 服务的挂载打包；.env 直接拷（里面有对象存储的密钥）；
# - 宿主数据：docker compose pause runtime-host 几秒再打包（会话记录正在写的话会截在半行），打完马上 unpause。
# - 扩展登记的部署目录里的文件（backup.d/*.files，每行一个相对部署目录的路径，例如授权文件目录）：打进 extra-files.tar。
# 备份目录里有主密钥和数据库口令，等于整套系统的钥匙：权限 700，拷到别处也要妥善保管。
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
# 每天的自动备份由 cron 跑，那时 PATH 只有 /usr/bin:/bin：k3s 的 kubectl、helm 在 /usr/local/bin，有的机器 docker 也在那，补上
PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/sbin"
export PATH
ENV_FILE="$SCRIPT_DIR/.env"
DUMP_SCRIPT="$SCRIPT_DIR/postgres/backup/dump.sh"
DB_WORK="/tmp/knowwork-backup"
DEFAULT_KEEP=7

log() { printf '[backup] %s\n' "$*"; }
die() { printf '[backup] 错误：%s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '4,8p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
}

env_value() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

compose_files() {
  files="$(env_value COMPOSE_FILE)"
  [ -n "$files" ] || files="docker-compose.yml"
  printf '%s\n' "$files" | tr ':' '\n'
}

# 同 install.sh：按 .env 的 COMPOSE_FILE 调 compose（sh 没有数组，倒序插到参数最前面）
compose() {
  set -- --project-directory "$SCRIPT_DIR" --env-file "$ENV_FILE" "$@"
  for file in $(compose_files | sed '1!G;h;$!d'); do
    set -- -f "$SCRIPT_DIR/$file" "$@"
  done
  docker compose "$@"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

size_of() { wc -c < "$1" | tr -d ' '; }

paused=0
target=""
finished=0

cleanup() {
  if [ "$paused" = 1 ]; then
    compose unpause runtime-host >/dev/null 2>&1 || log "注意：宿主没能恢复运行，手动执行 docker compose unpause runtime-host"
  fi
  if [ "$finished" = 0 ] && [ -n "$target" ] && [ -d "$target" ]; then
    mv "$target" "$target.failed" 2>/dev/null || true
    log "没备份完，留下的半份改名为 $(basename "$target").failed，确认不要了就删掉"
  fi
}

check_running() {
  command -v docker >/dev/null 2>&1 || die "未找到 docker"
  [ -f "$ENV_FILE" ] || die "这里没有 .env：在部署目录里（install.sh 所在的目录）运行"
  [ -f "$DUMP_SCRIPT" ] || die "缺少 $DUMP_SCRIPT：部署目录不完整"
  compose exec -T postgres pg_isready -U postgres -d knowwork -h 127.0.0.1 >/dev/null 2>&1 \
    || die "数据库没在运行：先启动服务（./install.sh 或 docker compose up -d）再备份"
  compose exec -T rustfs curl -fsS http://127.0.0.1:9000/health >/dev/null 2>&1 \
    || die "文件存储（rustfs）没在运行：先启动服务再备份"
}

# 先估这次要多大（数据库大小 + 桶里文件总字节 + 256 MB 余量），备份目录所在的盘不够就不备：备份把业务盘写满会拖垮服务。
# 估不出来（例如库连不上）时只提醒一句，不拦着
check_space() {
  db_bytes="$(compose exec -T postgres psql -X -At -U postgres -d knowwork -c "SELECT pg_database_size('knowwork')" \
    2>/dev/null | tr -d '[:space:]')" || db_bytes=""
  file_bytes="$(compose run --rm --no-deps -T worker python -m knowwork_server.ops.objects size 2>/dev/null \
    | tail -n 1 | tr -d '[:space:]')" || file_bytes=""
  case "$db_bytes" in ''|*[!0-9]*) db_bytes="" ;; esac
  case "$file_bytes" in ''|*[!0-9]*) file_bytes="" ;; esac
  if [ -z "$db_bytes" ] || [ -z "$file_bytes" ]; then
    log "注意：估不出这次备份要多大，不检查剩余空间"
    return 0
  fi
  need_kb=$(( (db_bytes + file_bytes) / 1024 + 262144 ))
  free_kb="$(df -Pk "$dest" | awk 'NR == 2 {print $4}')"
  if [ "$free_kb" -lt "$need_kb" ]; then
    die "这次备份约要 $((need_kb / 1024)) MB，${dest} 所在的盘只剩 $((free_kb / 1024)) MB：腾出空间、减少 --keep，或者用 --to 换个地方"
  fi
  log "空间：这次约要 $((need_kb / 1024)) MB，剩 $((free_kb / 1024)) MB"
}

backup_secrets() {
  # bootstrap 服务挂着三个密钥卷（读写），借它的挂载打包；--no-deps 不带起别的服务
  compose run --rm --no-deps -T --entrypoint tar bootstrap -C /run/knowwork -cf - secrets host db \
    > "$target/secrets.tar" || die "打包密钥卷失败"
  cp "$ENV_FILE" "$target/env"
  chmod 600 "$target/env" "$target/secrets.tar"
  log "密钥与配置：完成"
}

# 扩展登记的部署目录里的文件（backup.d/*.files，# 开头是注释）；没有就不出 extra-files.tar
backup_extra_files() {
  set --
  for list in "$SCRIPT_DIR"/backup.d/*.files; do
    [ -f "$list" ] || continue
    # shellcheck disable=SC2094  # 循环里只是把文件名拼进报错，不写这个文件
    while IFS= read -r line || [ -n "$line" ]; do
      path="$(printf '%s' "${line%%#*}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
      [ -n "$path" ] || continue
      case "$path" in /*|*..*) die "$(basename "$list") 里的 ${path} 要是部署目录里的相对路径" ;; esac
      if [ -e "$SCRIPT_DIR/$path" ]; then set -- "$@" "$path"; fi
    done < "$list"
  done
  [ $# -gt 0 ] || return 0
  tar -C "$SCRIPT_DIR" -cf "$target/extra-files.tar" "$@" || die "打包部署目录里的文件失败：$*"
  log "部署目录里的文件：$*"
}

backup_database() {
  log "导出数据库（不停机）…"
  compose exec -T -e KNOWWORK_BACKUP_WORK="$DB_WORK" postgres sh -s < "$DUMP_SCRIPT" > "$target/database.dump" \
    || die "导出数据库失败（上面是原因）"
  compose exec -T postgres cat "$DB_WORK/counts.tsv" > "$target/database-counts.tsv"
  compose exec -T postgres cat "$DB_WORK/meta.tsv" > "$target/database-meta.tsv"
  compose exec -T postgres rm -rf "$DB_WORK" || true
  log "数据库：$(wc -l < "$target/database-counts.tsv" | tr -d ' ') 张表，导出 $(size_of "$target/database.dump") 字节"
}

backup_files() {
  log "导出文件（经对象存储接口，不停机）…"
  compose run --rm --no-deps -T worker python -m knowwork_server.ops.objects export \
    > "$target/files.tar" 2> "$target/files.log" || { cat "$target/files.log" >&2; die "导出文件失败"; }
  log "文件：$(tail -n 1 "$target/files.log")"
}

backup_host_data() {
  if compose ps --status running --services 2>/dev/null | grep -qx runtime-host; then
    compose pause runtime-host >/dev/null
    paused=1
  fi
  compose run --rm --no-deps -T --entrypoint tar runtime-host -C /data/dsh -cf - . > "$target/host-data.tar" \
    || die "打包宿主数据失败"
  if [ "$paused" = 1 ]; then
    compose unpause runtime-host >/dev/null
    paused=0
  fi
  log "宿主数据：$(size_of "$target/host-data.tar") 字节（宿主暂停了这一会儿）"
}

write_manifest() {
  {
    printf 'format\t1\n'
    printf 'created_at\t%s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')"
    printf 'version\t%s\n' "$(env_value KNOWWORK_VERSION)"
    printf 'compose_file\t%s\n' "$(env_value COMPOSE_FILE)"
    printf 'volume_prefix\t%s\n' "$(env_value KNOWWORK_VOLUME_PREFIX)"
    cat "$target/database-meta.tsv"
    printf 'tables\t%s\n' "$(wc -l < "$target/database-counts.tsv" | tr -d ' ')"
    printf 'files\t%s\n' "$(tail -n 1 "$target/files.log")"
  } > "$target/manifest.txt"
  extra=""
  [ ! -f "$target/extra-files.tar" ] || extra="extra-files.tar"
  # shellcheck disable=SC2086
  (cd "$target" && sha256_of env secrets.tar database.dump database-counts.tsv database-meta.tsv files.tar \
    host-data.tar manifest.txt $extra > SHA256SUMS)
}

prune() {
  [ "$keep" -gt 0 ] || return 0
  # 名字里带时间，按名字倒序就是新的在前；只动本脚本建的、备份完整的（有 SHA256SUMS），.failed 的留给人看
  found=""
  for old in "$dest"/knowwork-[0-9]*-[0-9]*; do
    case "$old" in *.failed) continue ;; esac
    [ -f "$old/SHA256SUMS" ] || continue
    found="${found}${old}
"
  done
  printf '%s' "$found" | sort -r | tail -n +"$((keep + 1))" | while IFS= read -r old; do
    [ -n "$old" ] || continue
    rm -rf "$old"
    log "删掉旧备份 $(basename "$old")（只留最近的 ${keep} 份）"
  done
}

main() {
  dest="$SCRIPT_DIR/backups"
  keep="$DEFAULT_KEEP"
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) dest="${2:-}"; [ -n "$dest" ] || usage; shift 2 ;;
      --keep) keep="${2:-}"; shift 2 ;;
      -h|--help) usage ;;
      *) usage ;;
    esac
  done
  case "$keep" in ''|*[!0-9]*) die "--keep 要填一个数字" ;; esac

  check_running
  umask 077
  mkdir -p "$dest"
  dest="$(CDPATH='' cd -- "$dest" && pwd)"
  check_space
  target="$dest/knowwork-$(date +%Y%m%d-%H%M%S)"
  [ ! -e "$target" ] || die "$target 已经存在：一秒内跑了两次？稍等再试"
  mkdir "$target"
  trap cleanup EXIT
  trap 'exit 130' INT TERM
  log "备份到 ${target}"

  backup_secrets
  backup_extra_files
  backup_database
  backup_files
  backup_host_data
  write_manifest
  finished=1
  prune

  log "备份完成：${target}（共 $(du -sh "$target" | cut -f1)）"
  log "里面有主密钥和数据库口令：拷到另一台机器或网盘上妥善保管（例如 rsync -a ${target} 备份机:/backup/knowwork/）"
  log "恢复：在同版本或更新版本的部署目录里运行 ./restore.sh ${target}"
}

main "$@"
