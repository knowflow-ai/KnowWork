"""上传 .zip 的插件：收下时换成 .tgz，带不带外层目录都认；不安全的、解开太大的照样拒绝。"""

import io
import stat
import tarfile
import zipfile

import pytest

from knowwork_server.plugins import zip_upload
from knowwork_server.plugins.archive import ArchiveInvalid, inspect_archive
from knowwork_server.plugins.zip_upload import as_tgz

from .test_plugin_uploads import tgz


def contents() -> dict[str, bytes]:
    with tarfile.open(fileobj=io.BytesIO(tgz()), mode="r:gz") as archive:
        return {m.name.partition("/")[2]: archive.extractfile(m).read() for m in archive if m.isfile()}


def zipped(files: dict[str, bytes], *, mode: int = 0o644, kind: int = stat.S_IFREG) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, data in files.items():
            info = zipfile.ZipInfo(path)
            info.external_attr = (kind | mode) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data)
    return buffer.getvalue()


def names(data: bytes) -> dict[str, int]:
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        return {member.name: member.mode for member in archive}


@pytest.mark.parametrize("root", ["", "my-plugin/", "package/"])
def test_zip_with_or_without_a_folder_passes_the_same_check(root):
    found = inspect_archive(as_tgz(zipped({f"{root}{path}": data for path, data in contents().items()})))
    assert (found.name, found.version) == ("kw-demo-notes", "1.0.0")


def test_system_junk_is_dropped_modes_kept_and_output_is_stable():
    files = {f"p/{path}": data for path, data in contents().items()}
    data = zipped({**files, "p/bin/run.sh": b"#!/bin/sh\n", "__MACOSX/p/._index.mjs": b"x", "p/.DS_Store": b"x"}, mode=0o755)
    made = as_tgz(data)
    assert set(names(made)) == {"package/bin/run.sh", *(f"package/{path}" for path in contents())}
    assert names(made)["package/bin/run.sh"] == 0o755
    assert as_tgz(data) == made, "同一个 zip 换两次要一样：包按内容摘要寻址"


def test_tgz_is_left_alone():
    data = tgz()
    assert as_tgz(data) is data


@pytest.mark.parametrize(("data", "code"), [
    (zipped({"../evil": b"x"}), "unsafe_path"),
    (zipped({"p/package.json": b"/etc/passwd"}, kind=stat.S_IFLNK), "link_not_allowed"),
    (zipped({"a/package.json": b"{}", "b/x": b"x"}), "unexpected_layout"),
    (b"PK\x03\x04broken", "invalid_archive"),
])
def test_bad_zip_is_refused(data, code):
    with pytest.raises(ArchiveInvalid) as caught:
        as_tgz(data)
    assert caught.value.code == code


def test_limits_apply_before_unpacking(monkeypatch):
    data = zipped(contents())
    monkeypatch.setattr(zip_upload, "MAX_UNPACKED_BYTES", 10)
    with pytest.raises(ArchiveInvalid) as caught:
        as_tgz(data)
    assert caught.value.code == "unpacked_too_large"
    monkeypatch.setattr(zip_upload, "MAX_ENTRIES", 1)
    with pytest.raises(ArchiveInvalid) as caught:
        as_tgz(data)
    assert caught.value.code == "too_many_files"
