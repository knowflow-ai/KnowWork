"""站内通知：发给一个人、关于一个对象的一句话，点了跳到那一页。见 service.py。"""

from .api import build_notifications_router
from .service import NotificationService, notify, purge

__all__ = ["NotificationService", "build_notifications_router", "notify", "purge"]
