"""会话事件存储和设备送帧共用的冲突类型。"""


class LostWriter(Exception):
    """订阅者已失去写入权，不能用新代次重试内存帧。"""


class TailChanged(Exception):
    """投影期间有其他设备上传提交了，须按已提交位置重算。"""


class InvalidSequence(ValueError):
    """来源记录有缺口或同一游标内容发生变化。"""
