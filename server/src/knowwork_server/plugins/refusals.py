"""插件数据（键值与数据表）拒绝一次读写：status 是回给宿主的 HTTP 状态，message 给插件（插件再交给用户或智能体）。"""


class DataRefused(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
