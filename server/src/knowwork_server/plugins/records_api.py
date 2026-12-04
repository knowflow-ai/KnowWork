"""插件数据表的接口：挂在插件数据接口（data.py）同一个前缀下，同一套令牌（共享宿主带这段会话的工具令牌，本机宿主带按人换的
插件数据令牌），认出「空间 + 人」后交给 records.py 按档位与规则判。

插件名由宿主从调用方插件的配置条目认出（同键值接口）。「界面发起」由宿主带请求头 x-knowwork-ui: 1（宿主给界面调操作打的
标记，ui-calls.mjs）：只有带着它，字段流转里写了 uiOnly 的那几步才放行。它挡的是被注入的模型替用户批了，不挡插件代码本身。
"""

import re
from collections.abc import Awaitable, Callable
from typing import Annotated, Any

from fastapi import APIRouter, Header
from pydantic import BaseModel, Field

from .records import Records

_TABLE = r"^[a-z][a-z0-9_]{0,39}$"


class _Table(BaseModel):
    plugin: str = Field(min_length=1, max_length=128)
    table: str = Field(pattern=_TABLE)


class _Record(_Table):
    id: str = Field(min_length=1, max_length=64)


class _Insert(_Table):
    values: dict[str, Any]


class _Update(_Record):
    values: dict[str, Any]
    revision: int | None = Field(default=None, ge=1)


class _Query(_Table):
    query: dict[str, Any] = Field(default_factory=dict)


class _Sql(BaseModel):
    plugin: str = Field(min_length=1, max_length=128)
    statement: str = Field(min_length=1, max_length=10_000)
    params: list[str | int | float | bool | None] = Field(default_factory=list, max_length=100)


class _Me(BaseModel):
    plugin: str = Field(min_length=1, max_length=128)


_UI = re.compile(r"^(1|true)$")


def add_record_routes(router: APIRouter, records: Records, owner: Any, check: Callable[..., None],
                      run: Callable[[Awaitable[Any]], Awaitable[Any]]) -> None:
    """owner 是认人的依赖（得出 (空间, 人)），check 校验插件名，run 把拒绝换成 HTTP 错误；都和键值接口共用。"""

    @router.post("/records/insert")
    async def insert_record(body: _Insert, who: owner) -> dict[str, Any]:
        """往插件的数据表里新建一条记录"""
        check(body)
        return await run(records.insert(*who, body.plugin, body.table, body.values))

    @router.post("/records/update")
    async def update_record(body: _Update, who: owner,
                            ui: Annotated[str, Header(alias="x-knowwork-ui")] = "") -> dict[str, Any]:
        """按字段改插件数据表里的一条记录"""
        check(body)
        return await run(records.update(*who, body.plugin, body.table, body.id, body.values, revision=body.revision,
                                        ui=bool(_UI.match(ui))))

    @router.post("/records/delete")
    async def delete_record(body: _Record, who: owner) -> dict[str, bool]:
        """删插件数据表里的一条记录"""
        check(body)
        return {"deleted": await run(records.delete(*who, body.plugin, body.table, body.id))}

    @router.post("/records/get")
    async def get_record(body: _Record, who: owner) -> dict[str, Any]:
        """取插件数据表里的一条记录"""
        check(body)
        found = await run(records.get(*who, body.plugin, body.table, body.id))
        return {"found": found is not None, "record": found}

    @router.post("/records/query")
    async def query_records(body: _Query, who: owner) -> dict[str, Any]:
        """查插件数据表（结构化查询）"""
        check(body)
        return await run(records.query(*who, body.plugin, body.table, body.query))

    @router.post("/records/history")
    async def record_history(body: _Record, who: owner) -> dict[str, Any]:
        """取插件数据表里一条记录的改动经过"""
        check(body)
        return {"history": await run(records.history(*who, body.plugin, body.table, body.id))}

    @router.post("/sql")
    async def run_sql(body: _Sql, who: owner) -> dict[str, Any]:
        """在插件的数据表上跑只读 SQL（内存 SQLite，只装看得到的行）"""
        check(body)
        return await run(records.sql(*who, body.plugin, body.statement, body.params))

    @router.post("/me")
    async def plugin_me(body: _Me, who: owner) -> dict[str, Any]:
        """这个人对这个插件是什么档"""
        check(body)
        return await run(records.me(*who, body.plugin))
