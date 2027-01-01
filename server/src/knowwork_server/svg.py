"""按内容识别可作为静态图片展示的 SVG。直接打开图片时仍需用响应头限制活动内容。"""

import re

SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"

# SVG 里不许出现的东西：脚本、事件属性、外链脚本、内嵌 HTML、DOCTYPE 与实体（防实体膨胀）
_SVG_FORBIDDEN = re.compile(
    rb"<\s*(?:[\w.-]+:)?(?:script|foreignobject)|<!doctype|<!entity|\son[a-z]+\s*=|javascript:|data:text/html",
    re.IGNORECASE,
)
_SVG_ROOT = re.compile(rb"^\s*(<\?xml[^>]*\?>\s*)?(<!--.*?-->\s*)*<svg[\s>]", re.IGNORECASE | re.DOTALL)


def has_svg_root(data: bytes) -> bool:
    return _SVG_ROOT.match(data[:4096].removeprefix(b"\xef\xbb\xbf")) is not None


def has_active_content(data: bytes) -> bool:
    return _SVG_FORBIDDEN.search(data) is not None
