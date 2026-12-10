"""宿主官方凭据服务的记录（个人助理机器人的密钥等）存在业务服务：宿主的凭据文件在内存盘上，重启就没了。见 api.py。"""

from .api import PURPOSE, build_host_credentials_router

__all__ = ["PURPOSE", "build_host_credentials_router"]
