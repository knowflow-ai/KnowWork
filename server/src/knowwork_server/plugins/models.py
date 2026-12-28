"""插件的登记。都按工作空间做行级安全。

- plugin_installation：一个空间里装了什么。owner_user_id 为空串是空间级（预置插件的档位、空间上传的插件），
  填了人是这个人自己装的个人插件。预置插件没有行就是它的默认档。上传相关的字段（版本、压缩包摘要、适用于、能力、工具、
  状态）是上传的插件用的；标题、说明文档、组件清单是上传时从包里读出来给插件页看的（同 DSH 官方插件页）；清单里
  写的（声明的工具、后端、页面）也是上传时读的，@ 插件、放插件页面、转发页面的调用用；
- plugin_pin：一个人自己固定到侧栏的插件（pins.py）；
- plugin_switch：一个人装没装市场里的插件（optional 的），和自己装的开着没有（没有行就是没装、没开）；
- plugin_workspace_setting：空间的管控开关（允许成员安装个人插件、禁用清单）。没有行就是默认值；
- plugin_data：插件留下来的数据（插件里的 ctx.pluginData），按空间 + 人 + 插件 + 键存（plugins/data.py）。
"""

from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, Index, Integer, String, Text, UniqueConstraint, func, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ..db.base import Base

ID = String(64)

MODE_OFF, MODE_ON, MODE_OPTIONAL = "off", "on", "optional"
MODES = (MODE_OFF, MODE_ON, MODE_OPTIONAL)
# 从哪来：预置、管理员或成员上传、管理员从 npm 添加。后两种登记和用法一样（UPLOADED），只是给管理员看的来源不同
SOURCE_BUILTIN, SOURCE_UPLOAD, SOURCE_NPM = "builtin", "upload", "npm"
UPLOADED = (SOURCE_UPLOAD, SOURCE_NPM)
TARGET_CLOUD, TARGET_DEVICE = "cloud", "device"  # 适用于：云端对话、本机对话（桌面端）
TARGETS = (TARGET_CLOUD, TARGET_DEVICE)
# 上传的插件：检查中（开了试装时空间插件上传后先试装，plugins/trial_job.py）、可用、没通过（原因在 status_reason）
STATUS_CHECKING, STATUS_READY, STATUS_FAILED = "checking", "ready", "failed"


