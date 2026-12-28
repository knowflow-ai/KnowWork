"""预置插件清单：我们审过、随版本发布的 DSH 官方插件。键与宿主那份目录（runtime-host 的 plugin-catalog.mjs）是同一批：
这里决定「有哪些、叫什么、给谁看」，宿主那边决定「怎么装」。两边要一起改，宿主收到不认识的键会拒绝开会话。

预置插件跑在共享宿主里、用官方 Agent 预设按会话挂，只能是只影响单段会话的官方能力；上架前要过的检查见插件方案。
"""

from dataclasses import dataclass

from ..kernel.contract import SessionPolicy
from .models import MODE_ON, TARGET_CLOUD, TARGET_DEVICE


@dataclass(frozen=True)
class CatalogCommand:
    """插件带的一个 / 命令（宿主那边由插件登记，同一份写在这里）：还没建对话的新对话页靠它列出命令。名字、说明、编号
    照官方插件登记的原样写；建了对话以后以宿主列的为准。编号还用来在本机会话里收掉没开的插件的命令（plugin_denials），
    目录里的命令都要写。"""

    name: str
    description: str
    hint: str | None = None
    definition_id: str | None = None


@dataclass(frozen=True)
class CatalogComponent:
    """插件详情里组件清单的一行：这个预置插件用到的一个官方包。标题、说明照抄官方包 locale/zh.json 的 meta
    （tests/test_plugins.py 对着宿主装的那一版核对，升级 DSH 时跟着改）。"""

    module: str
    title: str
    description: str


@dataclass(frozen=True)
class CatalogPlugin:
    # 小写字母、数字、连字符；存库、进合同。和上传插件的包名共用登记表与个人开关（同一个唯一约束），所以上传时不许用
    # 这些键当包名（uploads.install）。以后新加预置插件，先查空间里有没有已经上传的同名插件
    key: str
    name: str  # 界面上的名字
    description: str  # 一句话：开了以后对话里多出什么
    commands: tuple[CatalogCommand, ...] = ()
    detail: str = ""  # 插件详情里的说明文档（Markdown，我们写的使用说明）
    components: tuple[CatalogComponent, ...] = ()
    # 这个插件给模型的工具名（官方插件登记的原名）。桌面端的预设按各空间生效键的并集装，本机会话所在空间没开的插件
    # 按它禁掉这些工具（连同上面的命令，plugin_denials；方案 tech-design-preset-plugins 4.3、4.5）
    tools: tuple[str, ...] = ()
    category: str = ""  # 市场里按它筛
    # 空间管理员没设过时的档：预置的都是默认安装、全体成员可用，成员能自己卸，管理员可以下架或改给谁用。
    # 改它等于替所有没设过的空间改开关
    default_mode: str = MODE_ON
    # 适用于哪一端：云端对话、本机对话。不适用的那一端当它没开（合同不带、不能 @）
    targets: tuple[str, ...] = (TARGET_CLOUD, TARGET_DEVICE)
    # 官方给它做了自己的设置页，只对用的人自己、这台电脑生效（桌面端插件卡片上的「设置」；是哪一页写在宿主的 plugin-catalog.mjs）
    own_settings: bool = False

    @property
    def mentionable(self) -> bool:
        """能不能在输入框里 @：有给模型的工具、又没有自己的 / 命令（有命令的已经能主动启动）。"""
        return bool(self.tools) and not self.commands


_GOAL_DETAIL = """\
适合要做很久、一问一答做不完的事，比如把一套制度逐条核对一遍、把一批文件逐个整理。设好目标以后，智能体每做完一轮就自己接着做下一轮。

**怎么用**

- 在输入框打 `/goal`（也可以打 `/目标`），后面写目标和怎样算完成，回车就设好了。这一步不发给模型。
- 也可以直接跟智能体说「把这件事设成目标」，它会自己设。
- 设好以后，输入框上方显示目标和做到第几轮，能编辑、暂停、恢复、清除，做完就收起；也可以打 `/goal` 看、改。

**什么时候停**

- 智能体认为目标完成了；
- 连续三轮卡在同一个问题上，它会把目标标成受阻，写明卡在哪；
- 做满 20 轮；
- 你暂停或清除了目标。

每一轮开始前，系统会核对这段对话你还能不能接着用、用量额度够不够，不够就停下并写明原因。对话重新打开或服务重启以后，自动接着做会先停下，点「恢复」接着做。
"""


