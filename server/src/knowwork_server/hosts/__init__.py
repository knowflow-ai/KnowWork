"""试装用的一次性宿主：上传的插件进共享宿主之前，在 worker 里起一个装着它的宿主真加载一遍（trial.py）。

只有一个共享宿主（方案 tech-design-shared-host-plugins）：空间插件试装通过后，共享宿主运行中按会话装上；个人插件只在
桌面端的本机宿主里跑。KNOWWORK_PLUGIN_TRIAL=off（默认）时不试装，空间插件不给云端对话用。
"""

from .assembly import build_launcher, host_env
from .launcher import HostLauncher, HostPlugin, ProcessLauncher

__all__ = ["HostLauncher", "HostPlugin", "ProcessLauncher", "build_launcher", "host_env"]
