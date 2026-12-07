"""宿主官方存储（共享宿主的定时任务表、属主账本）存在业务服务：宿主换机器、重启都不丢。见 api.py。"""

from .api import build_host_storage_router

__all__ = ["build_host_storage_router"]