_WEB_SEARCH_DETAIL = """\
让对话能查公网：搜最新的信息，也能打开一个网页读正文。回答里会带上网址，可以点开核对。

**怎么用**

- 直接问就行，智能体觉得需要时会自己搜；也可以说「上网查一下」。
- 给它一个网址，说「读一下这个网页」。

**管理员要先配什么**

- 搜索要选一家搜索服务商，填本空间自己的 API Key，费用记在这个 Key 的账上；没配时对话里只有网页读取，没有搜索。
- 网页读取默认自己抓：云端对话在它的沙箱里抓，桌面端的本机对话在员工自己的电脑上抓，不另外收费。也可以改成交给服务商读取，按次收费。

**读不了的网页**

- 要登录才能看的、要运行脚本才显示内容的、PDF 文件；网站拒绝访问的也读不到。

搜索词会发给搜索服务商；带不带用户的原话由管理员定。
"""


_COMPUTER_USE_DETAIL = """\
让本机对话里的智能体操作这台电脑上的应用：看窗口内容、截图、点击、输入文字。只在桌面端的本机对话里有，云端对话用不了。

**怎么用**

- 直接说要做什么，例如「打开文本编辑，新建一篇，把这段话写进去」。
- 每个应用第一次使用前都会问你，可以只允许这段对话，也可以始终允许或始终拒绝。
- 操作尽量在后台进行，不抢你的鼠标和键盘；要直接用系统鼠标键盘时会另外问你。
- 在对话里点「停止」，操作马上停下。

**第一次用要做的**

- Mac 上要给辅助程序 DSH Computer Use 两项系统权限：在桌面端打开「插件 → 已安装 → 电脑操作 → 设置」，照提示打开「辅助功能」和「屏幕录制」。
- 授权过哪些应用，也在「设置」里看和改；不想用可以在那里自己关掉。
- 看截图要用能看图的模型；不能看图的模型只能读窗口里的文字。

**注意**

- 智能体看到的窗口内容会发给对话用的模型。不要让它操作有敏感信息的应用。
- 有的应用不允许自动操作，可能影响账号，用之前先确认它的规则。
"""


_HISTORY_DETAIL = """\
让智能体能查你以前的对话，接着上次的说。

**怎么用**

- 直接问就行，例如「上次那份合同我们最后怎么定的」「上周我让你查过哪几家供应商」，智能体会自己去找。
- 也可以说「搜一下我以前的对话」，或在输入框里 @ 历史对话。

**能查到什么**

- 只有你自己的对话：标题、你问过的话、回答的文字，云端和桌面端本机的都在，归档的也能查到。
- 查不到同事的对话，也查不到附件和工作文件里的内容。
- 你删掉的对话查不到。

机器人和嵌在别的网站里的对话没有这个能力。找到的内容会发给对话用的模型。
"""


