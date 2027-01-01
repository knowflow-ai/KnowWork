"""deploy/install.sh：用假的 docker 命令驱动，验证版本检查、.env 准备、拉取重试上限与就绪轮询。

不调用真实 Docker。脚本与编排文件拷到临时目录里跑，不污染仓库里的 deploy/。
"""

import http.server
import os
import shutil
import socket
import subprocess
import threading
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]

FAKE_DOCKER = r"""#!/bin/sh
echo "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "version --format") echo "${FAKE_DOCKER_VERSION:-27.3.1}"; exit 0 ;;
esac
if [ "$1" = "compose" ]; then
  for arg in "$@"; do
    case "$arg" in
      version) echo "${FAKE_COMPOSE_VERSION:-2.30.0}"; exit 0 ;;
      pull)
        n=$(cat "$FAKE_STATE" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_STATE"
        [ "$n" -gt "${FAKE_PULL_FAILURES:-0}" ] && exit 0 || exit 1 ;;
      config|up|ps) exit 0 ;;
    esac
  done
fi
exit 0
"""


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class _Ready(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/ready" else 404)
        self.end_headers()

    def log_message(self, *args):
        pass


@pytest.fixture
def sandbox(tmp_path):
    deploy = tmp_path / "deploy"
    deploy.mkdir()
    for name in ("install.sh", "docker-compose.yml", "docker-compose.sandbox.yml", "docker-compose.egress.yml", ".env.example"):
        shutil.copy(REPO / "deploy" / name, deploy / name)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "docker").write_text(FAKE_DOCKER)
    (bin_dir / "docker").chmod(0o755)
    return deploy, bin_dir, tmp_path


def _run(sandbox, *args, port: int, **env):
    deploy, bin_dir, tmp = sandbox
    (deploy / ".env.example").write_text((deploy / ".env.example").read_text().replace(
        "KNOWWORK_PORT=8080", f"KNOWWORK_PORT={port}"))
    full_env = {"PATH": f"{bin_dir}:{os.environ['PATH']}", "FAKE_LOG": str(tmp / "calls.log"),
                "FAKE_STATE": str(tmp / "pulls"), "KNOWWORK_PULL_RETRY_DELAY": "0", **env}
    result = subprocess.run(["sh", str(deploy / "install.sh"), *args], env=full_env, capture_output=True,
                            text=True, timeout=60, check=False)
    calls = (tmp / "calls.log").read_text() if (tmp / "calls.log").exists() else ""
    return result, calls


@pytest.fixture
def ready_server():
    port = _free_port()
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), _Ready)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield port
    server.shutdown()


def _env(deploy: Path) -> dict[str, str]:
    return dict(line.split("=", 1) for line in (deploy / ".env").read_text().splitlines()
                if "=" in line and not line.startswith("#"))


def test_happy_path_prepares_env_and_waits_for_ready(sandbox, ready_server):
    result, calls = _run(sandbox, port=ready_server)
    assert result.returncode == 0, result.stderr
    assert "已就绪" in result.stdout
    env_file = sandbox[0] / ".env"
    env = _env(sandbox[0])
    assert len(env["KNOWWORK_RUSTFS_ACCESS_KEY"]) == 48
    assert oct(env_file.stat().st_mode & 0o777) == "0o600"
    # 首次运行把访问地址换成本机地址加端口，http 访问配非 Secure 的 Cookie，登录才不会失败
    assert env["KNOWWORK_PUBLIC_BASE_URL"].startswith("http://") and env["KNOWWORK_PUBLIC_BASE_URL"].endswith(
        f":{ready_server}")
    assert env["KNOWWORK_COOKIE_SECURE"] == "false"
    assert env["KNOWWORK_PUBLIC_BASE_URL"] in result.stdout
    # 默认带上沙箱叠加文件：沙箱镜像是里面的一个普通服务，和其他服务一起拉、一起启动
    assert "docker-compose.sandbox.yml" in calls and "--profile" not in calls
    assert "up -d" in calls
    assert env["KNOWWORK_PLUGIN_TRIAL"] == "docker"


def test_no_sandbox_drops_overlay_and_sandbox_image(sandbox, ready_server):
    result, calls = _run(sandbox, "--no-sandbox", port=ready_server)
    assert result.returncode == 0, result.stderr
    assert _env(sandbox[0])["COMPOSE_FILE"] == "docker-compose.yml"
    assert "docker-compose.sandbox.yml" not in calls and "sandbox-image" not in calls


