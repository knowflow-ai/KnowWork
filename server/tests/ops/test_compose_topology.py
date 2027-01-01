"""部署编排的结构约束：容器数、网络隔离、密钥卷的挂载范围。

用 `docker compose config --format json` 解析出最终配置再断言；本机没有 docker compose 时跳过。
不构建、不拉取、不启动任何容器。
"""

import json
import re
import shutil
import subprocess
from functools import cache
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
COMPOSE = REPO / "deploy" / "docker-compose.yml"
SANDBOX = REPO / "deploy" / "docker-compose.sandbox.yml"
MINERU_ASCEND = REPO / "deploy" / "docker-compose.mineru-ascend.yml"
EGRESS = REPO / "deploy" / "docker-compose.egress.yml"
VERSION = (REPO / "VERSION").read_text().strip()
ENV = {"KNOWWORK_RUSTFS_ACCESS_KEY": "ci-access", "KNOWWORK_RUSTFS_SECRET_KEY": "ci-secret", "PATH": "/usr/bin:/bin"}

pytestmark = pytest.mark.skipif(shutil.which("docker") is None, reason="需要 docker compose")


@cache
def _config(*overlays: Path, trial: str | None = None) -> dict:
    docker = shutil.which("docker")
    env = {**ENV, "PATH": f"{Path(docker).parent}:/usr/bin:/bin"}
    if trial is not None:
        env["KNOWWORK_PLUGIN_TRIAL"] = trial
    files = [arg for path in (COMPOSE, *overlays) for arg in ("-f", str(path))]
    result = subprocess.run([docker, "compose", "--env-file", "/dev/null", *files, "config", "--format", "json"],
                            env=env, capture_output=True, text=True, timeout=60, check=False)
    if result.returncode != 0:
        pytest.skip(f"docker compose 不可用：{result.stderr[:200]}")
    return json.loads(result.stdout)


def _services() -> dict:
    return _config()["services"]


def _networks(name: str) -> set[str]:
    return set(_services()[name].get("networks", {}))


def _members(network: str) -> set[str]:
    return {name for name in _services() if network in _networks(name)}


def test_eight_long_running_containers():
    """v0.0.9 起宿主调模型走单独的模型网关进程（model-gateway，和 api 同一个镜像）。"""
    long_running = {name for name, svc in _services().items() if svc.get("restart") != "no"}
    assert long_running == {"gateway", "api", "worker", "model-gateway", "runtime-host", "postgres", "redis", "rustfs"}


def test_one_shot_jobs():
    assert {name for name, svc in _services().items() if svc.get("restart") == "no"} == {"bootstrap"}
    assert _services()["bootstrap"]["network_mode"] == "none"


def _socket_mounts(services: dict) -> dict[str, list[str]]:
    return {name: [m["target"] for m in svc.get("volumes", []) if str(m.get("source", "")).endswith("docker.sock")]
            for name, svc in services.items()}


def test_main_compose_file_alone_keeps_sandbox_off_and_socket_unmounted():
    """不再有 Docker API 代理。主编排文件单独用时沙箱关闭、不挂 docker.sock（挂了等于宿主机 root）。"""
    assert "sandbox-proxy" not in _services() and "sandbox-control" not in _config()["networks"]
    api = _services()["api"]
    assert api["environment"]["KNOWWORK_SANDBOX_DOCKER_ENABLED"] == "false"
    assert api["environment"]["KNOWWORK_SANDBOX_IMAGE"] == (
        f"crpi-6q638zy09wmnj70w.cn-hangzhou.personal.cr.aliyuncs.com/knowflow-ai/knowwork-sandbox:{VERSION}")
    assert "DOCKER_HOST" not in api["environment"]
    assert not any(_socket_mounts(_services()).values())


def test_sandbox_overlay_turns_it_on_and_mounts_socket_only_for_api_and_worker():
    """worker 把解析出的附件 Markdown 放进会话容器，要和 api 连同一个 daemon、用同一份沙箱配置。"""
    services = _config(SANDBOX)["services"]
    for name in ("api", "worker"):
        assert services[name]["environment"]["KNOWWORK_SANDBOX_DOCKER_ENABLED"] == "true", name
        assert services[name]["environment"]["KNOWWORK_SANDBOX_IMAGE"] == (
            f"crpi-6q638zy09wmnj70w.cn-hangzhou.personal.cr.aliyuncs.com/knowflow-ai/knowwork-sandbox:{VERSION}"), name
    assert {name: targets for name, targets in _socket_mounts(services).items() if targets} == {
        "api": ["/var/run/docker.sock"], "worker": ["/var/run/docker.sock"]}


