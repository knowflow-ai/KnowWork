"""试装用的一次性宿主（hosts/launcher.py、docker_launcher.py）：配置档的装法（我们的配置层、扩展的配置层、要试的插件依次排）、
容器的打包与姿态。真起宿主进程试装的端到端在 test_plugin_trial.py。"""

import asyncio
import io
import json
import os
import tarfile

import pytest

from knowwork_server.hosts import HostPlugin
from knowwork_server.hosts.assembly import trial_enabled
from knowwork_server.hosts.launcher import LaunchFailed, extra_layers, install_profile, unpack_plugin
from knowwork_server.kernel.host_client import HostKernel

from .support import RUNTIME_HOST

pytestmark = pytest.mark.anyio


def plugin_archive(name: str = "kw-demo-notes", tool: str = "demo_notes_echo") -> bytes:
    """一个能装进宿主的最小插件包：登记一个工具。官方包写成 peerDependencies，由宿主提供。"""
    files = {
        "package.json": json.dumps({"name": name, "version": "1.0.0", "type": "module", "main": "index.mjs",
                                    "peerDependencies": {"@deepseek-ai/dsh-tools": "*"},
                                    "dsh": {"bundle": {"patch": "./cordis.patch.yml"}}}),
        "cordis.patch.yml": f"- insert:\n    - id: {tool.replace('_', '-')}\n      name: '{name}'\n",
        "index.mjs": f"""import {{ defineTool }} from '@deepseek-ai/dsh-tools'
export const name = '{name}'
export const inject = ['tools']
export function apply(ctx) {{
  ctx.tools.register(defineTool({{
    name: '{tool}',
    description: 'Echo the text back (test plugin).',
    parameters: {{ text: {{ type: 'string', required: true, description: 'text' }} }},
    output: {{ schema: {{ type: 'string' }}, render: (_a, v) => [{{ type: 'text', text: String(v) }}] }},
    async execute(args) {{ return 'echo: ' + args.text }},
  }}))
}}
""",
    }
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, content in files.items():
            info = tarfile.TarInfo(f"package/{path}")
            data = content.encode()
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def host_plugin(digest: str = "a" * 64, name: str = "kw-demo-notes") -> HostPlugin:
    async def load() -> bytes:
        return plugin_archive(name)

    return HostPlugin(name=name, digest=digest, load=load)


def test_profile_gets_the_plugins_after_our_own_layers(tmp_path):
    plugin = tmp_path / "cache" / "p1"
    unpack_plugin(plugin_archive(), plugin)
    assert (plugin / "index.mjs").is_file()
    install_profile(tmp_path / "home", template=RUNTIME_HOST / "profile",
                    bundles={"@knowwork/dsh-host": RUNTIME_HOST / "plugins" / "dsh-host"},
                    plugins={"kw-demo-notes": plugin, "@knowwork/dsh-host": plugin})
    profile = tmp_path / "home" / "profiles" / "knowwork-host"
    bundles = json.loads((profile / "package.json").read_text())["dsh"]["profile"]["bundles"]
    assert bundles[-1] == "kw-demo-notes" and bundles.count("@knowwork/dsh-host") == 1
    assert (profile / "node_modules" / "kw-demo-notes").resolve() == plugin.resolve()
    assert (profile / "node_modules/@knowwork/dsh-host").resolve() == (RUNTIME_HOST / "plugins/dsh-host").resolve(), \
        "顶着我们包名的插件装不进来"
    with pytest.raises(tarfile.TarError):
        unpack_plugin(b"not a tarball", tmp_path / "cache" / "bad")


def test_extension_layers_go_between_our_layers_and_the_uploaded_plugins(tmp_path):
    """扩展多挂的配置层（KNOWWORK_HOST_BUNDLES，例如造插件）：试装的宿主同共享宿主一样挂上，排在开源那几层之后、上传的插件之前；
    名字不对、没装的报错（不悄悄少挂一层）。"""
    runtime = tmp_path / "runtime"
    (runtime / "node_modules" / "@kw-demo" / "host-layer").mkdir(parents=True)
    layers = extra_layers(runtime, " @kw-demo/host-layer ,")
    assert layers == {"@kw-demo/host-layer": runtime / "node_modules" / "@kw-demo" / "host-layer"}
    assert extra_layers(runtime, None) == {}
    for bad in ("../evil", "@knowwork/Missing", "@knowwork/missing"):
        with pytest.raises(ValueError):
            extra_layers(runtime, bad)
    plugin = tmp_path / "cache" / "p1"
    unpack_plugin(plugin_archive(), plugin)
    install_profile(tmp_path / "home", template=RUNTIME_HOST / "profile",
                    bundles={"@knowwork/dsh-host": RUNTIME_HOST / "plugins" / "dsh-host"},
                    plugins={"kw-demo-notes": plugin}, layers=layers)
    profile = tmp_path / "home" / "profiles" / "knowwork-host"
    bundles = json.loads((profile / "package.json").read_text())["dsh"]["profile"]["bundles"]
    assert bundles[-2:] == ["@kw-demo/host-layer", "kw-demo-notes"]
    assert (profile / "node_modules/@kw-demo/host-layer").resolve() == layers["@kw-demo/host-layer"].resolve()