def test_env_without_compose_file_gets_the_sandbox_by_default(sandbox, ready_server):
    """旧的 .env 里没有 COMPOSE_FILE：以前只起主编排、悄悄没了沙箱，现在照模板补上；明说不要的照旧不带。"""
    deploy = sandbox[0]
    _run(sandbox, port=ready_server)
    kept = "\n".join(line for line in (deploy / ".env").read_text().splitlines() if not line.startswith("COMPOSE_FILE="))
    (deploy / ".env").write_text(kept + "\n")
    _run(sandbox, port=ready_server)
    assert _env(deploy)["COMPOSE_FILE"] == "docker-compose.yml:docker-compose.sandbox.yml"
    (deploy / ".env").write_text(kept + "\n")
    _run(sandbox, "--no-sandbox", port=ready_server)
    assert _env(deploy)["COMPOSE_FILE"] == "docker-compose.yml"
    _run(sandbox, port=ready_server)
    assert _env(deploy)["COMPOSE_FILE"] == "docker-compose.yml", "关过的再跑不会自己打开"


def test_no_sandbox_keeps_other_overlays(sandbox, ready_server):
    """只去掉沙箱那一份，用户自己加的覆盖文件（扩展的叠加文件也是这样加的）要留着。"""
    deploy = sandbox[0]
    _run(sandbox, port=ready_server)
    (deploy / ".env").write_text((deploy / ".env").read_text().replace(
        "COMPOSE_FILE=docker-compose.yml:docker-compose.sandbox.yml",
        "COMPOSE_FILE=docker-compose.yml:docker-compose.sandbox.yml:docker-compose.local.yml"))
    result, _ = _run(sandbox, "--no-sandbox", port=ready_server)
    assert result.returncode == 0, result.stderr
    assert _env(deploy)["COMPOSE_FILE"] == "docker-compose.yml:docker-compose.local.yml"


def test_egress_proxy_is_off_by_default_and_stays_once_turned_on(sandbox, ready_server):
    """出网代理默认不带；--egress-proxy 叠在沙箱上、之后再跑不带也留着；--no-sandbox 连它一起去掉。"""
    deploy = sandbox[0]
    _run(sandbox, port=ready_server)
    assert _env(deploy)["COMPOSE_FILE"] == "docker-compose.yml:docker-compose.sandbox.yml"
    result, _ = _run(sandbox, "--egress-proxy", port=ready_server)
    assert result.returncode == 0, result.stderr
    with_proxy = "docker-compose.yml:docker-compose.sandbox.yml:docker-compose.egress.yml"
    assert _env(deploy)["COMPOSE_FILE"] == with_proxy
    _run(sandbox, port=ready_server)
    assert _env(deploy)["COMPOSE_FILE"] == with_proxy
    _run(sandbox, "--no-sandbox", port=ready_server)
    assert _env(deploy)["COMPOSE_FILE"] == "docker-compose.yml"
    result, _ = _run(sandbox, "--egress-proxy", port=ready_server)
    assert result.returncode != 0 and "会话沙箱" in result.stderr


def test_utf8_locale_does_not_break_variables_next_to_chinese(sandbox, ready_server):
    """macOS 自带的 sh（bash 3.2）在 UTF-8 下会把紧跟变量的全角字符当成变量名的一部分，set -u 报 unbound variable。
    Linux 的 dash、bash 不受影响，这条只在 macOS 上起作用。"""
    result, _ = _run(sandbox, port=ready_server, LC_ALL="en_US.UTF-8")
    assert result.returncode == 0, result.stderr
    assert "等待服务就绪" in result.stdout


def test_url_option_sets_public_address(sandbox, ready_server):
    result, _ = _run(sandbox, "--url", "http://117.50.180.59:8080/", port=ready_server)
    assert result.returncode == 0, result.stderr
    # 去掉末尾的斜杠；已有 .env 时再给 --url 也照样改
    assert _env(sandbox[0])["KNOWWORK_PUBLIC_BASE_URL"] == "http://117.50.180.59:8080"
    _run(sandbox, "--url", "https://kw.example.com", port=ready_server)
    assert _env(sandbox[0])["KNOWWORK_PUBLIC_BASE_URL"] == "https://kw.example.com"
    bad, _ = _run(sandbox, "--url", "kw.example.com", port=ready_server)
    assert bad.returncode != 0 and "http://" in bad.stderr


def test_private_address_gets_a_hint(sandbox, ready_server):
    deploy = sandbox[0]
    _run(sandbox, port=ready_server)
    (deploy / ".env").write_text("\n".join(
        "KNOWWORK_PUBLIC_BASE_URL=http://10.0.0.9:8080" if line.startswith("KNOWWORK_PUBLIC_BASE_URL=") else line
        for line in (deploy / ".env").read_text().splitlines()) + "\n")
    result, _ = _run(sandbox, port=ready_server)
    assert "内网地址" in result.stdout and "--url" in result.stdout