def test_api_and_worker_agree_on_streaming_execution():
    """流式执行会改容器姿态（多加 SYS_CHROOT、换入口），姿态摘要写在容器 label 上、对不上就重建。worker 也建、也用会话容器
    （放附件），两边开关不一致时会互相把对方建的容器当成「配置已变更」删掉重建，工作区被清空。"""
    services = _config(SANDBOX)["services"]
    assert services["api"]["environment"]["KNOWWORK_SANDBOX_SSH_ENABLED"] == "false"
    assert services["worker"]["environment"]["KNOWWORK_SANDBOX_SSH_ENABLED"] == "false"


def test_sandbox_is_on_by_default_through_compose_file_in_env_example():
    lines = (REPO / "deploy" / ".env.example").read_text().splitlines()
    assert "COMPOSE_FILE=docker-compose.yml:docker-compose.sandbox.yml" in lines
    assert "KNOWWORK_PLUGIN_TRIAL=docker" in lines
    # .env 里写死开关会盖过叠加文件的默认值，所以模板里只能是注释
    assert not any(line.startswith("KNOWWORK_SANDBOX_DOCKER_ENABLED=") for line in lines)


def test_images_come_from_one_registry_with_versioned_tags():
    for name, svc in _config(SANDBOX)["services"].items():
        if "image" in svc:
            assert svc["image"].startswith("crpi-6q638zy09wmnj70w.cn-hangzhou.personal.cr.aliyuncs.com/knowflow-ai/"), name
    for name in ("api", "worker", "runtime-host", "gateway"):
        assert _services()[name]["image"].endswith(f":{VERSION}"), name


def test_api_and_worker_entrypoints_drop_to_app_user_with_only_setuid_setgid():
    for name, command in (("api", ["python", "-m", "knowwork_server"]),
                          ("worker", ["python", "-m", "knowwork_server.ops.worker"])):
        service = _services()[name]
        assert service["user"] == "0:0" and sorted(service["cap_add"]) == ["SETGID", "SETUID"], name
        assert service["entrypoint"] == ["python", "-m", "knowwork_server.ops.entrypoint"], name
        assert service["command"] == command, name


def test_sandbox_image_comes_up_with_the_other_services():
    """不藏在 profile 后面：docker compose pull、up -d 都带上它；启动就退出，不常驻。不启用沙箱时整个没有。"""
    assert "sandbox-image" not in _services()
    image = _config(SANDBOX)["services"]["sandbox-image"]
    assert "profiles" not in image and "build" not in image
    assert image["image"].endswith(f"/knowwork-sandbox:{VERSION}") and image["pull_policy"] == "missing"
    assert image["entrypoint"] == ["true"] and image["restart"] == "no" and image["network_mode"] == "none"


def test_sandbox_image_toolchain():
    dockerfile = (REPO / "deploy" / "docker" / "sandbox.Dockerfile").read_text()
    for needle in ("python:3.12-slim-trixie", "node:24", "jq", "useradd -u 1000", "/workspace",
                   # 自带 Office 技能的工具链（照搬 KnowFlow）
                   "libreoffice-writer-nogui", "libreoffice-calc-nogui", "libreoffice-impress-nogui", "poppler-utils",
                   "pandoc", "/opt/knowwork/office",
                   # 库按锁文件装（deploy/docker/sandbox/），间接依赖不漂移
                   "--require-hashes --only-binary :all: -r /tmp/sandbox-python/requirements.txt", "npm ci --prefix /opt/knowwork/node",
                   # 任何位置的脚本不靠 NODE_PATH 也找得到 docx（模型改了 NODE_PATH、用 import 写法都不影响）
                   "ln -s /opt/knowwork/node/node_modules /node_modules"):
        assert needle in dockerfile, needle
    locked = REPO / "deploy" / "docker" / "sandbox"
    python = (locked / "python" / "requirements.txt").read_text()
    for name in ("pandas==", "openpyxl==", "python-docx==", "matplotlib==", "markitdown=="):
        assert f"\n{name}" in python, name
    node = json.loads((locked / "node" / "package-lock.json").read_text())["packages"]
    for name in ("docx", "pptxgenjs"):
        assert f"node_modules/{name}" in node, name


def test_host_link_has_only_api_host_worker_and_model_gateway():
    """worker 也在这张网上：扩展的后台对话要调 api 的内部端口（conversations/background.py）。它本来就拿着主密钥
    （宿主令牌由主密钥派生），接进来没有多出权限；模型网关在这张网上让宿主调模型，同样拿着主密钥（校验宿主令牌）。
    网关、数据库这些仍然连不到。"""
    assert _networks("runtime-host") == {"host-link"}
    assert _config()["networks"]["host-link"]["internal"] is True
    assert _members("host-link") == {"api", "runtime-host", "worker", "model-gateway"}


