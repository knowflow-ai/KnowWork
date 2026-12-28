"""上传的插件能放在哪种宿主：由它的运行条件推出来，上传、改适用于、转成空间插件、页面说明都用这一份结论。

两种宿主的前提不一样：
- 共享宿主（云端对话）：一个进程服务所有人，上面有别人的数据，命令和文件本该落在会话沙箱里。插件自己起进程、写文件，或带上
  本包以外的模块（本机跑命令、自带连接的官方插件），就绕开了会话沙箱和业务服务；读全部会话的会把别人的对话给用的人看到，都不能放；
- 本机宿主（桌面端）：机器归用户一人，DSH 社区插件按「一个宿主一个主人」写的都符合前提。

运行条件从登记表已有的列推出（用到的能力、组件清单、页面声明），不另存一份，规则改了老插件的说明跟着变；新加的
扫描项例外，能力是添加时扫好存下的，老插件要重新添加才算得上。能力是按关键字扫的，会漏，所以这里不是安全边界：能放共享宿主的，仍要管理员审核、试装通过。只读文件的不拦：多数是读自己包里的资源。
"""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from .models import TARGET_CLOUD, TARGET_DEVICE

# 有这些能力的不进共享宿主：能力（archive.py 的键）→ 给人看的原因
_CLOUD_BLOCKERS = {
    "process": "会在宿主上起进程、执行命令",
    "threads": "会在宿主上开工作线程",
    "fs-write": "会直接往宿主的磁盘写文件",
    "all-sessions": "会读宿主上的全部会话，云端对话的宿主上是所有人的会话",
}
MAX_LISTED = 5


@dataclass(frozen=True)
class Placement:
    targets: tuple[str, ...]  # 能放在哪：cloud、device
    cloud_blockers: tuple[str, ...] = ()  # 为什么不能给云端对话用；能用时为空
    notes: tuple[str, ...] = ()  # 装上以后和官方界面里不一样的地方

    @property
    def cloud(self) -> bool:
        return not self.cloud_blockers


def foreign_modules(name: str, modules: Iterable[str]) -> tuple[str, ...]:
    """不是加载本包代码的模块（包名或「包名/子路径」以外的），去重，按出现的先后。"""
    return tuple(dict.fromkeys(module for module in modules if module != name and not module.startswith(f"{name}/")))


def placement_of(name: str, capabilities: Iterable[str], modules: Iterable[str], *,
                 page: Mapping[str, Any] | None = None) -> Placement:
    """page 是登记表的 page（page_manifest.PageManifest.to_json）。"""
    found = set(capabilities)
    blockers = [reason for key, reason in _CLOUD_BLOCKERS.items() if key in found]
    foreign = foreign_modules(name, modules)
    if foreign:
        blockers.append("会加载本插件以外的模块：" + "、".join(foreign[:MAX_LISTED]))
    notes: tuple[str, ...] = ()
    client = (page or {}).get("client")
    if client and "official-config" in found:
        notes = ("插件自带的配置页在桌面端的插件页里打开",)
    elif client and not client.get("places"):
        notes = ("它的界面不在左栏菜单、整页或对话右侧，这里不显示；只改界面的插件装上没有效果",)
    return Placement(targets=(TARGET_DEVICE,) if blockers else (TARGET_CLOUD, TARGET_DEVICE),
                     cloud_blockers=tuple(blockers), notes=notes)
