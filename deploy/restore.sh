#!/bin/sh
# KnowWork 恢复：把 backup.sh 做的一份备份恢复到这台机器上，恢复完逐项核对再起全套。
#
# 用法（在部署目录里，和 install.sh 同一个目录；这个目录的版本要和备份时相同或更新）：
#   ./restore.sh <备份目录> [--yes] [--no-pull]
#   --yes       这台已经有数据时不再问，直接删掉现有数据再恢复（给自动化用；手动恢复别加）
#   --no-pull   不拉镜像（机器不能上网、镜像已经导入好的时候）
#
# 做的事：核对备份文件的校验和 → 检查版本（备份比这个安装包新的不能恢复；旧备份恢复到新版本可以，起来时自动升级）→
# 这台已经有数据的要确认（输入 restore）后停掉并删掉现有数据卷 → 放回 .env、密钥、宿主数据 → 只起数据库与文件存储，
# 数据库导回刚初始化的空库并逐表核对行数 → 文件写回并按索引核对 → 交给 install.sh 起全套、等就绪（它补缺的配置、拉镜像）。
# 中途失败可以修好原因后带 --yes 重跑（会从头再来一遍）。
#
# 扩展的挂接（部署目录下 backup.d/，没有就跳过）：
# - <名字>.volumes：每行一个卷名（不带前缀）。这些卷里是由备份里的数据派生出来的东西（例如检索引擎），不进备份；
#   这台已有数据时和本套的卷一起删掉，起来后由下面的挂接重建；
# - <名字>.files：备份时打进 extra-files.tar 的部署目录里的文件（backup.sh 读），这里原样放回部署目录；
# - <名字>.after-restore：可执行脚本，全套就绪后按文件名顺序在部署目录里运行（例如排重建索引的任务）；
#   环境变量 KNOWWORK_DEPLOY_DIR、KNOWWORK_BACKUP_DIR。失败了数据也已经恢复好，脚本最后报出来、退出码非零。
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"
ENV_EXAMPLE="$SCRIPT_DIR/.env.example"
RESTORE_DB_SCRIPT="$SCRIPT_DIR/postgres/backup/restore-db.sh"
FILES="env secrets.tar database.dump database-counts.tsv database-meta.tsv files.tar host-data.tar manifest.txt"
# 本套部署的数据卷（卷名前面是 KNOWWORK_VOLUME_PREFIX）；Redis 只有缓存，不备份，恢复时清掉
VOLUMES="secrets host-secrets db-secrets pg-data redis-data rustfs-data dsh-data"
HOOKS_DIR="$SCRIPT_DIR/backup.d"
READY_TIMEOUT=600

log() { printf '[restore] %s\n' "$*"; }
die() { printf '[restore] 错误：%s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '4,7p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
}

# version_ge A B：A >= B（同 install.sh，只比较数字段）
version_ge() {
  awk -v a="${1#v}" -v b="${2#v}" 'BEGIN {
    n = split(a, x, "."); m = split(b, y, ".")
    for (i = 1; i <= 3; i++) {
      xi = (i <= n) ? x[i] + 0 : 0; yi = (i <= m) ? y[i] + 0 : 0
      if (xi > yi) exit 0
      if (xi < yi) exit 1
    }
    exit 0
  }'
}

value_in() {
  [ -f "$2" ] || return 0
  sed -n "s/^$1=//p" "$2" | tail -n 1
}

env_value() { value_in "$1" "$ENV_FILE"; }

TAB="$(printf '\t')"
manifest_value() { sed -n "s/^$1$TAB//p" "$backup/manifest.txt" | tail -n 1; }

