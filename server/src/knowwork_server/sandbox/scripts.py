"""在沙箱里运行的 POSIX sh 片段（busybox ash 与 dash 都能跑）。参数一律经位置参数传入（$1、$2…），不拼进脚本文本。

活动标记（ACTIVITY_MARKER）：Docker 没有 exec 时间戳、label 创建后不可改，所以每次 exec 顺手
touch 一个容器里的文件，空闲清扫读它的 mtime。它放在 /workspace 与 /tmp 之外，免得被当成数据或被 tmpfs 盖住。
"""

ACTIVITY_MARKER = "/var/lib/knowwork-sandbox-activity"

# 容器的 PID 1（前面有 Docker 的 init，即 tini，负责收僵尸进程）：建好活动标记与工作区目录后一直睡着。
# 工作区约定：input 是附件（只读）。成品、脚本直接放 /workspace，一次性的中间文件由技能自己建隐藏的临时目录、用完删掉
# （照 DSH 官方 Office 技能），不预先建目录。
# KW_SESSION_ROOT（/sessions/<会话 id>）链接到 /workspace：宿主按这个路径认会话，命令里的绝对路径也能用。
_ENTRY = (f"touch {ACTIVITY_MARKER} 2>/dev/null; chmod 666 {ACTIVITY_MARKER} 2>/dev/null; "
          "mkdir -p /workspace/input 2>/dev/null; "
          'if [ -n "$KW_SESSION_ROOT" ]; then mkdir -p "$(dirname "$KW_SESSION_ROOT")" && '
          'ln -sfn /workspace "$KW_SESSION_ROOT"; fi; exec sleep infinity')
ENTRYPOINT = ["/bin/sh", "-c", _ENTRY]

# 流式执行（SSH 执行环境）用的几样东西，镜像见 deploy/docker/sandbox.Dockerfile：
# - 主机密钥在容器启动时现生成：镜像里不带私钥（开源镜像是公开的），每个容器各一把；
# - sshd 只以 `sshd -i` 方式读写 exec 的管道（Docker 的 exec、K8s 的 exec），不监听端口；
# - `-e`：日志走标准错误（管道只把标准输出交给宿主，标准错误留尾巴备查）。K8s 上实测不带 -e 时，sshd 收到客户端的
#   密钥交换报文后不再回应，握手卡死；带上就正常（2026-12-05，容器里没有 /dev/log、/dev/console，卡死的确切原因没再深究）；
# - 登录用公钥：宿主为每个执行环境现生成一对，业务服务连接前把公钥写进 AUTHORIZED_KEYS_DIR/<账号>。
SSH_HOST_KEY = "/etc/ssh/ssh_host_ed25519_key"
SSHD_CONFIG = "/etc/ssh/sshd_config_kw"
SSHD_ARGV = ("/usr/sbin/sshd", "-i", "-e", "-f", SSHD_CONFIG)
AUTHORIZED_KEYS_DIR = "/etc/ssh/kw_authorized_keys"
ENTRYPOINT_SSH = ["/bin/sh", "-c",
                  (f'if command -v ssh-keygen >/dev/null 2>&1 && [ ! -s {SSH_HOST_KEY} ]; then '
                   f'ssh-keygen -q -t ed25519 -N "" -f {SSH_HOST_KEY} >/dev/null 2>&1; fi; ') + _ENTRY]

# 输出两行：登录账号名（执行账号的 uid 或 root 换成名字，与 exec 用同一个账号，文件属主才一致）、主机公钥。
# 容器刚建好时入口还在生成主机密钥，镜像带 sshd 就最多等 5 秒，免得把「还没生成完」当成「镜像不支持」。
# 退出码 3：镜像不带 sshd 或主机密钥；4：执行账号在镜像里没有名字
SSH_IDENTITY = rf'''
[ -x {SSHD_ARGV[0]} ] && [ -r {SSHD_CONFIG} ] || exit 3
i=0
while [ ! -s {SSH_HOST_KEY}.pub ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
[ -r {SSH_HOST_KEY}.pub ] || exit 3
name=$(getent passwd "$1" | cut -d: -f1)
[ -n "$name" ] || exit 4
printf '%s\n' "$name"
cut -d' ' -f1-2 {SSH_HOST_KEY}.pub
'''

