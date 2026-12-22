# syntax=docker/dockerfile:1.7
# 会话沙箱镜像：Python 3.12、Node.js 24、Bash、jq、/workspace。
# Office 工具链照 KnowFlow 的沙箱镜像（docker/sandbox/Dockerfile）：原生 LibreOffice（无界面的 Writer、Calc、Impress）
# 负责转 PDF、渲染、重算公式与文档预览，poppler 出页面图片，pandoc / markitdown 读文档，docx-js 与 pptxgenjs 生成
# Word 与 PPT；KnowFlow 自己写的辅助脚本放 /opt/knowwork/office（源文件在自带技能的资源目录 runtime-host/plugins/dsh-host/skills/resources/office），
# Office 技能在服务端的资源目录就是 /opt/knowwork，业务服务的格式转换与重算也按这个路径调。
# 不用 DSH 官方的 LibreOffice Kit：它在 Linux 上只有 WASM 引擎，实测同一份文档每次约 17 秒、内存峰值约 1.4 GB；
# 原生引擎 2–5 秒、约 190 MB（2026-10-20）。
# 一会话一个长驻容器，api 用它按会话创建。
# 构建上下文为仓库根目录：docker build -f deploy/docker/sandbox.Dockerfile -t ghcr.io/knowwork/knowwork-sandbox:dev .
# 或 docker compose -f deploy/docker-compose.yml --profile sandbox build sandbox-image
#
# 不带图形桌面（只用 Docker 后端）；不预装 git（没有工作区检查点这项功能）。
# Debian trixie（与 KnowFlow 沙箱镜像的 python:3.12-slim 一致）：LibreOffice 25.2。bookworm 只有 7.4，
# 而照搬来的 Office 技能是在 25.2 上验证的（新函数、渲染与重算行为都有差异）
ARG PYTHON_IMAGE=python:3.12-slim-trixie
# Node 24：DSH 官方执行环境的守护进程要 ^24.22.3（v0.1.6 起读写文件与命令都经它）；技能的 Node 脚本也用这一个，
# 不并存两个 Node
ARG NODE_IMAGE=node:24.22.3-bookworm-slim
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.7.8
ARG NPM_REGISTRY=https://registry.npmjs.org

# FROM 都经 ARG 指定镜像，版本钉在 ARG 默认值里；hadolint 看不穿 ARG，按行忽略 DL3006。
# hadolint ignore=DL3006
FROM ${NODE_IMAGE} AS node-base

# hadolint ignore=DL3006
FROM ${UV_IMAGE} AS uv-base

# hadolint ignore=DL3006
FROM ${PYTHON_IMAGE} AS sandbox

# 3.12 是下限：技能源码常用 PEP 701 的 f-string 嵌套引号，3.11 解析不了。

# Node.js：直接从官方镜像拷二进制，省掉 NodeSource 的安装开销
COPY --from=node-base /usr/local/bin/node /usr/local/bin/
COPY --from=node-base /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Python 包管理器 uv（比 pip 快得多，技能装依赖时用）
COPY --from=uv-base /uv /usr/local/bin/uv

# 命令行工具：bash、coreutils（timeout、stat、head、tail）、findutils、util-linux（setsid）slim 已自带；
# file、jq、curl、压缩工具是技能脚本常用的；procps 提供 ps，排查进程用。
# 字体：中文给 matplotlib 出图与 Office 转换用；Carlito、Caladea、Liberation 与 Calibri、Cambria、Arial/Times
# 度量兼容，Office 文档转 PDF 时版式不跑。
# 不钉 apt 包版本：Debian 镜像站只留当前版本，钉死的旧版本被移走后构建就失败；基础镜像已钉发行版
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends \
      jq curl ca-certificates file zip unzip bzip2 xz-utils zstd procps \
      fonts-noto-cjk fonts-crosextra-carlito fonts-crosextra-caladea fonts-liberation2 \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui poppler-utils pandoc \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

# 依赖一律按 deploy/docker/sandbox/ 下的锁文件装，间接依赖不随上游新版本漂移（v0.1.8 发版时撞上上游包发布到一半，
# 没锁的间接依赖取到半截的版本，构建失败）。改了直接依赖要重新生成锁文件：
# - python/：照 requirements.txt 文件头的 uv 命令（按 Linux、只取 wheel；amd64 与 arm64 解析结果相同，哈希包含两种架构）；
# - node/：在目录里 npm install --package-lock-only（桌面端随包运行时也装这一份）；
# - dsh/：升级 DSH 时先把 runtime-host/package-lock.json 拷过来当起点，再 npm install --package-lock-only，共有的包就和宿主同版本。

# 产物需要的 Python 包（python/requirements.in，版本照 KnowFlow 沙箱镜像）：表格、Word、PPT、图表，Office 脚本用的 lxml、
# defusedxml，读文档用的 markitdown（pdf 扩展装 pdfminer.six，提取能直接取文字的 PDF；扫描件走业务服务的文档解析）。
# requirements.txt 连同间接依赖锁了版本与哈希；只取 wheel，不在构建机上编译。
COPY deploy/docker/sandbox/python/requirements.txt /tmp/sandbox-python/requirements.txt
RUN pip install --no-cache-dir --require-hashes --only-binary :all: -r /tmp/sandbox-python/requirements.txt \
 && rm -rf /root/.cache /tmp/sandbox-python