class PluginInstallation(Base):
    __tablename__ = "plugin_installation"
    __table_args__ = (UniqueConstraint("workspace_id", "owner_user_id", "plugin", name="uq_plugin_installation"),)

    id: Mapped[str] = mapped_column(ID, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(ID, index=True)
    owner_user_id: Mapped[str] = mapped_column(ID, default="")
    plugin: Mapped[str] = mapped_column(String(128))  # 预置插件的键，或上传包的名字
    source: Mapped[str] = mapped_column(String(16), default=SOURCE_BUILTIN)
    # 空间级的档：off 未上架、optional 已上架（成员自己装）、on 已上架并默认安装（替成员装好，自己能卸）
    mode: Mapped[str] = mapped_column(String(16), default=MODE_OFF)
    # 管理员给所有人固定到侧栏（pins.py）；只有默认安装的才能
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    version: Mapped[str] = mapped_column(String(64), default="")
    description: Mapped[str] = mapped_column(String(500), default="")
    title: Mapped[str] = mapped_column(String(80), default="", server_default="")  # 作者写的标题，没写为空
    detail: Mapped[str] = mapped_column(Text, default="", server_default="")  # 说明文档（Markdown）
    # 组件清单：[{id, module, title, description}]，见 archive.Component
    components: Mapped[list[dict]] = mapped_column(JSONB, server_default=text("'[]'::jsonb"))
    category: Mapped[str] = mapped_column(String(20), default="", server_default="")  # 市场里按它筛，管理员填；没填为空
    archive_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    # 空间插件「给谁用」收窄了没有：没收窄是全空间；收窄后看资源授权（plugin:<id> 的 use）。同企业 MCP 的做法
    narrowed: Mapped[bool] = mapped_column(Boolean, default=False)
    archive_digest: Mapped[str | None] = mapped_column(String(64))
    targets: Mapped[list[str]] = mapped_column(JSONB, server_default=text("""'["cloud", "device"]'::jsonb"""))
    capabilities: Mapped[list[str]] = mapped_column(JSONB, server_default=text("'[]'::jsonb"))
    tool_names: Mapped[list[str]] = mapped_column(JSONB, server_default=text("'[]'::jsonb"))
    # 清单里声明的工具名（knowwork.tools）
    declared_tools: Mapped[list[str]] = mapped_column(JSONB, server_default=text("'[]'::jsonb"))
    # 后端与页面（page_manifest.PageManifest.to_json，试装时补上给页面用的方法 methods）；都没有是空对象
    page: Mapped[dict] = mapped_column(JSONB, server_default=text("'{}'::jsonb"))
    # 清单里声明的数据表（data_tables.py 的 TableSpec.to_json，表名 → 声明）；没声明是空对象
    data_tables: Mapped[dict] = mapped_column(JSONB, server_default=text("'{}'::jsonb"))
    status: Mapped[str] = mapped_column(String(16), default="ready")
    # 试装通过的是哪份包（摘要）：进共享宿主的空间插件只认它和当前包一致的；没试装过（没开试装时传的）为空
    trialed_digest: Mapped[str | None] = mapped_column(String(64))
    status_reason: Mapped[str] = mapped_column(String(500), default="")
    # 待生效的新版本（同名再传、原来那一版能用时）：新包的字段（同上面那些）加上它自己的试装状态 status、status_reason。
    # 通过了换上、清空；没通过留在这里写明原因，原来那一版照常生效（uploads.py 的 _save、trial_job.py）
    pending: Mapped[dict | None] = mapped_column(JSONB)
    # 个人插件：本人提交给管理员的时间（管理员转成空间插件、退回，或本人撤回后清掉）；没提交过为空
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 个人插件：管理员退回最近一次提交的时间和原因（本人看得到）；再提交或被转成空间插件时清掉
    rejected_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reject_reason: Mapped[str] = mapped_column(String(500), default="", server_default="")
    updated_by: Mapped[str | None] = mapped_column(ID)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class PluginSwitch(Base):
    __tablename__ = "plugin_switch"

    workspace_id: Mapped[str] = mapped_column(ID, primary_key=True)
    user_id: Mapped[str] = mapped_column(ID, primary_key=True)
    plugin: Mapped[str] = mapped_column(String(128), primary_key=True)
    enabled: Mapped[bool] = mapped_column(Boolean)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class PluginPin(Base):
    __tablename__ = "plugin_pin"

    workspace_id: Mapped[str] = mapped_column(ID, primary_key=True)
    user_id: Mapped[str] = mapped_column(ID, primary_key=True)
    plugin: Mapped[str] = mapped_column(String(128), primary_key=True)
    pinned: Mapped[bool] = mapped_column(Boolean)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class PluginWorkspaceSetting(Base):
    __tablename__ = "plugin_workspace_setting"

    workspace_id: Mapped[str] = mapped_column(ID, primary_key=True)
    allow_personal: Mapped[bool] = mapped_column(Boolean, default=True)
    blocked: Mapped[list[str]] = mapped_column(JSONB, server_default=text("'[]'::jsonb"))
    updated_by: Mapped[str | None] = mapped_column(ID)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class PluginDatum(Base):
    """插件留下来的一条数据。size 是值序列化后的字节数（算每人每个插件的总量）。"""

    __tablename__ = "plugin_data"

    workspace_id: Mapped[str] = mapped_column(ID, primary_key=True)
    user_id: Mapped[str] = mapped_column(ID, primary_key=True)
    plugin: Mapped[str] = mapped_column(String(128), primary_key=True)
    key: Mapped[str] = mapped_column(String(200), primary_key=True)
    value: Mapped[object] = mapped_column(JSONB)
    size: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class PluginRecord(Base):
    """插件数据表里的一条记录（方案 tech-design-shared-host-plugins 3.5.2）。按人的表 installation_id 为空、按「空间 + 插件包名
    + 人」存（跟着人走）；共享的表记安装编号，数据归那一份安装（同名升级是同一份，个人插件阶段写的转成空间插件时不带）。
    data 是声明过的字段（JSONB）；size 是它序列化后的字节数；revision 每次改加一（插件可以带上做「没被别人改过才改」）。"""

    __tablename__ = "plugin_record"
    __table_args__ = (
        Index("ix_plugin_record_table", "workspace_id", "plugin", "table_name", "created_at"),
        Index("ix_plugin_record_data", "data", postgresql_using="gin", postgresql_ops={"data": "jsonb_path_ops"}),
    )

    id: Mapped[str] = mapped_column(ID, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(ID)
    plugin: Mapped[str] = mapped_column(String(128))
    installation_id: Mapped[str | None] = mapped_column(ID)
    table_name: Mapped[str] = mapped_column(String(40))
    owner_user_id: Mapped[str] = mapped_column(ID)
    data: Mapped[dict] = mapped_column(JSONB)
    size: Mapped[int] = mapped_column(Integer)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())
    updated_by: Mapped[str] = mapped_column(ID)


class PluginRecordChange(Base):
    """一条记录的一次改动（审批留痕、history）：谁、什么时候、新建 / 改 / 删、改了哪些字段（{字段: [前, 后]}）。"""

    __tablename__ = "plugin_record_change"
    __table_args__ = (Index("ix_plugin_record_change_record", "workspace_id", "record_id", "at"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    workspace_id: Mapped[str] = mapped_column(ID)
    record_id: Mapped[str] = mapped_column(ID)
    plugin: Mapped[str] = mapped_column(String(128))
    table_name: Mapped[str] = mapped_column(String(40))
    actor_user_id: Mapped[str] = mapped_column(ID)
    op: Mapped[str] = mapped_column(String(8))
    changes: Mapped[dict] = mapped_column(JSONB)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
