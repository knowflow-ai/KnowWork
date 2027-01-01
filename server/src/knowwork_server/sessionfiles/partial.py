"""已完成鉴权的单段预览响应。用强 ETag 阻止翻页时把不同版本拼到一起。"""

from fastapi import Response

from ..byte_ranges import FilePart


def partial_response(part: FilePart, if_match: str | None, *, media_type: str, headers: dict[str, str]) -> Response:
    etag = f'"{part.version}"'
    headers = {**headers, "accept-ranges": "bytes", "etag": etag, "cache-control": "private, no-store"}
    if if_match and if_match != "*" and etag not in (item.strip() for item in if_match.split(",")):
        return Response(status_code=412, headers=headers)
    if not part.data:
        headers["content-range"] = f"bytes */{part.total}"
        return Response(status_code=416, headers=headers)
    headers["content-range"] = f"bytes {part.start}-{part.start + len(part.data) - 1}/{part.total}"
    return Response(content=part.data, status_code=206, media_type=media_type, headers=headers)