# 生成 Word 与 PPT 的 Node 库（node/，版本照 KnowFlow，和桌面端随包运行时同一份锁）。装在 /opt/knowwork/node；
# react、react-icons、sharp 给 PPT 技能把图标渲染成图片用。
# 根目录的 /node_modules 链到它：Node 找包先从脚本所在目录一层层往上找 node_modules，任何位置的脚本都能找到这些库，
# 不靠 NODE_PATH。只靠 NODE_PATH 时，模型自己改了它（v0.2.0 上实际出过：export NODE_PATH=$(npm root -g)，那里只有
# npm）、清掉它，或者用 import 写法（ES 模块不看 NODE_PATH），都找不到 docx。NODE_PATH 照旧留着给读它的工具。
ARG NPM_REGISTRY
ENV NODE_PATH=/opt/knowwork/node/node_modules
COPY deploy/docker/sandbox/node/package.json deploy/docker/sandbox/node/package-lock.json /opt/knowwork/node/
RUN npm ci --prefix /opt/knowwork/node --omit=dev --no-audit --no-fund --registry="${NPM_REGISTRY}" \
 && npm cache clean --force \
 && ln -s /opt/knowwork/node/node_modules /node_modules

# ripgrep：云端对话的文件页做全工作区搜索。宿主挂的官方工作区文件服务（dsh-api-workspace-files）经 ctx.subprocess
# 在会话容器里跑 rg（宿主的 remote-subprocess 把宿主上随包带的 rg 路径换成这里装的 rg，KNOWWORK_SANDBOX_RIPGREP 可改）。
# 单独一层：只改这里时不用重编上面的系统软件与字体
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends ripgrep \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

# 流式执行（业务服务的 KNOWWORK_SANDBOX_SSH_ENABLED，默认关）：业务服务经 docker exec 的管道起 `sshd -i`，
# 宿主的 DSH 官方 SSH 执行环境由此连进来，PTC 控制管道、终端、stdin/stdout 管道才用得了。sshd 不监听端口；
# 主机密钥在容器启动时现生成，镜像里不留私钥（openssh-server 安装时生成的那几把删掉，开源镜像是公开的）。
# 官方辅助程序与 PTC 启动脚本装在工作区与临时目录之外（官方要求），版本必须与宿主锁定的 DSH 一致：宿主连接前
# 比对摘要，对不上就拒绝。没打开流式执行时都用不到。
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /etc/ssh/ssh_host_* \
 && mkdir -p /run/sshd /opt/dsh-ssh
WORKDIR /opt/dsh-ssh
# 装哪些、什么版本见 dsh/package.json 与它的锁文件（以宿主的锁为起点生成，和宿主同一套依赖版本；宿主测试
# sandbox-packages.test.mjs 核对）。会话沙箱的守护进程 dsh-environment 也在这里。
# dsh-tools：创造模式里智能体在沙箱里自查写好的插件包（加载插件、真调一次工具），用的是真的官方工具定义（用替身查不出
# 参数写法的错，装进宿主才激活失败）。它的依赖 dsh-ssh 已经带着，只多它本身约 600KB。
# sucrase：自查编译插件界面（ui/*.jsx），和页面上插件界面运行时同一个编译器、同一版（web/package.json），编不过的这里就报出来
COPY deploy/docker/sandbox/dsh/package.json deploy/docker/sandbox/dsh/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --registry="${NPM_REGISTRY}" \
 && npm cache clean --force \
 && mkdir -p /opt/dsh-environment \
 && ln -s /opt/dsh-ssh/node_modules/@deepseek-ai/dsh-environment/lib/daemon.js /opt/dsh-environment/daemon.js
COPY deploy/docker/sandbox-ssh/sshd_config /etc/ssh/sshd_config_kw

# Office 辅助脚本（照搬 KnowFlow 的 docker/sandbox/office）：soffice 封装、公式重算、修订、批注、校验、缩略图等
COPY runtime-host/plugins/dsh-host/skills/resources/office /opt/knowwork/office

# 命令与文件操作默认以 root 运行：一个沙箱只属于一个会话，容器里的账号不是隔离边界，模型要装包、写到哪都行。
# 仍保留 uid 1000 的 user 账号，供显式按账号执行。
RUN groupadd -g 1000 user \
 && useradd -u 1000 -g user -m -s /bin/bash user

# 预建附件目录；属主给 user，显式以 user 执行时也能写，默认的 root 不依赖这一点
RUN mkdir -p /workspace/input \
 && chown -R user:user /workspace

ENV LANG=C.UTF-8 \
    PYTHONUNBUFFERED=1 \
    MPLBACKEND=Agg
WORKDIR /workspace
# 有意以 root 运行，理由见上面「命令与文件操作默认以 root 运行」；容器 CapDrop ALL 加 no-new-privileges
# hadolint ignore=DL3002
USER root
