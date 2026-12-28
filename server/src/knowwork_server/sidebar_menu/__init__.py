"""使用端左栏菜单的空间设置：哪些直接显示、哪些收进「更多」、哪些不显示，什么顺序。见 service.py。"""

from .api import build_router
from .service import SidebarMenuService

__all__ = ["SidebarMenuService", "build_router"]