def test_worker_reaches_the_api_internal_port():
    api, worker = _services()["api"], _services()["worker"]
    address = api["networks"]["host-link"]["ipv4_address"]
    assert worker["environment"]["KNOWWORK_INTERNAL_URL"] == f"http://{address}:8001"


def test_api_internal_port_bound_to_host_link_only():
    api = _services()["api"]
    assert api["environment"]["KNOWWORK_INTERNAL_HOST"] == api["networks"]["host-link"]["ipv4_address"]


def test_data_stores_are_internal_only():
    assert _config()["networks"]["backend"]["internal"] is True
    for name in ("postgres", "redis", "rustfs"):
        assert _networks(name) == {"backend"}, name


def test_only_gateway_publishes_ports():
    published = {name for name, svc in _services().items() if svc.get("ports")}
    assert published == {"gateway"}
    assert _networks("gateway") == {"edge"}


def _mounts(volume: str) -> dict[str, bool]:
    result = {}
    for name, svc in _services().items():
        for mount in svc.get("volumes", []):
            if mount.get("type") == "volume" and mount.get("source") == volume:
                result[name] = bool(mount.get("read_only"))
    return result


@pytest.mark.parametrize(("volume", "allowed"), [
    ("secrets", {"bootstrap", "api", "worker", "model-gateway"}),
    ("host-secrets", {"bootstrap", "runtime-host"}),
    ("db-secrets", {"bootstrap", "postgres"}),
])
def test_secret_volumes_scoped_and_read_only(volume, allowed):
    mounts = _mounts(volume)
    assert set(mounts) == allowed
    assert all(read_only for name, read_only in mounts.items() if name != "bootstrap")


def test_no_plaintext_secrets_in_environment():
    for name, svc in _services().items():
        for key, value in (svc.get("environment") or {}).items():
            if "PASSWORD" in key or key.endswith("_TOKEN"):
                assert key.endswith("_FILE"), f"{name}.{key}"
                assert value.startswith("/run/"), f"{name}.{key}"


def test_app_services_drop_capabilities():
    for name in ("api", "worker", "runtime-host", "gateway", "bootstrap"):
        svc = _services()[name]
        assert svc.get("cap_drop") == ["ALL"], name
        assert "no-new-privileges:true" in svc.get("security_opt", []), name


def test_api_migrates_as_owner_and_runs_as_plain_app_role():
    api = _services()["api"]["environment"]
    assert api["KNOWWORK_AUTO_MIGRATE"] == "true"
    assert api["KNOWWORK_DATABASE_URL"].startswith("postgresql+asyncpg://knowwork_app@postgres:5432/")
    assert api["KNOWWORK_MIGRATION_DATABASE_URL"].startswith("postgresql+asyncpg://knowwork_owner@postgres:5432/")
    assert api["KNOWWORK_APP_DB_ROLE"] == "knowwork_app"
    worker = _services()["worker"]["environment"]
    assert worker["KNOWWORK_AUTO_MIGRATE"] == "false"
    assert "KNOWWORK_MIGRATION_DATABASE_URL" not in worker, "worker 不迁移，不需要 owner 连接串"
    assert worker["KNOWWORK_DATABASE_URL"].startswith("postgresql+asyncpg://knowwork_app@")


def test_host_and_api_agree_on_callback_and_model_alias():
    host = _services()["runtime-host"]["environment"]
    api = _services()["api"]["environment"]
    assert host["KNOWWORK_TOOLS_BASE_URL"] == "http://api:8001/internal/extensions/tools"
    # 调模型走模型网关（同一个接口，在它自己的进程里），不再经 api 的内部端口
    assert host["KNOWWORK_MODEL_BASE_URL"] == "http://model-gateway:8002/internal/model/v1"
    assert host["KNOWWORK_MODEL"] == api["KNOWWORK_HOST_MODEL_ALIAS"]


