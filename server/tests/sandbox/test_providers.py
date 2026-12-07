"""扩展提供的沙箱后端（sandbox/providers.py）：按 KNOWWORK_SANDBOX_BACKEND 的名字找扩展；会话沙箱、Office、插件试装都用它；
没装提供它的扩展时报配置错；两个扩展提供同名后端时不启动。自带的 Docker 照旧。"""

import secrets
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

import pytest

from knowwork_server.config import Settings
from knowwork_server.extensions import NO_LICENSE, Extensions
from knowwork_server.hosts import build_launcher
from knowwork_server.office import office_backend
from knowwork_server.sandbox import SandboxSettings, build_backend, build_sandbox


class FakeBackend:
    """只用来认身份：这些测试不真起容器。"""

    def __init__(self, settings: SandboxSettings) -> None:
        self.settings = settings

    async def aclose(self) -> None:
        return None


@dataclass
class FakeProvider:
    built: list[FakeBackend] = field(default_factory=list)
    launched: list[tuple[Any, str, int, Mapping[str, str]]] = field(default_factory=list)

    def build(self, settings: SandboxSettings) -> FakeBackend:
        backend = FakeBackend(settings)
        self.built.append(backend)
        return backend

    def trial_launcher(self, backend: Any, *, image: str, memory_bytes: int, env: Mapping[str, str]) -> str:
        self.launched.append((backend, image, memory_bytes, env))
        return "launcher"


@dataclass
class FakeExtension:
    name: str
    sandbox_backends: Mapping[str, Any]
    license_module: None = None
    model_modules: tuple[str, ...] = ()
    rls_tables: tuple[str, ...] = ()
    migrations: None = None


def settings(**overrides: Any) -> Settings:
    return Settings(host_token="t" * 32, master_key=secrets.token_hex(32), **overrides)


def test_an_extension_backend_is_found_by_name():
    provider = FakeProvider()
    module = build_sandbox(SandboxSettings(backend="cluster", image="kw-sandbox:1"), providers={"cluster": provider})
    assert module is not None and module.backend is provider.built[0]
    assert module.provider is provider and module.backend_name == "cluster"
    assert module.docker_engine is None


def test_choosing_a_backend_no_extension_provides_is_a_configuration_error():
    with pytest.raises(ValueError, match="KNOWWORK_SANDBOX_BACKEND=cluster：没有装提供这种后端的扩展"):
        build_sandbox(SandboxSettings(backend="cluster", image="kw-sandbox:1"))
    with pytest.raises(ValueError, match="没有装提供这种后端的扩展"):
        build_backend(SandboxSettings(backend="cluster", image="kw-sandbox:1"), providers={"other": FakeProvider()})


def test_choosing_an_extension_backend_turns_the_sandbox_on_and_docker_still_needs_opting_in():
    assert SandboxSettings(backend="cluster", image="kw-sandbox:1").enabled
    assert not SandboxSettings().enabled
    assert build_sandbox(SandboxSettings()) is None
    with pytest.raises(ValueError):
        SandboxSettings(backend="Cluster!")


def test_office_editors_go_on_the_same_kind_of_backend():
    provider = FakeProvider()
    backend = office_backend(SandboxSettings(backend="cluster", image="kw-sandbox:1"), {"cluster": provider})
    assert backend is provider.built[0], "Office 另建一个后端（自己的连接）"
    assert office_backend(SandboxSettings(docker_enabled=True), {"cluster": provider}) is None, "Docker 照旧"


def test_plugin_trial_hosts_start_on_the_extension_backend():
    provider = FakeProvider()
    module = build_sandbox(SandboxSettings(backend="cluster", image="kw-sandbox:1"), providers={"cluster": provider})
    launcher = build_launcher(settings(plugin_trial="cluster", plugin_host_image="host:1", plugin_host_memory_mb=512),
                              docker_engine=None, sandbox=module)
    assert launcher == "launcher"
    backend, image, memory, env = provider.launched[0]
    assert backend is module.backend and image == "host:1" and memory == 512 * 1024 * 1024
    assert env["KNOWWORK_MODEL"], "试装宿主拿到的是 host_env 那一套"


def test_plugin_trial_on_a_backend_the_sessions_do_not_use_is_refused():
    docker_only = build_sandbox(SandboxSettings(docker_enabled=True), backend=FakeBackend(SandboxSettings()))
    with pytest.raises(ValueError, match="要会话沙箱也用这种后端"):
        build_launcher(settings(plugin_trial="cluster", plugin_host_image="host:1"), docker_engine=None,
                       sandbox=docker_only)
    module = build_sandbox(SandboxSettings(backend="cluster", image="kw-sandbox:1"), providers={"cluster": FakeProvider()})
    with pytest.raises(ValueError, match="KNOWWORK_PLUGIN_HOST_IMAGE"):
        build_launcher(settings(plugin_trial="cluster"), docker_engine=None, sandbox=module)


def test_extensions_pool_their_backends_and_refuse_two_with_one_name():
    first, second = FakeProvider(), FakeProvider()
    pooled = Extensions(license=NO_LICENSE, active=(FakeExtension("a", {"cluster": first}),
                                                    FakeExtension("b", {"other": second}),
                                                    FakeExtension("c", {})))  # type: ignore[arg-type]
    assert pooled.sandbox_backends == {"cluster": first, "other": second}
    clash = Extensions(license=NO_LICENSE, active=(FakeExtension("a", {"cluster": first}),
                                                   FakeExtension("b", {"cluster": second})))  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="两个扩展都提供"):
        _ = clash.sandbox_backends
