"""宿主官方存储的内部接口：共享宿主的 remote-storage.mjs 按官方后端约定读写单元。

- GET  /internal/host/v1/storage/{unit}          整个单元 {name, version, global, tables}；没有 404
- PUT  /internal/host/v1/storage/{unit}          整份导入（宿主本地的老数据）：已有 409，不覆盖
- PUT  /internal/host/v1/storage/{unit}?replaces=N  整份换掉（宿主升级，旧格式转成新的）：库里不是第 N 版就 409
- PUT  /internal/host/v1/storage/{unit}/record   写一条（按键覆盖）
- POST /internal/host/v1/storage/{unit}/delete   按键删一批；删了才盖版本戳（官方约定：删不存在的不算改动）
- PUT  /internal/host/v1/storage/{unit}/global   写全局值

每个改动一个事务：单元没有就建、盖上宿主给的版本戳，再改记录；提交后才回，宿主据此认为已持久。宿主令牌认证。
"""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..host_storage.access import HostAccess, single_host
from .models import HostStorageRecord, HostStorageUnit

# 官方 dsh-storage 的 UNIT_NAME_RE，单元名、表名同一个规则
NAME_PATTERN = r"^[a-z][a-z0-9_]{0,63}$"
UnitName = Annotated[str, Path(pattern=NAME_PATTERN)]


class RecordBody(BaseModel):
    table: str = Field(pattern=NAME_PATTERN)
    key: str = Field(min_length=1, max_length=512)
    value: Any
    version: int = Field(ge=0)


class DeleteBody(BaseModel):
    table: str = Field(pattern=NAME_PATTERN)
    keys: list[Annotated[str, Field(min_length=1, max_length=512)]] = Field(max_length=10_000)
    version: int = Field(ge=0)


class GlobalBody(BaseModel):
    value: Any
    version: int = Field(ge=0)


class UnitBody(BaseModel):
    version: int = Field(ge=0)
    global_: Any = Field(default=None, alias="global")
    tables: dict[Annotated[str, Field(pattern=NAME_PATTERN)], dict[str, Any]] = Field(default_factory=dict)


async def _stamp(session, unit: str, version: int, **values) -> None:
    """单元没有就建，盖上版本戳（和要改的全局值）。"""
    statement = insert(HostStorageUnit).values(name=unit, version=version, **values)
    await session.execute(statement.on_conflict_do_update(index_elements=[HostStorageUnit.name],
                                                          set_={"version": version, **values}))


def build_host_storage_router(sessionmaker: async_sessionmaker, host_token: str, *,
                              access_provider=None) -> APIRouter:
    router = APIRouter(prefix="/internal/host/v1/storage")
    require_host = access_provider or single_host(host_token)

    @router.get("/{unit}")
    async def read_unit(unit: UnitName, access: Annotated[HostAccess, Depends(require_host)]) -> dict:
        """读宿主存储的一个单元"""
        unit = access.prefix + unit
        async with access.session(sessionmaker) as session:
            found = await session.get(HostStorageUnit, unit)
            if found is None:
                raise HTTPException(status_code=404, detail="没有这个单元")
            rows = (await session.execute(select(HostStorageRecord.table_name, HostStorageRecord.key,
                                                 HostStorageRecord.value)
                                          .where(HostStorageRecord.unit == unit))).all()
        tables: dict[str, dict[str, Any]] = {}
        for table, key, value in rows:
            tables.setdefault(table, {})[key] = value
        return {"name": unit.removeprefix(access.prefix), "version": found.version, "global": found.global_value, "tables": tables}

    @router.put("/{unit}", status_code=201, response_class=Response)
    async def import_unit(unit: UnitName, body: UnitBody,
                          access: Annotated[HostAccess, Depends(require_host)], replaces: Annotated[int | None, Query(ge=0)] = None) -> Response:
        """整份导入宿主本地的老数据（已有不覆盖），或把旧版的单元整份换成新版"""
        unit = access.prefix + unit
        async with access.session(sessionmaker) as session:
            found = await session.get(HostStorageUnit, unit, with_for_update=True)
            if found is None and replaces is not None:
                raise HTTPException(status_code=409, detail="没有要换的单元")
            if found is not None:
                if replaces is None:
                    raise HTTPException(status_code=409, detail="已经有这个单元")
                if found.version != replaces:
                    raise HTTPException(status_code=409, detail="单元的版本已经变了")
                await session.delete(found)  # 记录跟着级联删；和下面的新内容同一个事务，中途失败还是旧的一整份
                await session.flush()
            session.add(HostStorageUnit(name=unit, version=body.version, global_value=body.global_))
            try:
                await session.flush()  # 先有单元再有记录（两表没声明关系，ORM 不知道先后）
            except IntegrityError as error:  # 同时来了两次导入
                raise HTTPException(status_code=409, detail="已经有这个单元") from error
            session.add_all([HostStorageRecord(unit=unit, table_name=table, key=key, value=value)
                             for table, rows in body.tables.items() for key, value in rows.items()])
            await access.commit(session)
        return Response(status_code=201)

    @router.put("/{unit}/record", status_code=204, response_class=Response)
    async def put_record(unit: UnitName, body: RecordBody,
                          access: Annotated[HostAccess, Depends(require_host)]) -> Response:
        """写宿主存储的一条记录"""
        unit = access.prefix + unit
        async with access.session(sessionmaker) as session:
            await _stamp(session, unit, body.version)
            statement = insert(HostStorageRecord).values(unit=unit, table_name=body.table, key=body.key, value=body.value)
            await session.execute(statement.on_conflict_do_update(
                index_elements=[HostStorageRecord.unit, HostStorageRecord.table_name, HostStorageRecord.key],
                set_={"value": body.value}))
            await access.commit(session)
        return Response(status_code=204)

    @router.post("/{unit}/delete")
    async def delete_records(unit: UnitName, body: DeleteBody,
                          access: Annotated[HostAccess, Depends(require_host)]) -> dict[str, int]:
        """删宿主存储的一批记录"""
        unit = access.prefix + unit
        async with access.session(sessionmaker) as session:
            if not body.keys:
                return {"deleted": 0}
            result = await session.execute(delete(HostStorageRecord).where(
                HostStorageRecord.unit == unit, HostStorageRecord.table_name == body.table,
                HostStorageRecord.key.in_(body.keys)))
            if result.rowcount:
                await _stamp(session, unit, body.version)
            await access.commit(session)
        return {"deleted": result.rowcount or 0}

    @router.put("/{unit}/global", status_code=204, response_class=Response)
    async def put_global(unit: UnitName, body: GlobalBody,
                          access: Annotated[HostAccess, Depends(require_host)]) -> Response:
        """写宿主存储一个单元的全局值"""
        unit = access.prefix + unit
        async with access.session(sessionmaker) as session:
            await _stamp(session, unit, body.version, global_value=body.value)
            await access.commit(session)
        return Response(status_code=204)

    return router