def test_every_callback_the_host_reads_is_configured():
    """宿主插件启用的回调地址（KNOWWORK_*_BASE_URL）编排里都要配，指向 api 的内部端口。没配时插件退回
    127.0.0.1:8001，在容器里连的是宿主自己，那一类回调全部失败：v0.0.1、v0.0.2 漏了沙箱那个，
    写文件、执行命令都报「沙箱服务暂时不可用」，本机开发时进程都在一台机器上，默认地址恰好能用，没暴露出来。"""
    sources = (REPO / "runtime-host" / "plugins").rglob("*.mjs")
    read = {name for path in sources
            for name in re.findall(r"process\.env\.(KNOWWORK_[A-Z_]*BASE_URL)", path.read_text("utf-8"))}
    assert {"KNOWWORK_SANDBOX_BASE_URL", "KNOWWORK_TOOLS_BASE_URL"} <= read, "插件读地址的写法变了，这条测试跟着改"
    host = _services()["runtime-host"]["environment"]
    # 单机宿主用本地持久卷，没有分区租约。远程存储和续租回调仅在相应模式下读取。
    remote_only = {"KNOWWORK_HOST_STORAGE_BASE_URL", "KNOWWORK_HOST_LEASE_BASE_URL"}
    assert remote_only.isdisjoint(host)
    assert "KNOWWORK_HOST_LEASE_ENABLED" not in host
    assert any(mount.get("source") == "dsh-data" and mount["target"] == "/data/dsh"
               and not mount.get("read_only") for mount in _services()["runtime-host"]["volumes"])
    missing = sorted(name for name in read - remote_only if not host.get(name, "").startswith("http://api:8001/internal/"))
    assert missing == [], f"宿主读这些回调地址，编排里没配或没指向 api 的内部端口：{missing}"


def test_ascend_mineru_overlay_stays_on_its_internal_network():
    """昇腾上的 MinerU（install.sh --mineru-ascend）：mineru-api 开了 --allow-public-http-client，谁连得上它就能让它去访问任意地址，
    所以两个服务只在内部网络 mineru 上、不映射端口；接进这张网的只有 api、worker，文档解析的默认地址指向它们。"""
    config = _config(SANDBOX, MINERU_ASCEND)
    services = config["services"]
    assert config["networks"]["mineru"]["internal"] is True
    assert {name for name, svc in services.items() if "mineru" in svc.get("networks", {})} == {
        "api", "worker", "mineru-api", "mineru-vlm"}
    for name in ("mineru-api", "mineru-vlm"):
        assert set(services[name]["networks"]) == {"mineru"} and not services[name].get("ports"), name
    assert "--allow-public-http-client" in services["mineru-api"]["command"]
    for name in ("api", "worker"):
        env = services[name]["environment"]
        assert env["KNOWWORK_MINERU_BASE_URL"] == "http://mineru-api:8000", name
        assert env["KNOWWORK_MINERU_SERVER_URL"] == "http://mineru-vlm:30000", name
    # 其余服务原样：叠加文件只多出这两个服务和一张网
    assert set(services) - set(_config(SANDBOX)["services"]) == {"mineru-api", "mineru-vlm"}


def test_egress_proxy_is_off_by_default_and_its_overlay_keeps_it_away_from_data():
    """出网代理默认不带（12-07 定）；叠上以后代理只接 api 的内部端口、外网和会话容器那张内部网络，碰不到数据库；
    api、worker 的出网设置一致（决定容器姿态），会话容器那张网是 internal。"""
    assert "egress-proxy" not in _config(SANDBOX)["services"]
    assert "KNOWWORK_SANDBOX_EGRESS_PROXY" not in _config(SANDBOX)["services"]["api"]["environment"]
    config = _config(SANDBOX, EGRESS)
    services = config["services"]
    assert set(services["egress-proxy"]["networks"]) == {"host-link", "egress", "sandbox-egress"}
    assert config["networks"]["sandbox-egress"]["internal"] is True
    keys = [key for key in services["api"]["environment"] if "EGRESS" in key]
    assert keys and all(services["api"]["environment"][key] == services["worker"]["environment"][key] for key in keys)
    assert services["api"]["environment"]["KNOWWORK_SANDBOX_EGRESS_PROXY"] == "egress-proxy:8080"

def test_plugin_trials_follow_sandbox_overlay_and_explicit_opt_out():
    for name in ("api", "worker"):
        assert "KNOWWORK_PLUGIN_TRIAL" not in _services()[name]["environment"]
        assert _config(SANDBOX)["services"][name]["environment"]["KNOWWORK_PLUGIN_TRIAL"] == "docker"
        assert _config(SANDBOX, trial="off")["services"][name]["environment"]["KNOWWORK_PLUGIN_TRIAL"] == "off"
    config = _config(SANDBOX)
    worker = config["services"]["worker"]["environment"]
    assert worker["KNOWWORK_PLUGIN_HOST_NETWORK"] == config["networks"]["host-link"]["name"]
    assert worker["KNOWWORK_PLUGIN_HOST_IMAGE"] == config["services"]["runtime-host"]["image"]
