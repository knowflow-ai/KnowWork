"""预置插件清单：我们审过、随版本发布的 DSH 官方插件。键与宿主那份目录（runtime-host 的 plugin-catalog.mjs）是同一批：
这里决定「有哪些、叫什么、给谁看」，宿主那边决定「怎么装」。两边要一起改，宿主收到不认识的键会拒绝开会话。

预置插件跑在共享宿主里、用官方 Agent 预设按会话挂，只能是只影响单段会话的官方能力；上架前要过的检查见插件方案。
"""

from dataclasses import dataclass

from ..kernel.contract import SessionPolicy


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


CATALOG: tuple[CatalogPlugin, ...] = (
    CatalogPlugin(
        key="goal", name="长任务目标",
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
        key="web-search", name="联网搜索",
        description="对话里能搜公网上的最新信息、读网页正文，回答带上网址；搜索要先由空间管理员选好服务商、填它的 API Key",
        detail=_WEB_SEARCH_DETAIL,
        tools=("web_search", "web_fetch"),
        # 第一个在这个插件的预设里，后两个：网页服务挂在宿主全局，读取的代码由我们的提供方（web-access.mjs）直接用
        components=(
            CatalogComponent("@deepseek-ai/dsh-tool-web", "网页搜索与读取工具", "让 AI 搜索网页并读取页面内容。"),
            CatalogComponent("@deepseek-ai/dsh-web", "网页访问服务", "统一管理网页搜索和内容获取的服务提供方。"),
            CatalogComponent("@deepseek-ai/dsh-web-fetch-http", "公开网页获取", "读取无需登录的 HTTP 或 HTTPS 网页内容。"),
        )),
)


def catalog_keys() -> frozenset[str]:
    return frozenset(plugin.key for plugin in CATALOG)


def plugin_denials(catalog: tuple[CatalogPlugin, ...] = CATALOG) -> dict[str, SessionPolicy]:
    """键 → 这个插件没开时要从会话里收掉的东西：给模型的工具、用户的 / 命令。"""
    return {plugin.key: SessionPolicy(deny=plugin.tools,
                                      deny_commands=tuple(c.definition_id for c in plugin.commands if c.definition_id))
            for plugin in catalog}