set_env() {
  key="$1"; value="$2"; tmp="$ENV_FILE.tmp.$$"
  if grep -q "^$key=" "$ENV_FILE"; then
    sed "s|^$key=.*|$key=$value|" "$ENV_FILE" > "$tmp"
  else
    cat "$ENV_FILE" > "$tmp"
    printf '%s=%s\n' "$key" "$value" >> "$tmp"
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

compose_files() {
  files="$(env_value COMPOSE_FILE)"
  [ -n "$files" ] || files="docker-compose.yml"
  printf '%s\n' "$files" | tr ':' '\n'
}

compose() {
  set -- --project-directory "$SCRIPT_DIR" --env-file "$ENV_FILE" "$@"
  for file in $(compose_files | sed '1!G;h;$!d'); do
    set -- -f "$SCRIPT_DIR/$file" "$@"
  done
  docker compose "$@"
}

check_sums() {
  for name in $FILES SHA256SUMS; do
    [ -f "$backup/$name" ] || die "备份目录里缺 ${name}：不是完整的备份（backup.sh 没跑完的会改名成 .failed）"
  done
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$backup" && sha256sum -c --quiet SHA256SUMS) || die "备份文件的校验和对不上：拷的时候坏了或者被改过，换一份备份"
  else
    (cd "$backup" && shasum -a 256 -c --quiet SHA256SUMS) || die "备份文件的校验和对不上：拷的时候坏了或者被改过，换一份备份"
  fi
  log "备份文件校验和：完整"
}

check_version() {
  backup_version="$(manifest_value version)"
  package_version="$(value_in KNOWWORK_VERSION "$ENV_EXAMPLE")"
  [ -n "$package_version" ] || die "找不到这个安装包的版本（$ENV_EXAMPLE 里的 KNOWWORK_VERSION）"
  [ -n "$backup_version" ] || backup_version="$package_version"
  version_ge "$package_version" "$backup_version" \
    || die "备份是 ${backup_version} 的，比这个安装包（${package_version}）新：用 ${backup_version} 或更新的安装包恢复"
  if [ "$package_version" = "$backup_version" ]; then
    log "版本：${backup_version}"
  else
    log "版本：备份是 ${backup_version}，恢复到 ${package_version}（起来时自动升级数据库）"
  fi
}

# 扩展登记的、由备份数据派生的卷（backup.d/*.volumes，# 开头是注释）
derived_volumes() {
  for list in "$HOOKS_DIR"/*.volumes; do
    [ -f "$list" ] || continue
    sed 's/#.*//' "$list" | tr -s '[:blank:]' '\n' | grep -v '^$' || true
  done
}

existing_volumes() {
  prefix="$(value_in KNOWWORK_VOLUME_PREFIX "$backup/env")"
  prefix="${prefix:-knowwork}"
  all="$(docker volume ls -q)"
  for volume in $VOLUMES $(derived_volumes); do
    if printf '%s\n' "$all" | grep -qx "${prefix}_$volume"; then printf '%s\n' "${prefix}_$volume"; fi
  done
}

confirm_wipe() {
  found="$(existing_volumes)"
  [ -n "$found" ] || return 0
  log "这台已经有 KnowWork 的数据：$(printf '%s' "$found" | tr '\n' ' ')"
  log "恢复会停掉服务并删掉这些数据（数据库、文件、密钥都换成备份里的），删了找不回来"
  if [ "$yes" != 1 ]; then
    # 真打开一次试试：没有控制终端（定时任务、后台）时 /dev/tty 的权限位照样可读，打开才会失败
    (: < /dev/tty) 2>/dev/null || die "要确认才能删现有数据：在终端里运行，或者确认无误后加 --yes"
    printf '[restore] 确认就输入 restore 回车，其他任何输入都放弃：' > /dev/tty
    IFS= read -r answer < /dev/tty || answer=""
    [ "$answer" = restore ] || die "已放弃，什么都没动"
  fi
  # 停服务要一份能解析的 .env：先放上备份里的（原来的另存一份）
  install_env
  compose down --remove-orphans >/dev/null 2>&1 || true
  for volume in $found; do
    docker volume rm "$volume" >/dev/null || die "删不掉卷 ${volume}：还有容器在用它？docker ps -a 看一下"
  done
  log "现有数据已删除"
}

install_env() {
  [ "${env_installed:-0}" = 0 ] || return 0
  if [ -f "$ENV_FILE" ]; then
    saved="$ENV_FILE.before-restore-$(date +%Y%m%d-%H%M%S)"
    cp "$ENV_FILE" "$saved"
    chmod 600 "$saved"
    log "原来的 .env 另存为 $(basename "$saved")"
  fi
  cp "$backup/env" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  [ "$package_version" = "$backup_version" ] || set_env KNOWWORK_VERSION "$package_version"
  # 恢复到更新的版本：新版本加的配置项备份里没有，按 .env.example 补上默认值（已有的一项不动）
  sed -n 's/^\([A-Z][A-Z0-9_]*\)=.*/\1/p' "$ENV_EXAMPLE" | while read -r key; do
    grep -q "^$key=" "$ENV_FILE" || grep "^$key=" "$ENV_EXAMPLE" | tail -n 1 >> "$ENV_FILE"
  done
  env_installed=1
}

wait_for() {
  what="$1"; seconds="$2"; shift 2
  deadline=$(( $(date +%s) + seconds ))
  until "$@" >/dev/null 2>&1; do
    [ "$(date +%s)" -lt "$deadline" ] || die "等了 ${seconds} 秒${what}还没起来：docker compose logs 看原因"
    sleep 3
  done
}

restore_data() {
  install_env
  compose run --rm --no-deps -T --entrypoint tar bootstrap -C /run/knowwork -xf - < "$backup/secrets.tar" \
    || die "放回密钥失败"
  compose run --rm --no-deps -T --entrypoint tar runtime-host -C /data/dsh -xf - < "$backup/host-data.tar" \
    || die "放回宿主数据失败"
  if [ -f "$backup/extra-files.tar" ]; then
    tar -C "$SCRIPT_DIR" -xf "$backup/extra-files.tar" || die "放回部署目录里的文件失败"
    log "部署目录里的文件：已放回（$(tar -tf "$backup/extra-files.tar" | cut -d/ -f1 | sort -u | tr '\n' ' ')）"
  fi
  log "密钥、配置、宿主数据：已放回"

  log "启动数据库与文件存储（首次初始化要一会儿）…"
  compose up -d postgres rustfs >/dev/null
  wait_for "数据库" 300 compose exec -T postgres pg_isready -U postgres -d knowwork -h 127.0.0.1
  wait_for "文件存储" 180 compose exec -T rustfs curl -fsS http://127.0.0.1:9000/health

  log "导回数据库…"
  restored="$(mktemp)"
  compose exec -T postgres sh -c "$(cat "$RESTORE_DB_SCRIPT")" < "$backup/database.dump" > "$restored" \
    || die "导回数据库失败（上面是原因）"
  if ! diff "$backup/database-counts.tsv" "$restored" > "$restored.diff"; then
    sed 's/^/  /' "$restored.diff" | head -20 >&2
    die "导回后的行数和备份时对不上（上面 < 是备份时、> 是导回后）"
  fi
  log "数据库：$(wc -l < "$restored" | tr -d ' ') 张表逐表行数和备份时完全一致"
  rm -f "$restored" "$restored.diff"

  log "写回文件…"
  compose run --rm --no-deps -T worker python -m knowwork_server.ops.objects import < "$backup/files.tar" \
    || die "写回文件失败（上面是原因）"
}

# 起全套交给 install.sh：.env 已在，它只补缺的密钥，拉镜像（含会话沙箱镜像）、启动、等就绪；新版本在这里跑迁移
start_all() {
  log "启动全部服务（交给 install.sh）…"
  if [ "$no_pull" = 1 ]; then
    "$SCRIPT_DIR/install.sh" --no-pull --timeout "$READY_TIMEOUT" || die "服务没能起来（上面是 install.sh 的输出）"
  else
    "$SCRIPT_DIR/install.sh" --timeout "$READY_TIMEOUT" || die "服务没能起来（上面是 install.sh 的输出）"
  fi
}

# 扩展的恢复后挂接（backup.d/*.after-restore）：一个失败不挡后面的，最后一起报
after_restore() {
  failed=""
  for hook in "$HOOKS_DIR"/*.after-restore; do
    [ -f "$hook" ] || continue
    name="$(basename "$hook")"
    log "恢复后挂接：${name}"
    if ! (cd "$SCRIPT_DIR" && KNOWWORK_DEPLOY_DIR="$SCRIPT_DIR" KNOWWORK_BACKUP_DIR="$backup" "$hook"); then
      failed="$failed $name"
    fi
  done
  if [ -n "$failed" ]; then
    log "数据已经恢复好、服务在运行，但这几个恢复后挂接没成：${failed}。修好原因后在 $SCRIPT_DIR 里手动运行 backup.d/<名字> 补做"
    exit 1
  fi
}

main() {
  backup=""
  yes=0
  no_pull=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --yes) yes=1; shift ;;
      --no-pull) no_pull=1; shift ;;
      -h|--help) usage ;;
      -*) usage ;;
      *) [ -z "$backup" ] || usage; backup="$1"; shift ;;
    esac
  done
  [ -n "$backup" ] || usage
  [ -d "$backup" ] || die "没有这个目录：${backup}"
  backup="$(CDPATH='' cd -- "$backup" && pwd)"
  command -v docker >/dev/null 2>&1 || die "未找到 docker"
  [ -f "$RESTORE_DB_SCRIPT" ] || die "缺少 $RESTORE_DB_SCRIPT：部署目录不完整"
  umask 077

  check_sums
  check_version
  confirm_wipe
  restore_data
  start_all
  after_restore
  log "恢复完成。请人工再看两眼：用原来的账号登录、打开几段旧对话接着聊一句、下载一个附件"
}

main "$@"
