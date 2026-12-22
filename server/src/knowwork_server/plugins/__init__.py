"""插件：DSH 宿主里的官方能力，按空间、按人开关（管理后台「能力接入 → 插件」、主菜单的插件页）。

预置插件是我们审过、随版本发布的；管理员给每个定档（关闭、全员启用、可选），成员在可选的里面自己开关。每次编运行配置时
算出这个人生效的插件键，写进开会话的合同，宿主按它装官方 Agent 预设。方案见插件方案文档。
"""

from dataclasses import dataclass

from sqlalchemy.ext.asyncio import async_sessionmaker

from .api import build_me_router, build_router
from .catalog import CATALOG, CatalogPlugin, plugin_denials
from .hooks import PresetPluginHooks, SessionPluginFacts
from .service import PluginService
from .uploads import RESOURCE_TYPE, Access, Blobs, UploadService
from .uploads_api import build_my_uploads_router, build_uploads_router

PLUGIN_RLS_TABLES = ("plugin_installation", "plugin_switch", "plugin_workspace_setting", "plugin_data",
                     "plugin_record", "plugin_record_change")


@dataclass(frozen=True)
class Plugins:
    service: PluginService  # 预置插件的档与个人开关
    uploads: UploadService  # 上传的插件：空间插件与个人插件
    # 预置插件的会话设置与就绪检查：插件模块装配时登记，编会话档案时统一调用（hooks.py）
    hooks: PresetPluginHooks


def build_plugins(sessionmaker: async_sessionmaker, access: Access, blobs: Blobs, *, cloud: bool = False,
                  ui_network: bool = False, npm: bool = False) -> Plugins:
    """sessionmaker 要用按空间的工厂（行级安全）；blobs 是放插件压缩包的对象存储；cloud 是这个部署开没开试装（开了空间插件才给云端对话用）；
    ui_network 是开没开插件界面联网（管理页据此说明声明的地址生不生效，真正的筛选在 ui_service.UiNetwork）。
    npm 是能不能从 npm 添加（取包在会话沙箱里做，没开沙箱就不行）。
    空间插件「给谁用」走资源授权，这里登记它的资源类型 plugin（plugin:<插件编号>）。"""
    register = getattr(access, "add_resource_types", None)
    if register is not None:
        register(frozenset({RESOURCE_TYPE}))
    return Plugins(service=PluginService(sessionmaker, access),
                   uploads=UploadService(sessionmaker, access, blobs, cloud=cloud, ui_network=ui_network, npm=npm),
                   hooks=PresetPluginHooks())


__all__ = ["CATALOG", "PLUGIN_RLS_TABLES", "CatalogPlugin", "PluginService", "Plugins", "PresetPluginHooks",
           "SessionPluginFacts", "UploadService", "build_me_router", "build_my_uploads_router", "build_plugins",
           "build_router", "build_uploads_router", "plugin_denials"]
