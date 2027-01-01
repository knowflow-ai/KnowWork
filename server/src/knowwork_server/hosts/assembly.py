"""试装用的一次性宿主的装配（worker 里用）：按 KNOWWORK_PLUGIN_TRIAL 选起法，环境变量同共享宿主那套回调入口。"""

from typing import Any, Protocol

from .launcher import HostLauncher, ProcessLauncher


class Settings(Protocol):
    plugin_trial: str
    plugin_host_image: str
    plugin_host_network: str
    plugin_host_memory_mb: int
    plugin_host_publish: bool
    plugin_host_runtime_dir: str
    plugin_host_dir: str
    plugin_host_node_bin: str
    plugin_host_callback_url: str
    plugin_host_model_base_url: str
    internal_url: str
    host_model_alias: str


def trial_enabled(mode: str, *, sandbox_enabled: bool) -> bool:
    """Docker 试装依赖沙箱。保留叠加文件但显式关掉沙箱时，API 和 worker 都不能启用它。"""
    return mode != "off" and (mode != "docker" or sandbox_enabled)


def host_env(settings: Settings) -> dict[str, str]:
    """一次性宿主的环境变量：和共享宿主同一套回调入口（编排里 runtime-host 的那几项）。"""
    callback = (settings.plugin_host_callback_url or settings.internal_url).rstrip("/")
    model = settings.plugin_host_model_base_url or f"{callback}/internal/model/v1"
    return {
        "KNOWWORK_MODEL": settings.host_model_alias,
        "KNOWWORK_MODEL_BASE_URL": model,
        "KNOWWORK_TOOLS_BASE_URL": f"{callback}/internal/extensions/tools",
        "KNOWWORK_SKILLS_BASE_URL": f"{callback}/internal/extensions/skills",
        "KNOWWORK_SANDBOX_BASE_URL": f"{callback}/internal/extensions/sandbox",
        "KNOWWORK_CONTENT_SAFETY_BASE_URL": f"{callback}/internal/extensions/content-safety",
        "KNOWWORK_ACTIVATION_BASE_URL": f"{callback}/internal/host/v1",
        "KNOWWORK_PLUGIN_DATA_BASE_URL": f"{callback}/internal/extensions/plugin-data",
    }


def build_launcher(settings: Settings, *, docker_engine: Any | None, sandbox: Any | None = None) -> HostLauncher:
    """按 KNOWWORK_PLUGIN_TRIAL 起试装用的宿主：process 直接起进程（只给本机开发，插件代码没有隔离），docker 起容器；
    别的名字是扩展提供的沙箱后端，试装宿主起在会话沙箱用的那个后端上（sandbox 是 SandboxModule，要是同一种后端）。"""
    if settings.plugin_trial == "process":
        if not settings.plugin_host_runtime_dir:
            raise ValueError("KNOWWORK_PLUGIN_TRIAL=process 要给 KNOWWORK_PLUGIN_HOST_RUNTIME_DIR（runtime-host 的目录）")
        return ProcessLauncher(runtime_dir=settings.plugin_host_runtime_dir, root=settings.plugin_host_dir,
                               env=host_env(settings), node_bin=settings.plugin_host_node_bin)
    if settings.plugin_trial != "docker":
        provider = getattr(sandbox, "provider", None)
        if provider is None or sandbox.backend_name != settings.plugin_trial:
            raise ValueError(f"KNOWWORK_PLUGIN_TRIAL={settings.plugin_trial} 要会话沙箱也用这种后端"
                             f"（KNOWWORK_SANDBOX_BACKEND={settings.plugin_trial}，并装了提供它的扩展）")
        if not settings.plugin_host_image:
            raise ValueError(f"KNOWWORK_PLUGIN_TRIAL={settings.plugin_trial} 要给 KNOWWORK_PLUGIN_HOST_IMAGE")
        return provider.trial_launcher(sandbox.backend, image=settings.plugin_host_image,
                                       memory_bytes=settings.plugin_host_memory_mb * 1024 * 1024, env=host_env(settings))
    from .docker_launcher import DockerLauncher, HostPosture

    if docker_engine is None:
        raise ValueError("KNOWWORK_PLUGIN_TRIAL=docker 要先打开会话沙箱的 Docker 后端（试装用同一个 Docker）")
    if not settings.plugin_host_image or not settings.plugin_host_network:
        raise ValueError("KNOWWORK_PLUGIN_TRIAL=docker 要给 KNOWWORK_PLUGIN_HOST_IMAGE 和 KNOWWORK_PLUGIN_HOST_NETWORK")
    posture = HostPosture(image=settings.plugin_host_image, network=settings.plugin_host_network,
                          memory_bytes=settings.plugin_host_memory_mb * 1024 * 1024,
                          publish=settings.plugin_host_publish)
    return DockerLauncher(docker_engine, posture, env=host_env(settings))