def test_repack_moves_the_plugin_under_its_digest():
    from knowwork_server.hosts.docker_launcher import container_name, repack

    with tarfile.open(fileobj=io.BytesIO(repack(plugin_archive(), "d" * 64)), mode="r") as tar:
        names = tar.getnames()
        assert f"{'d' * 64}/package.json" in names and f"{'d' * 64}/index.mjs" in names
        assert all(member.isfile() or member.isdir() for member in tar)
    assert container_name("pi_1") == container_name("pi_1") != container_name("pi_2")


class FakeEngine:
    """容器起法要用到的 Docker 操作，只记调用；上次没收干净的同名容器还在。"""

    def __init__(self) -> None:
        self.removed: list[str] = []
        self.created: list[dict] = []

    async def ensure_image(self, image):
        return None

    async def inspect_container(self, ref):
        return {"Id": "kw-stale"} if ref.startswith("kw-plugin-trial-") and "kw-stale" not in self.removed else None

    async def remove_container(self, container_id):
        self.removed.append(container_id)

    async def create_container(self, name, options):
        self.created.append(options)
        raise RuntimeError("到这里就够了")


async def test_a_trial_container_replaces_a_stale_one_and_keeps_nothing():
    """一次性：上次没收干净的同名容器先删掉；插件和主目录都在匿名卷里（随容器删），不挂任何人的具名卷；姿态同共享宿主。"""
    from knowwork_server.hosts.docker_launcher import DockerLauncher, HostPosture

    engine = FakeEngine()
    launcher = DockerLauncher(engine, HostPosture(image="registry/knowwork-runtime-host:v0.1.5", network="net"), env={})
    with pytest.raises(LaunchFailed):
        await launcher.launch("pi_1", [])
    assert engine.removed == ["kw-stale"]
    [options] = engine.created
    assert "volumes" not in options and [mount["Target"] for mount in options["mounts"]] == ["/plugins", "/data/dsh"]
    assert options["read_only"] and options["cap_drop"] == ["ALL"] and options["labels"]["com.knowwork.plugin-trial.label"] == "pi_1"


@pytest.mark.skipif(not os.environ.get("KNOWWORK_TEST_PLUGIN_HOST_IMAGE"),
                    reason="要本机 Docker 和构建好的宿主镜像：KNOWWORK_TEST_PLUGIN_HOST_IMAGE=knowwork-runtime-host:dev")
async def test_a_trial_container_starts_with_the_plugin(tmp_path):
    """真起容器（CI 不跑）：容器起得来、就绪、插件登记进了配置档、读得到插件清单；停掉就删。"""
    import docker

    from knowwork_server.hosts.docker_launcher import DockerLauncher, HostPosture, container_name
    from knowwork_server.sandbox.docker_engine import DockerEngine

    engine = DockerEngine(lambda: docker.from_env(timeout=30))
    client = docker.from_env()
    network = f"kw-test-host-link-{os.getpid()}"
    client.networks.create(network, internal=False)
    label = f"trial-{os.getpid()}"
    launcher = DockerLauncher(engine, HostPosture(image=os.environ["KNOWWORK_TEST_PLUGIN_HOST_IMAGE"], network=network,
                                                  publish=True),
                              env={"KNOWWORK_MODEL": "default", "KNOWWORK_MODEL_BASE_URL": "http://127.0.0.1:1/v1"})
    try:
        started = asyncio.get_running_loop().time()
        launched = await launcher.launch(label, [host_plugin()])
        print(f"试装宿主容器启动到就绪 {asyncio.get_running_loop().time() - started:.1f} 秒")
        try:
            container = client.containers.get(container_name(label))
            manifest = await engine.read_file(container.id, "/data/dsh/profiles/knowwork-host/package.json",
                                              max_bytes=65536)
            assert "kw-demo-notes" in json.loads(manifest)["dsh"]["profile"]["bundles"]
            assert container.attrs["HostConfig"]["ReadonlyRootfs"] and container.attrs["HostConfig"]["CapDrop"] == ["ALL"]
            kernel = HostKernel(launched.base_url, launched.token)
            inventory = await kernel.plugin_inventory()
            await kernel.aclose()
            assert "demo_notes_echo" in inventory.tools
        finally:
            await launched.stop()
        assert not [c for c in client.containers.list(all=True) if c.name == container_name(label)], "停掉就删"
    finally:
        await engine.aclose()
        client.networks.get(network).remove()


def test_docker_trial_needs_an_enabled_sandbox():
    assert not trial_enabled("docker", sandbox_enabled=False)
    assert trial_enabled("docker", sandbox_enabled=True)
    assert not trial_enabled("off", sandbox_enabled=True)
    assert trial_enabled("process", sandbox_enabled=False)
    assert trial_enabled("kubernetes", sandbox_enabled=True)