# 写本次连接的公钥（先写临时文件再改名，读的一方不会看到半个文件）；目录与文件 root 所有，sshd 的 StrictModes 才认
SSH_AUTHORIZE = rf'''
umask 022
mkdir -p {AUTHORIZED_KEYS_DIR} || exit 6
printf '%s\n' "$2" > "{AUTHORIZED_KEYS_DIR}/.$1.tmp" && mv -f "{AUTHORIZED_KEYS_DIR}/.$1.tmp" "{AUTHORIZED_KEYS_DIR}/$1" || exit 6
'''

# 包装每一条命令：
# - touch 活动标记；
# - 命令放进独立进程组运行，组号写进 /tmp/.kw-exec-<令牌>，超时或取消时由 KILL_GROUP 整组杀掉；
# - 容器内看门狗（同样单独成组）在 $2 秒后整组 SIGKILL：业务服务中途退出、没人来杀时也停得下来
#   （不用容器内 timeout(1)：它只杀直接子进程，后台子进程会留下）。
EXEC_WRAPPER = rf'''
t="$1"; n="$2"; shift 2
touch {ACTIVITY_MARKER} 2>/dev/null || true
f="/tmp/.kw-exec-$t"; w=""
if command -v setsid >/dev/null 2>&1; then
  setsid "$@" &
  p=$!
  setsid sh -c 'sleep "$1"; kill -KILL -"$2" 2>/dev/null' kw-watchdog "$n" "$p" </dev/null >/dev/null 2>&1 &
  w=$!
else
  "$@" &
  p=$!
fi
echo "$p" > "$f"
wait "$p"; s=$?
[ -n "$w" ] && kill -KILL -"$w" 2>/dev/null
rm -f "$f"
exit "$s"
'''

KILL_GROUP = r'''
f="/tmp/.kw-exec-$1"; i=0
while [ ! -s "$f" ] && [ "$i" -lt 20 ]; do sleep 0.1; i=$((i + 1)); done
p=$(cat "$f" 2>/dev/null) || exit 0
kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null
rm -f "$f"
exit 0
'''

# 交付的文件只收普通文件，最后一级是符号链接的不收（不跟随最后一级）
READ_DELIVERED = r'''
p="$1"
{ [ -f "$p" ] && [ ! -L "$p" ]; } || exit 3
s=$(stat -c %s -- "$p") || exit 6
[ "$s" -le "$2" ] || exit 9
cat -- "$p"
'''

# Office 格式转换：转 PDF（预览用），或把旧格式 Word 转成 docx（知识库按 docx 解析、在浏览器里渲染）。
# $1 私有临时目录（里面已放好 in.<扩展名>），$2 原生 LibreOffice 的封装脚本（/opt/knowwork/office/soffice.py：
# 每次独立的配置目录，并发不抢配置锁），$3 原扩展名，$4 结果字节上限，$5 目标格式，$6 与外层一致的超时秒数。
# 成功时 stdout 只有结果文件的字节；失败时转换日志写 stderr。完整转换后删掉临时目录。
# 退出码：9 结果超限，10 转换失败，11 转换进程被强制终止（多半是内存不够）。
CONVERT_OFFICE = r'''
d="$1"
trap 'rm -rf "$d"' EXIT
# --convert-to 允许扩展名后跟过滤器和导出参数，输出文件名只用扩展名。
out="$d/in.${5%%:*}"
SOFFICE_TIMEOUT="$6" python3 "$2" --headless --convert-to "$5" --outdir "$d" "$d/in.$3" >"$d/log" 2>&1; c=$?
# 被强制终止（多半是容器内存不够）：sh 看到的是 137，封装脚本转述 soffice 被杀时是 247（-9）
[ "$c" -eq 137 ] || [ "$c" -eq 247 ] && { tail -c 2000 "$d/log" >&2; exit 11; }
[ "$c" -eq 0 ] || { tail -c 2000 "$d/log" >&2; exit 10; }
[ -f "$out" ] || { tail -c 2000 "$d/log" >&2; exit 10; }
s=$(stat -c %s -- "$out") || exit 10
[ "$s" -le "$4" ] || exit 9
cat -- "$out"
'''

