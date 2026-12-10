"""测试用的示例内置工具：只读、能同时执行、不要参数。产品里原来的 kw_now 去掉了（当前时间由宿主的官方时间插件给），
测试里仍要一个现成的内置工具，名字照旧叫 kw_now，各测试的断言不用改。"""

from knowwork_server.tools.registry import BuiltinTool, ToolSpec


async def _now(_ctx, _arguments) -> str:
    return "2026-01-01T00:00:00+00:00"


KW_NOW = BuiltinTool(
    spec=ToolSpec(name="kw_now", description="返回当前时间（测试用的示例工具）。",
                  input_schema={"type": "object", "properties": {}, "additionalProperties": False},
                  risk="read", concurrent=True),
    handler=_now,
)
