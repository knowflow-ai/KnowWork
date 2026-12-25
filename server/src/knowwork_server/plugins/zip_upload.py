"""上传的插件是 .zip 时，先换成 .tgz 再往下走。

插件包的正式格式是 npm pack 打的 .tgz，检查、存储、试装、宿主和桌面端解包都只认它；很多人手上是直接压缩文件夹得到的 .zip。
在入口换一次，后面就仍然只有一种格式。只换容器，不看内容：包合不合规矩照旧由 archive.py 判。

压缩文件夹（外面多一层目录）和直接全选文件压缩（没有外层目录）都认，统一成 npm pack 的样子：内容放在 package/ 下。
同样的 .zip 每次换出来逐字节相同（时间写 0）：包按内容摘要寻址，重复上传不会当成新的一份。
"""

import gzip
import io
import lzma
import stat
import tarfile
import zipfile
import zlib

from .archive import MAX_ENTRIES, MAX_UNPACKED_BYTES, ArchiveInvalid, safe_path

_ZIP_MAGIC = b"PK\x03\x04"
_ROOT = "package"
_JUNK = (".DS_Store", "Thumbs.db", "desktop.ini")  # 系统压缩文件夹时自己带进去的


def as_tgz(data: bytes) -> bytes:
    """.zip 换成 .tgz；不是 .zip 的原样交回。同步、吃 CPU：调用方放到线程里跑。"""
    if not data.startswith(_ZIP_MAGIC):
        return data
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            return _convert(archive, _entries(archive))
    except (zipfile.BadZipFile, zlib.error, lzma.LZMAError, EOFError, OSError, NotImplementedError) as error:
        raise ArchiveInvalid("invalid_archive", "上传的文件不是合法的 .zip 压缩包") from error


def _entries(archive: zipfile.ZipFile) -> list[tuple[str, zipfile.ZipInfo]]:
    """要的普通文件（路径、条目）。数量和大小按条目里声明的先算，超了就不解；读的时候 zipfile 不会读出比声明更多的内容。"""
    found: dict[str, zipfile.ZipInfo] = {}
    unpacked = 0
    listed = archive.infolist()
    if len(listed) > MAX_ENTRIES:
        raise ArchiveInvalid("too_many_files", f"压缩包里的条目超过 {MAX_ENTRIES} 个")
    for info in listed:
        path = safe_path(info.filename)
        if info.is_dir() or path.startswith("__MACOSX/") or path.rpartition("/")[2] in _JUNK:
            continue
        kind = stat.S_IFMT(info.external_attr >> 16)  # Windows 上压的没有这一段，是 0
        if kind not in (0, stat.S_IFREG):
            raise ArchiveInvalid("link_not_allowed", "压缩包里不能有符号链接或设备文件；依赖请打成普通文件")
        if info.flag_bits & 0x1:
            raise ArchiveInvalid("encrypted_archive", "压缩包加了密码，请去掉密码再上传")
        if path in found:
            raise ArchiveInvalid("duplicate_path", f"压缩包里有重复的文件：{path}")
        unpacked += info.file_size
        if unpacked > MAX_UNPACKED_BYTES:
            raise ArchiveInvalid("unpacked_too_large", f"解开后超过 {MAX_UNPACKED_BYTES // (1024 * 1024)}MB 上限")
        found[path] = info
    return _under_package(found)


def _under_package(found: dict[str, zipfile.ZipInfo]) -> list[tuple[str, zipfile.ZipInfo]]:
    if "package.json" in found:
        return [(f"{_ROOT}/{path}", info) for path, info in found.items()]
    if len({path.partition("/")[0] for path in found}) > 1:
        raise ArchiveInvalid("unexpected_layout", "压缩包里没有找到 package.json：请直接压缩插件文件夹，或者全选里面的文件压缩")
    return [(f"{_ROOT}/{path.partition('/')[2]}", info) for path, info in found.items() if "/" in path]


def _convert(archive: zipfile.ZipFile, entries: list[tuple[str, zipfile.ZipInfo]]) -> bytes:
    buffer = io.BytesIO()
    with (gzip.GzipFile(filename="", fileobj=buffer, mode="wb", mtime=0) as packed,
          tarfile.open(fileobj=packed, mode="w", format=tarfile.PAX_FORMAT) as target):
        for path, source in entries:
            info = tarfile.TarInfo(path)
            info.size = source.file_size
            info.mode = 0o755 if (source.external_attr >> 16) & 0o111 else 0o644
            with archive.open(source) as content:
                target.addfile(info, content)
    return buffer.getvalue()