# 直接提取文字（会话附件用，不经版面模型）：有文字层的 PDF 用 pdftotext（-layout 保留表格的列对齐、页与页之间是换页符），
# docx 用 pandoc 转 Markdown（标题、列表、表格都在，正文不要内嵌 HTML），pptx 用 markitdown。$1 私有临时目录（里面已放好
# in.<扩展名>），$2 扩展名，$3 结果字节上限。成功时 stdout 只有提取出的文字（UTF-8）；失败时日志写 stderr。无论成败都删掉临时目录。
# 退出码：9 结果超限，10 提取失败（打不开、损坏、加密），11 进程被强制终止（多半是内存不够），12 不支持这种扩展名。
#
# docx 的表格：Markdown 表格只表达得了「每格一段、没有合并」的表。别的（合并单元格、一格多段或列表、格内换行、表中表）
# 关了内嵌 HTML 时 pandoc 只留一行 [TABLE]，内容整张丢掉，合并单元格的表则只在第一格写一次、合并关系丢了（合同、方案里
# 很常见）。由 tables.lua 把这些表渲染成 HTML 表格原样放进去（保留 rowspan、colspan），规整的表仍是 Markdown 表格、正文
# 照旧不出 HTML；再去掉 HTML 里的 colgroup 与 class、style，少占模型的字数。
EXTRACT_TEXT = r'''
d="$1"
trap 'rm -rf "$d"' EXIT
case "$2" in
  pdf) pdftotext -layout -enc UTF-8 "$d/in.pdf" "$d/out" ;;
  docx) cat >"$d/tables.lua" <<'LUA'
local function plain(cell)
  local blocks = cell.contents
  if #blocks == 0 then return true end
  if #blocks > 1 or (blocks[1].t ~= 'Plain' and blocks[1].t ~= 'Para') then return false end
  local broken = false
  blocks[1]:walk({ LineBreak = function() broken = true end })
  return not broken
end
local function simple(rows)
  for _, row in ipairs(rows) do
    for _, cell in ipairs(row.cells) do
      if cell.row_span > 1 or cell.col_span > 1 or not plain(cell) then return false end
    end
  end
  return true
end
function Table(t)
  local ok = simple(t.head.rows) and simple(t.foot.rows)
  for _, body in ipairs(t.bodies) do ok = ok and simple(body.head) and simple(body.body) end
  if not ok then
    return pandoc.RawBlock('gfm', pandoc.write(pandoc.Pandoc({t}), 'html', {wrap_text = 'wrap-none'}))
  end
end
LUA
    pandoc -f docx -t gfm-raw_html --wrap=none --lua-filter "$d/tables.lua" -o "$d/md" "$d/in.docx" \
      && sed -E -e '/^<colgroup>$/,/^<\/colgroup>$/d' -e ':a' -e 's/(<[a-z][^>]*) (class|style)="[^"]*"/\1/' \
           -e 'ta' "$d/md" >"$d/out" ;;
  pptx) markitdown "$d/in.pptx" >"$d/out" ;;
  *) exit 12 ;;
esac 2>"$d/log"; c=$?
[ "$c" -eq 137 ] && { tail -c 2000 "$d/log" >&2; exit 11; }
[ "$c" -eq 0 ] || { tail -c 2000 "$d/log" >&2; exit 10; }
s=$(stat -c %s -- "$d/out") || exit 10
[ "$s" -le "$3" ] || exit 9
cat -- "$d/out"
'''

# 重算 Excel 公式（知识库解析表格前用）：$1 私有临时目录（里面已放好 in.xlsx），$2 重算脚本
# （/opt/knowwork/office/recalc.py：经 LibreOffice 重算后原地写回，stdout 是 JSON 报告），$3 超时秒数，$4 字节上限。
# 成功时 stdout 只有重算后的 xlsx；报告里没有 status（打不开、有外部链接）算失败，报告与日志写 stderr。
# 退出码：9 结果超限，10 重算失败，11 进程被强制终止（多半是内存不够）。
RECALC_XLSX = r'''
d="$1"
trap 'rm -rf "$d"' EXIT
python3 "$2" "$d/in.xlsx" "$3" >"$d/report" 2>"$d/log"; c=$?
[ "$c" -eq 137 ] || [ "$c" -eq 247 ] && { tail -c 2000 "$d/log" >&2; exit 11; }
grep -q '"status"' "$d/report" || { cat "$d/report" "$d/log" | tail -c 2000 >&2; exit 10; }
s=$(stat -c %s -- "$d/in.xlsx") || exit 10
[ "$s" -le "$4" ] || exit 9
cat -- "$d/in.xlsx"
'''