def test_warns_when_http_meets_secure_cookie(sandbox, ready_server):
    deploy = sandbox[0]
    _run(sandbox, port=ready_server)
    (deploy / ".env").write_text((deploy / ".env").read_text().replace(
        "KNOWWORK_COOKIE_SECURE=false", "KNOWWORK_COOKIE_SECURE=true"))
    result, _ = _run(sandbox, port=ready_server)
    assert "浏览器不会保存登录 Cookie" in result.stdout


def test_existing_env_values_are_kept(sandbox, ready_server):
    deploy = sandbox[0]
    _run(sandbox, port=ready_server)
    first = (deploy / ".env").read_text().replace("KNOWWORK_PLUGIN_TRIAL=docker", "KNOWWORK_PLUGIN_TRIAL=off")
    (deploy / ".env").write_text(first)
    _run(sandbox, port=ready_server)
    assert (deploy / ".env").read_text() == first


def test_pull_retried_then_succeeds(sandbox, ready_server):
    result, calls = _run(sandbox, port=ready_server, FAKE_PULL_FAILURES="2")
    assert result.returncode == 0, result.stderr
    assert calls.count(" pull --quiet\n") == 3


def test_pull_gives_up_after_three_attempts(sandbox, ready_server):
    result, calls = _run(sandbox, port=ready_server, FAKE_PULL_FAILURES="9")
    assert result.returncode != 0
    assert calls.count(" pull --quiet\n") == 3
    assert "up -d" not in calls
    # 私有仓库没登录也只报拉取失败：提示登录命令，只带主机、不带命名空间
    registry = _env(sandbox[0])["KNOWWORK_REGISTRY"]
    assert f"docker login {registry.split('/')[0]}\n" in result.stderr


def test_no_pull_flag(sandbox, ready_server):
    result, calls = _run(sandbox, "--no-pull", port=ready_server)
    assert result.returncode == 0
    assert " pull" not in calls


def test_old_docker_rejected(sandbox, ready_server):
    result, calls = _run(sandbox, port=ready_server, FAKE_DOCKER_VERSION="20.10.7")
    assert result.returncode != 0
    assert "过低" in result.stderr
    assert "up -d" not in calls


def test_old_compose_rejected(sandbox, ready_server):
    result, _ = _run(sandbox, port=ready_server, FAKE_COMPOSE_VERSION="v2.10.0")
    assert result.returncode != 0
    assert "Compose" in result.stderr


def test_ready_timeout(sandbox):
    result, _ = _run(sandbox, "--no-pull", "--timeout", "1", port=_free_port())
    assert result.returncode != 0
    assert "仍未就绪" in result.stderr


def test_rejects_bad_arguments(sandbox):
    result, _ = _run(sandbox, "--timeout", "abc", port=_free_port())
    assert result.returncode != 0
    result, _ = _run(sandbox, "--bogus", port=_free_port())
    assert result.returncode != 0


FAKE_CRONTAB = r"""#!/bin/sh
case "$1" in
  -l) [ -f "$FAKE_CRONTAB" ] && cat "$FAKE_CRONTAB" || exit 1 ;;
  -) cat > "$FAKE_CRONTAB" ;;
esac
"""


def test_auto_backup_replaces_the_entry_left_by_the_previous_directory(sandbox, ready_server):
    """升级时解到新目录：同一个编排项目旧目录那条、目录已经不在的那条删掉，另一套部署（项目名不同）的和别的任务照留。"""
    deploy, bin_dir, tmp = sandbox
    (bin_dir / "crontab").write_text(FAKE_CRONTAB)
    (bin_dir / "crontab").chmod(0o755)
    (deploy / "backup.sh").write_text("#!/bin/sh\n")
    (deploy / "backup.sh").chmod(0o755)
    previous, other, gone = tmp / "know_work_v0.1.6", tmp / "another", tmp / "removed"
    previous.mkdir()
    other.mkdir()
    (previous / ".env").write_text("KNOWWORK_VERSION=v0.1.6\n")
    (other / ".env").write_text("COMPOSE_PROJECT_NAME=knowwork-test\n")
    mark = "# knowwork-auto-backup"
    table = tmp / "crontab.txt"
    table.write_text("".join(f"0 3 * * * cd '{d}' && ./backup.sh 2>&1 {mark} {d}/\n" for d in (previous, other, gone))
                     + "@reboot /home/me/tunnel.sh\n")
    result, _ = _run(sandbox, port=ready_server, FAKE_CRONTAB=str(table))
    assert result.returncode == 0, result.stderr
    lines = table.read_text().splitlines()
    assert "@reboot /home/me/tunnel.sh" in lines
    assert [line.rsplit(mark, 1)[1].strip() for line in lines if mark in line] == [f"{other}/", f"{deploy}/"]
    assert f"删掉旧部署目录 {previous}" in result.stderr and f"删掉旧部署目录 {gone}" in result.stderr
