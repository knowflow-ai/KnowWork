"""从 npm 取一个 DSH 社区插件，连同它的依赖打成一个完整的包。

npm 上的插件一般不带依赖，官方是装的时候在每台电脑上各自联网取。我们要管理员审过的和装上的是同一份，所以审核前就把依赖
收齐：在一次性的会话沙箱里（能上外网、连不到内网服务、没有任何密钥）用 npm 取原包和生产依赖，重新打包，之后和手工上传的
包走同一套检查、试装、下发。

- 全程不跑安装脚本（--ignore-scripts），包里的代码在这一步一行都不执行；
- 官方包（@deepseek-ai/）由宿主提供，不打进来：写在普通依赖里的挪到 peerDependencies，代码用了没声明的补上。各带一份的话
  和宿主不是同一个模块实例，服务对不上；
- 只收纯脚本的依赖：带原生组件的要按平台各备一份，暂不支持，当场说清是哪个。
"""

import asyncio
import json
import logging
import re
import uuid
from dataclasses import dataclass
from typing import Protocol

from ..sandbox.contract import ExecResult, SandboxError, SandboxTooLarge
from ..workpath import WorkPath
from .archive import (
    MAX_ARCHIVE_BYTES,
    NAME_PATTERN,
    VERSION_PATTERN,
    ArchiveInvalid,
    survey,
)

MAX_ORIGINAL_BYTES = 50 * 1024 * 1024
PACK_TIMEOUT_SECONDS = 120.0
INSTALL_TIMEOUT_SECONDS = 300.0
MAX_OUTPUT_BYTES = 64 * 1024
OFFICIAL = "@deepseek-ai/"
# 纯函数库，和宿主各有一份也不影响；别的官方包跟着依赖进来就不是同一个实例了
_HARMLESS_OFFICIAL = frozenset({"@deepseek-ai/schemastery"})
_ORIGINAL, _MANIFEST, _INSTALL, _RESULT = "original.tgz", "manifest.json", "deps/package.json", "plugin.tgz"
_NPM = "--ignore-scripts --no-audit --no-fund --no-update-notifier --fetch-timeout=60000 --fetch-retries=2"
_PACK = f"""set -e
mkdir -p packed
npm pack "$1" {_NPM} --registry "$2" --pack-destination packed --loglevel=error
mv packed/*.tgz {_ORIGINAL}"""
# 顶层目录固定叫 package；时间、属主、顺序都固定，同样的内容打出同样的摘要
_BUNDLE = f"""set -e
rm -rf package && mkdir package
tar -xzf {_ORIGINAL} -C package --strip-components=1 --no-same-owner
cp {_MANIFEST} package/package.json
if [ -f {_INSTALL} ]; then
  (cd deps && npm install --omit=dev --legacy-peer-deps --no-bin-links {_NPM} --registry "$1" --loglevel=error)
  mkdir -p package/node_modules
  rm -f deps/node_modules/.package-lock.json
  cp -R deps/node_modules/. package/node_modules/
fi
chmod -R u+rwX,go+rX package
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - package | gzip -n > {_RESULT}"""
_NATIVE = re.compile(r"(?:^|/)node_modules/((?:@[^/]+/)?[^/]+)/(?:.*\.node|binding\.gyp)$")
_NESTED_OFFICIAL = re.compile(r"(?:^|/)node_modules/(@deepseek-ai/[^/]+)/")
log = logging.getLogger(__name__)
_NETWORK = re.compile(r"ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRE|ERR_SOCKET|EHOSTUNREACH|ENETUNREACH|\bE50\d\b|\bE429\b")


class Refused(Exception):
    """这个插件不能这样装；message 直接给管理员看，重试也一样。"""


class Unavailable(Exception):
    """环境的问题（沙箱起不来、连不上软件源），可以重试。"""


class Sandbox(Protocol):
    async def exec(self, workspace_id: str, session_id: str, command: list[str], *, timeout_seconds: float,
                   max_output_bytes: int) -> ExecResult: ...

    async def write_file(self, workspace_id: str, session_id: str, path: WorkPath, data: bytes) -> int: ...

    async def read_delivered(self, workspace_id: str, session_id: str, path: WorkPath, *, max_bytes: int) -> bytes: ...

    async def destroy(self, workspace_id: str, session_id: str) -> None: ...


@dataclass(frozen=True)
class Plan:
    manifest: dict  # 改过的 package.json
    install: dict[str, str]  # 要取的第三方依赖：包名 → 版本范围


def require_exact(name: str, version: str) -> None:
    """只收确切的包名和版本：latest、范围每次取到的可能不一样，审的就不是装的了。"""
    if not NAME_PATTERN.fullmatch(name):
        raise Refused("插件包名不对：填 npm 上的包名，例如 dsh-context 或 @scope/name")
    if not VERSION_PATTERN.fullmatch(version):
        raise Refused("版本要填确切的版本号，例如 1.2.3，不能填 latest 或范围")