# 写文件前的准备：目标不能是目录，建好上级目录，并确认执行账号对上级目录有写权限
PREPARE_WRITE = r'''
t="$1"; d=$(dirname -- "$t")
[ -d "$t" ] && exit 4
mkdir -p -- "$d" 2>/dev/null || exit 6
[ -w "$d" ] || exit 6
exit 0
'''

# 退出码 → 面向用户的说明
FILE_ERRORS = {
    3: "文件不存在",
    4: "该路径是目录",
    5: "不是普通文件",
    6: "没有权限或路径不可写",
    7: "没有读取权限",
    9: "文件超出大小上限",
}

# 仅在会话容器里运行。PDF 从已打开的普通文件定位读取，不把整个文件搬回业务进程。
# 未交付的 Office 文件随时可改，按路径和文件版本复用转换结果。缓存只在会话容器的临时目录里，
# 最多保留最近四份，随容器一起回收。重建后的文件标识会变，前端不会把新旧段拼在一起。
READ_PDF_RANGE = r'''
import fcntl, hashlib, os, shutil, stat, subprocess, sys, tempfile
from pathlib import Path

path, ext, tool = sys.argv[1:4]
start, stop, limit, output_limit, timeout = map(int, sys.argv[4:])

def opened(name, cap):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        sys.exit(5)
    if info.st_size > cap:
        sys.exit(9)
    return os.fdopen(fd, "rb")

def stamp(file):
    s = os.fstat(file.fileno())
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns

def converted(source, version):
    cache = Path("/tmp") / ("kw-pdf-" + str(os.getuid()))
    cache.mkdir(mode=0o700, exist_ok=True)
    lock = os.open(cache, os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX)
    target = cache / (hashlib.sha256(repr((path, version)).encode()).hexdigest() + ".pdf")
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=cache) as work:
            original = Path(work) / ("in." + ext)
            with original.open("wb") as dst:
                shutil.copyfileobj(source, dst, 1024 * 1024)
            if stamp(source) != version:
                sys.exit(12)
            env = dict(os.environ, SOFFICE_TIMEOUT=str(timeout))
            cmd = [sys.executable, tool, "--headless", "--convert-to", "pdf", "--outdir", work, str(original)]
            result = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
            if result.returncode in (-9, 137, 247):
                sys.exit(11)
            pdf = Path(work) / "in.pdf"
            if result.returncode or not pdf.is_file():
                sys.exit(10)
            with opened(pdf, output_limit) as check:
                if check.read(5) != b"%PDF-":
                    sys.exit(10)
            pdf.replace(target)
        older = sorted((p for p in cache.glob("*.pdf") if p != target), key=lambda p: p.lstat().st_mtime_ns)
        for old in older[:-3]:
            old.unlink(missing_ok=True)
    pdf = opened(target, output_limit)
    os.close(lock)
    return pdf

try:
    source = opened(path, limit)
    before = stamp(source)
    file = source if ext == "pdf" else converted(source, before)
    version = stamp(file)
    size = version[2]
    start = max(0, size + start) if start < 0 else start
    end = min(stop, size) if stop >= 0 else size
    tag = hashlib.sha256(repr((before, version)).encode()).hexdigest()
    out = sys.stdout.buffer
    out.write(f"{size} {tag}\n".encode())
    if start < end:
        file.seek(start)
        while start < end:
            block = file.read(min(end - start, 1024 * 1024))
            if not block:
                sys.exit(12)
            out.write(block)
            start += len(block)
    if stamp(file) != version or stamp(source) != before:
        sys.exit(12)
except FileNotFoundError:
    sys.exit(3)
except OSError:
    sys.exit(6)
'''
