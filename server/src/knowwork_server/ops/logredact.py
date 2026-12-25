"""请求日志里遮住地址中的令牌与密钥。

httpx 在 INFO 级别把每个请求的完整地址写进日志。有的接口只能把凭据放在查询参数里：企业微信取令牌要
`gettoken?corpsecret=...`、之后每个接口带 `access_token=...`；通用 OAuth2 也可以配成令牌放查询参数。
不遮住的话，密钥和令牌会原样留在服务日志里。业务服务与 worker 配日志时装上（install）。

自己的访问日志（uvicorn）也写完整地址：有的接口凭证就在路径里（限时的上传地址），由接口所在的模块用 hide_after 登记路径前缀，
前缀后面那一段写成 ***。
"""

import logging
import re

SECRET_PARAMS = re.compile(
    r"(?i)([?&](?:access_token|corpsecret|client_secret|appsecret|app_secret|secret|token|code)=)[^&\s\"']+")
LOGGERS = ("httpx",)
ACCESS_LOGGER = "uvicorn.access"


def redact(text: str) -> str:
    return SECRET_PARAMS.sub(r"\1***", text)


class QuerySecretFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        cleaned = redact(message)
        if cleaned != message:
            record.msg, record.args = cleaned, None
        return True


class PathSecretFilter(logging.Filter):
    """访问日志里，登记过的路径前缀后面那一段是凭证。只改参数、不拼成整句：访问日志的格式要用原来那几个参数。"""

    def __init__(self, prefix: str) -> None:
        super().__init__()
        self.prefix = prefix
        self._secret = re.compile(rf"({re.escape(prefix)}/)[^/?\s]+")

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(self._secret.sub(r"\1***", arg) if isinstance(arg, str) else arg for arg in record.args)
        return True


def hide_after(prefix: str) -> None:
    """prefix：凭证前面的路径，不带结尾的斜杠。登记几次都只有一个。"""
    logger = logging.getLogger(ACCESS_LOGGER)
    if not any(isinstance(f, PathSecretFilter) and f.prefix == prefix for f in logger.filters):
        logger.addFilter(PathSecretFilter(prefix))


def install() -> None:
    for name in LOGGERS:
        logger = logging.getLogger(name)
        if not any(isinstance(f, QuerySecretFilter) for f in logger.filters):
            logger.addFilter(QuerySecretFilter())