CATALOG: tuple[CatalogPlugin, ...] = (
    CatalogPlugin(
        key="goal", name="长任务目标", category="效率",
        description="要做很久的事记成目标、写明怎样算完成，智能体空下来就自己接着做下一轮，直到完成、卡住或做满 20 轮；"
                    "输入框打 /goal 设目标，进度显示在输入框上方",
        # 官方 dsh-command-goal 登记的（宿主的 plugin-catalog.mjs 把它放在同一个预设里）
        commands=(CatalogCommand(name="goal", description="Set or view the goal for a long-running task",
                                 hint="[<objective>|clear|edit <objective>|pause|resume]",
                                 definition_id="@deepseek-ai/dsh-command-goal"),),
        detail=_GOAL_DETAIL,
        tools=("get_goal", "create_goal", "update_goal"),
        # 前两个在这个插件的预设里（开了的会话才有），后两个挂在宿主全局（只管有目标的会话），见 plugin-catalog.mjs
        components=(
            CatalogComponent("@deepseek-ai/dsh-tool-goal", "目标管理工具", "让 AI 设置、查看和更新当前会话目标。"),
            CatalogComponent("@deepseek-ai/dsh-command-goal", "目标管理命令", "通过用户命令设置和管理当前会话目标。"),
            CatalogComponent("@deepseek-ai/dsh-goal", "会话目标服务", "记录会话目标，并管理目标的状态和生命周期。"),
            CatalogComponent("@deepseek-ai/dsh-goal-round-driver", "目标自动续行",
                             "在条件和额度允许时，让 AI 继续推进当前会话的目标。"),
        )),
    CatalogPlugin(
        key="web-search", name="联网搜索", category="效率",
        description="对话里能搜公网上的最新信息、读网页正文，回答带上网址；搜索要先由空间管理员选好服务商、填它的 API Key",
        detail=_WEB_SEARCH_DETAIL,
        tools=("web_search", "web_fetch"),
        # 第一个在这个插件的预设里，后两个：网页服务挂在宿主全局，读取的代码由我们的提供方（web-access.mjs）直接用
        components=(
            CatalogComponent("@deepseek-ai/dsh-tool-web", "网页搜索与读取工具", "让 AI 搜索网页并读取页面内容。"),
            CatalogComponent("@deepseek-ai/dsh-web", "网页访问服务", "统一管理网页搜索和内容获取的服务提供方。"),
            CatalogComponent("@deepseek-ai/dsh-web-fetch-http", "公开网页获取", "读取无需登录的 HTTP 或 HTTPS 网页内容。"),
        )),
    CatalogPlugin(
        key="computer-use", name="电脑操作", category="效率",
        description="桌面端的本机对话里，智能体能操作这台电脑上的应用：看窗口、截图、点击、输入；每个应用第一次用之前都会先问",
        detail=_COMPUTER_USE_DETAIL,
        # 程序形态（标准预设用的）和直接调用的形态，都由官方 dsh-cua 登记
        tools=("cua_run_code", "cua"),
        targets=(TARGET_DEVICE,),
        own_settings=True,  # 系统权限的引导、每个应用的授权、自己先关掉
        components=(
            CatalogComponent("@deepseek-ai/dsh-cua", "自动电脑操作服务", "管理自动电脑操作的应用对象、授权和带日志的工具执行。"),
        )),
    # 工具是业务服务自己的（conversations/history_tools.py，历史在业务服务、按人分），宿主那边没有要装的官方组件
    CatalogPlugin(
        key="conversation-history", name="历史对话", category="效率",
        description="智能体能查你自己以前的对话：说「上次」「之前定的」，它会去找出来接着说；只查得到本人的",
        detail=_HISTORY_DETAIL,
        tools=("conversation_search", "conversation_read"),
    ),
)


@dataclass(frozen=True)
class SystemPlugin:
    """系统级的预置插件：管整套部署的事，不进对话、不分空间，成员看不到，只有系统管理员能启用、停用和配置。
    加一个要做三件事：这里写一条；它的服务实现 SystemSwitch（service.py），在 app.py 装配时登记；前端
    features/admin/plugins/settings.ts 登记配置表单。"""

    key: str
    name: str
    description: str
    detail: str = ""
    category: str = ""


_BRANDING_DETAIL = """\
把整套平台换成你们自己的品牌，保存后所有人刷新页面就能看到。

**会跟着换的**

- 名称、Logo、主题色：登录页、侧栏、管理后台、浏览器标签页，网页端和桌面端里都一样。
- 智能体介绍：有人在对话里问「你是谁」时按它回答。专家用专家自己的介绍。
- 外部系统里看到的名字：成员连接别的服务时，对方授权页上显示的应用名（已经连过的服务不变）。

**给下一套部署用**

- 点「导出品牌包」得到一个 zip，在另一套部署的这里导入，内容整份换过去。
- 也可以在安装前把它放进部署目录的 `brand/`，首次启动自动套用。

**不会变的**

- 装在员工电脑上的桌面端，桌面图标和应用名要换新的安装包才会变；打开以后界面里的品牌会跟着变。

停用以后恢复默认品牌，填过的内容留着，再启用就回来。
"""

SYSTEM_CATALOG: tuple[SystemPlugin, ...] = (
    SystemPlugin(key="branding", name="品牌定制", category="平台",
                 description="把平台换成自己的品牌：名称、Logo、主题色，和智能体怎么介绍自己；整套部署一份，能导出成品牌包给下一套用",
                 detail=_BRANDING_DETAIL),
)


def catalog_keys() -> frozenset[str]:
    return frozenset(plugin.key for plugin in CATALOG)


def plugin_denials(catalog: tuple[CatalogPlugin, ...] = CATALOG) -> dict[str, SessionPolicy]:
    """键 → 这个插件没开时要从会话里收掉的东西：给模型的工具、用户的 / 命令。"""
    return {plugin.key: SessionPolicy(deny=plugin.tools,
                                      deny_commands=tuple(c.definition_id for c in plugin.commands if c.definition_id))
            for plugin in catalog}
