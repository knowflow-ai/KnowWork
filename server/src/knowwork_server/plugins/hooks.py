"""预置插件的会话钩子：会话设置与就绪检查的通用通道（方案 tech-design-preset-plugins 4.4、4.5）。

预置插件的开关（档位、给谁用、个人开关）是插件模块之上的通用机制，具体插件不碰；插件自己有两件事要告诉会话：
- settings：按空间的设置，进会话合同的 pluginSettings[键]，宿主插件按自己的键读（例如联网搜索的网页读取方式）；
- denied：配置不全、或这一端做不到时这段对话要收掉的工具（例如联网搜索没填服务商的 Key 时收掉 web_search）。第三个参数
  device 说这段对话是不是在用户设备上执行：有的条件只管云端（例如部署没开会话沙箱）。
插件模块在装配时登记这两个回调；编会话档案时只对这个人生效的键调用，档案编译器不认识具体插件。

加一个预置插件要做的固定几步见方案 4.6；不需要设置、也不会配置不全的插件不用登记。
"""

import json
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from .catalog import catalog_keys

SettingsOf = Callable[[str, str], Awaitable[Mapping[str, Any] | None]]
DeniedOf = Callable[[str, str, bool], Awaitable[Iterable[str]]]
MAX_SETTINGS_BYTES = 4096  # 一个插件的设置序列化以后的上限：进合同、进档案快照，只放小东西


@dataclass(frozen=True)
class _Hooks:
    settings: SettingsOf | None
    denied: DeniedOf | None


@dataclass(frozen=True)
class SessionPluginFacts:
    """这段对话的插件设置（键 → 设置）与配置不全时要收掉的工具。"""

    settings: Mapping[str, Mapping[str, Any]]
    denied: tuple[str, ...]


class PresetPluginHooks:
    def __init__(self, keys: frozenset[str] | None = None) -> None:
        self._keys = catalog_keys() if keys is None else keys
        self._hooks: dict[str, _Hooks] = {}

    def register(self, key: str, *, settings: SettingsOf | None = None, denied: DeniedOf | None = None) -> None:
        if key not in self._keys:
            raise ValueError(f"预置插件目录里没有这个键：{key}")
        if key in self._hooks:
            raise ValueError(f"预置插件的会话钩子重复登记：{key}")
        self._hooks = {**self._hooks, key: _Hooks(settings=settings, denied=denied)}

    async def for_session(self, workspace_id: str, user_id: str, keys: Iterable[str],
                          device: bool = False) -> SessionPluginFacts:
        """只对这个人生效的键调用；设置为空的不带，超过上限的当成插件的错（不悄悄截断）。"""
        settings: dict[str, Mapping[str, Any]] = {}
        denied: set[str] = set()
        for key in sorted(set(keys)):
            hooks = self._hooks.get(key)
            if hooks is None:
                continue
            if hooks.settings is not None:
                value = await hooks.settings(workspace_id, user_id)
                if value:
                    if len(json.dumps(value, ensure_ascii=False).encode()) > MAX_SETTINGS_BYTES:
                        raise ValueError(f"预置插件 {key} 的会话设置超过 {MAX_SETTINGS_BYTES} 字节")
                    settings[key] = dict(value)
            if hooks.denied is not None:
                denied.update(await hooks.denied(workspace_id, user_id, device))
        return SessionPluginFacts(settings=settings, denied=tuple(sorted(denied)))
