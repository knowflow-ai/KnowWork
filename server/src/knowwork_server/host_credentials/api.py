"""宿主官方凭据服务记录的内部接口：共享宿主的 remote-credentials.mjs 按官方提供方约定读写记录。

- GET    /internal/host/v1/credentials/records                     列出 [{key, kind}]（不带值）
- GET    /internal/host/v1/credentials/records/{scope}/{id}        {record, version}；没有 404
- PUT    /internal/host/v1/credentials/records/{scope}/{id}        {record, version}：version 是宿主读到的版本（没有时为空），
                                                                     对不上回 409，宿主重读再改（官方 modifyRecord 的读、改、写排他）
- DELETE /internal/host/v1/credentials/records/{scope}/{id}        {deleted}；没有也不报错
键段同官方 credentialKey 的规则；记录照官方两种：api-key（key、env）和 grant（payload 是不透明的 JSON）。宿主令牌认证。
"""

import json
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Path
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..host_storage.access import HostAccess, single_host
from ..knowledge.crypto import SecretBox, SecretError
from .models import HostCredentialRecord

# 主密钥按用途派生的加密子密钥（knowledge/crypto.py 的 SecretBox）
PURPOSE = "host-credentials"
# 官方 dsh-credentials 的 KEY_SEGMENT_PATTERN
SEGMENT_PATTERN = r"^[a-z][a-z0-9-]*$"
Segment = Annotated[str, Path(pattern=SEGMENT_PATTERN, max_length=128)]
MAX_RECORD_BYTES = 64 * 1024


class ApiKeyRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["api-key"]
    key: str | None = Field(default=None, min_length=1)
    env: dict[Annotated[str, Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]*$")], str] | None = None


class GrantRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["grant"]
    payload: Any


class PutBody(BaseModel):
    record: Annotated[ApiKeyRecord | GrantRecord, Field(discriminator="kind")]
    version: int | None = Field(default=None, ge=0)


def _plain(record: ApiKeyRecord | GrantRecord) -> str:
    text = json.dumps(record.model_dump(exclude_none=True), ensure_ascii=False, separators=(",", ":"))
    if len(text.encode()) > MAX_RECORD_BYTES:
        raise HTTPException(status_code=413, detail="凭据记录太大")
    return text


def build_host_credentials_router(sessionmaker: async_sessionmaker, host_token: str, box: SecretBox, *,
                                  access_provider=None) -> APIRouter:
    router = APIRouter(prefix="/internal/host/v1/credentials/records")
    require_host = access_provider or single_host(host_token)

    @router.get("")
    async def list_records(access: Annotated[HostAccess, Depends(require_host)]) -> list[dict[str, str]]:
        """列出宿主凭据记录（不带值）"""
        prefix = access.prefix
        key_column = HostCredentialRecord.key
        visible = key_column.startswith(prefix) if prefix else ~key_column.startswith("@")
        async with access.session(sessionmaker) as session:
            rows = (await session.execute(select(HostCredentialRecord.key, HostCredentialRecord.kind)
                                          .where(visible).order_by(key_column))).all()
        return [{"key": key.removeprefix(prefix), "kind": kind} for key, kind in rows]

    @router.get("/{scope}/{record_id}")
    async def read_record(scope: Segment, record_id: Segment, access: Annotated[HostAccess, Depends(require_host)]) -> dict[str, Any]:
        """读一条宿主凭据记录"""
        key = f"{access.prefix}{scope}/{record_id}"
        async with access.session(sessionmaker) as session:
            found = await session.get(HostCredentialRecord, key)
        if found is None:
            raise HTTPException(status_code=404, detail="没有这条记录")
        try:
            record = json.loads(box.open(found.sealed, context=key))
        except SecretError as error:
            raise HTTPException(status_code=500, detail="这条记录解不开") from error
        return {"record": record, "version": found.version}

    @router.put("/{scope}/{record_id}")
    async def put_record(scope: Segment, record_id: Segment, body: PutBody,
                         access: Annotated[HostAccess, Depends(require_host)]) -> dict[str, int]:
        """写一条宿主凭据记录（按宿主读到的版本比较后写）"""
        key = f"{access.prefix}{scope}/{record_id}"
        sealed = box.seal(_plain(body.record), context=key)
        async with access.session(sessionmaker) as session:
            if body.version is None:
                session.add(HostCredentialRecord(key=key, kind=body.record.kind, sealed=sealed, version=1))
                try:
                    await access.commit(session)
                except IntegrityError as error:  # 宿主以为没有、其实别人刚写了一条
                    raise HTTPException(status_code=409, detail="记录已经变了，重读再写") from error
                return {"version": 1}
            result = await session.execute(update(HostCredentialRecord).where(
                HostCredentialRecord.key == key, HostCredentialRecord.version == body.version,
            ).values(kind=body.record.kind, sealed=sealed, version=body.version + 1))
            if not result.rowcount:
                raise HTTPException(status_code=409, detail="记录已经变了，重读再写")
            await access.commit(session)
        return {"version": body.version + 1}

    @router.delete("/{scope}/{record_id}")
    async def delete_record(scope: Segment, record_id: Segment, access: Annotated[HostAccess, Depends(require_host)]) -> dict[str, bool]:
        """删一条宿主凭据记录"""
        async with access.session(sessionmaker) as session:
            result = await session.execute(delete(HostCredentialRecord).where(
                HostCredentialRecord.key == f"{access.prefix}{scope}/{record_id}"))
            await access.commit(session)
        return {"deleted": bool(result.rowcount)}

    return router