def plan(original: bytes) -> Plan:
    """按原包决定清单怎么改、要取哪些依赖。"""
    found = survey(original)
    try:
        manifest = json.loads(found.manifest or b"")
    except ValueError as error:
        raise Refused("这个包的 package.json 读不出来") from error
    if not isinstance(manifest, dict):
        raise Refused("这个包的 package.json 读不出来")

    def section(key: str) -> dict[str, str]:
        value = manifest.get(key)
        return {k: v for k, v in value.items() if isinstance(v, str)} if isinstance(value, dict) else {}

    names = found.names
    # 同名时 optionalDependencies 说了算（npm 的规矩）
    wanted = {**section("dependencies"), **section("optionalDependencies")}
    official = {k: v for k, v in wanted.items() if k.startswith(OFFICIAL)}
    third = {k: v for k, v in wanted.items() if not k.startswith(OFFICIAL)}
    peers = {**official, **section("peerDependencies")}
    bundled = {k for k in {*found.imports, *official} if f"node_modules/{k}/package.json" in names}
    undeclared = sorted(found.imports - set(peers) - bundled)
    kept = {k: v for k, v in manifest.items() if k not in ("dependencies", "optionalDependencies", "devDependencies")}
    # 依赖都在包里：声明 bundledDependencies，桌面端官方管理器用 pnpm 装这份包时才不会再去网上取（离线也能装）
    fixed = {**{k: v for k, v in kept.items() if k != "bundleDependencies"}, "dependencies": third,
             "peerDependencies": {**peers, **dict.fromkeys(undeclared, "*")}, "bundledDependencies": sorted(third)}
    return Plan(manifest=fixed,
                install={k: v for k, v in third.items() if f"node_modules/{k}/package.json" not in names})


def check_result(data: bytes) -> None:
    found = survey(data)
    names = found.names
    # 只装得上某些系统的（带着可执行文件的那类）也算：沙箱是 Linux，取来的那份在员工的电脑上跑不起来
    native = sorted(found.platform_only | {hit.group(1) for name in names if (hit := _NATIVE.search(name))}
                    | ({"插件自己"} if any(n.endswith(".node") and "node_modules/" not in n for n in names) else set()))
    if native:
        raise Refused("带了原生组件，要按操作系统分别准备，暂不支持：" + "、".join(native[:5]))
    copies = sorted({m for name in names for m in _NESTED_OFFICIAL.findall(name)} - _HARMLESS_OFFICIAL)
    if copies:
        raise Refused("它的依赖里另带了一份 DSH 自己的包，和宿主的不是同一份，装上会出错：" + "、".join(copies[:5]))


class NpmFetcher:
    def __init__(self, sandbox: Sandbox, registry: str) -> None:
        self._sandbox = sandbox
        self._registry = registry

    async def fetch(self, workspace_id: str, name: str, version: str) -> bytes:
        """取回打好依赖的包。沙箱每次新建一个，用完就删。"""
        require_exact(name, version)
        session = f"plugin-npm-{uuid.uuid4().hex}"
        try:
            await self._run(workspace_id, session, _PACK, f"{name}@{version}", self._registry, timeout=PACK_TIMEOUT_SECONDS,
                            missing=f"npm 上没有 {name} {version}，核对包名和版本")
            original = await self._read(workspace_id, session, _ORIGINAL, MAX_ORIGINAL_BYTES, "插件的包")
            planned = await asyncio.to_thread(plan, original)
            await self._write(workspace_id, session, _MANIFEST, planned.manifest)
            if planned.install:
                await self._write(workspace_id, session, _INSTALL,
                                  {"name": "bundle", "private": True, "dependencies": planned.install})
            await self._run(workspace_id, session, _BUNDLE, self._registry, timeout=INSTALL_TIMEOUT_SECONDS,
                            missing="它的依赖里有 npm 上找不到的包或版本")
            data = await self._read(workspace_id, session, _RESULT, MAX_ARCHIVE_BYTES, "插件连同依赖")
            await asyncio.to_thread(check_result, data)
            return data
        except ArchiveInvalid as error:
            raise Refused(str(error)) from error
        except SandboxError as error:
            raise Unavailable(str(error)) from error
        finally:
            try:
                await self._sandbox.destroy(workspace_id, session)
            except SandboxError:  # 包已经取到手或失败原因已定，没删掉的沙箱由空闲回收收走
                log.warning("取插件用的沙箱没删掉：%s", session, exc_info=True)

    async def _read(self, workspace_id: str, session: str, path: str, limit: int, what: str) -> bytes:
        try:
            return await self._sandbox.read_delivered(workspace_id, session, WorkPath(path), max_bytes=limit)
        except SandboxTooLarge as error:
            raise Refused(f"{what}太大，超过 {limit // (1024 * 1024)}MB 上限") from error

    async def _write(self, workspace_id: str, session: str, path: str, value: dict) -> None:
        await self._sandbox.write_file(workspace_id, session, WorkPath(path),
                                       json.dumps(value, ensure_ascii=False, indent=2).encode())

    async def _run(self, workspace_id: str, session: str, script: str, *args: str, timeout: float, missing: str) -> None:
        result = await self._sandbox.exec(workspace_id, session, ["sh", "-c", script, "sh", *args],
                                          timeout_seconds=timeout, max_output_bytes=MAX_OUTPUT_BYTES)
        if result.exit_code == 0 and not result.timed_out:
            return
        output = f"{result.stdout}\n{result.stderr}"
        if result.timed_out or _NETWORK.search(output):
            raise Unavailable("从 npm 下载超时或连不上")
        if re.search(r"E404|ETARGET|ENOVERSIONS", output):
            raise Refused(missing)
        lines = [line.strip() for line in output.splitlines() if line.strip()]
        raise Refused("没能准备好这个插件" + (f"：{' '.join(lines[-3:])[:300]}" if lines else ""))
