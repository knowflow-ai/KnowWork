"""个人助理（官方 IM）：员工把自己的助理接进飞书，管理员开关与管控。见 service.py。"""

from .api import build_assistant_admin_router, build_my_assistant_router
from .service import AssistantService

__all__ = ["AssistantService", "build_assistant_admin_router", "build_my_assistant_router"]
