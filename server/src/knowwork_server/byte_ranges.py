"""只读预览的单段读取。内部使用左闭右开区间，负起点表示最后 N 字节。"""

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class ByteRange:
    start: int
    stop: int | None = None

    @classmethod
    def parse(cls, value: str | None) -> "ByteRange | None":
        """只接受单段。无法识别或多段请求按普通 GET 处理。"""
        match = re.fullmatch(r"bytes=(\d{0,18})-(\d{0,18})", (value or "").strip(), re.ASCII | re.IGNORECASE)
        if not match or not any(match.groups()):
            return None
        left, right = match.groups()
        if not left:
            return cls(-int(right)) if int(right) else cls(0, 0)
        return cls(int(left), int(right) + 1 if right else None)

    def bounds(self, size: int) -> tuple[int, int]:
        start = max(0, size + self.start) if self.start < 0 else self.start
        end = min(self.stop, size) if self.stop is not None else size
        return start, max(start, end)

    def slice(self, data: bytes, version: str) -> "FilePart":
        start, end = self.bounds(len(data))
        return FilePart(data[start:end], start, len(data), version)


@dataclass(frozen=True)
class FilePart:
    data: bytes
    start: int
    total: int
    version: str
