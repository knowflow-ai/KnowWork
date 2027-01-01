# 部署

## 环境要求

- Linux，x86_64。ARM64（aarch64）不是每一版都发：更新日志里写了有 ARM64 的版本才有（v0.0.5、v0.1.0、v0.1.1、v0.1.2、v0.1.3、v0.1.4、v0.1.5、v0.1.6、v0.1.7、v0.1.8、v0.1.9、v0.2.0、v0.2.1 有），有的话同一个标签按机器架构
  自动拉取；ARM 服务器安装、升级前先看一眼要装的那一版。ARM 服务器还要看 `getconf PAGESIZE`：已验证的是 4096（4K 内存页）；
  65536（64K 内存页，部分国产操作系统默认）还没验证过，上线前先在同款系统上把整套跑一遍；
- Docker 24 以上，Docker Compose v2.24 以上；
- 能访问阿里云容器镜像服务（`crpi-6q638zy09wmnj70w.cn-hangzhou.personal.cr.aliyuncs.com`）。镜像里会话沙箱最大，约 2.2 GB。

## 一条命令安装

```sh
deploy/install.sh              # 默认：拉镜像、启动、等到就绪
deploy/install.sh --url http://公网IP:8080   # 指定浏览器访问的外部地址（云服务器的公网 IP 不在网卡上，要手动给）
deploy/install.sh --no-sandbox # 不启用会话沙箱
deploy/install.sh --no-pull    # 不拉镜像，用本机已有的（离线部署）
deploy/install.sh --timeout 600
```

脚本依次做这些事：

1. 检查 Docker 与 Compose 版本；
2. 第一次运行时从 `deploy/.env.example` 复制出 `deploy/.env`，把访问地址换成本机网卡上的 IP（给了 `--url` 就用它），
   生成对象存储的随机凭证；
3. 拉镜像，失败最多重试 3 次；
4. `docker compose up -d`，轮询 `/ready` 直到就绪，打印访问地址。

`deploy/.env` 里有凭证，权限是 600，不要提交到任何仓库。部署主密钥、宿主令牌、数据库口令由一次性容器
`bootstrap` 生成在 Docker 卷里，不在 `.env` 里。

就绪后浏览器打开打印出来的地址：按初始化向导创建管理员，再到「管理 → 模型」添加对话模型（第一个对话模型
自动当默认，要换在模型列表上方的「对话默认」里选）。

## 容器

| 容器 | 作用 |
|---|---|
| gateway | nginx：前端静态文件，反向代理 `/api/`，对外端口默认 8080 |
| api | 业务服务：公开接口、工具桥、附件解析、审计；启动时自动执行数据库迁移 |
| model-gateway | 模型网关：运行时宿主调模型都经它，换成厂商地址与密钥后转发；和 api 同一个镜像，单独一个进程 |
| worker | 后台任务：附件解析等；和 api 连同一个 Docker，把解析结果放进会话沙箱 |
| runtime-host | 运行时宿主：Node 与 DSH |
| postgres、redis、rustfs | 数据库、缓存与队列、对象存储 |
| bootstrap | 一次性：生成部署密钥后退出 |

会话沙箱容器由 api（以及放解析结果的 worker）按会话创建，空闲一段时间后自动回收，不在上表里。

## 访问地址与 HTTPS

`.env` 里两项要和实际访问方式一致：

- `KNOWWORK_PUBLIC_BASE_URL`：浏览器访问的外部地址，邀请链接、OIDC 回调与 MCP OAuth 授权的回调（`/api/mcp/oauth/callback`）都用它拼。换域名或端口时同步改；在对方那边手工建过 MCP 的 OAuth 应用的，回调地址也要跟着改。MCP 服务地址 http、https 都能登记；用 OAuth 授权时，对方的授权服务器要用 https，只有内网 IP（`10.x`、`172.16`～`172.31`、`192.168.x`）可以用 http，这时授权码和令牌明文传输，只在可信内网里用。
- `KNOWWORK_COOKIE_SECURE`：会话 Cookie 是否只走 HTTPS。默认 `false`，因为装好时是 http；
  如果设成 `true` 却用 http 访问，浏览器不会保存 Cookie，表现为登录后马上又回到登录页。

云服务器的公网 IP 通常不在网卡上，脚本自动取到的是内网地址，结束时会提醒。这时用
`deploy/install.sh --url http://公网IP:8080` 重跑即可，并在云厂商的安全组或防火墙里放行 8080 端口。

上 HTTPS 的做法：在网关前面放一层你自己的反向代理或负载均衡做 TLS 终止，转发到 8080；
然后把访问地址改成 `https://…`、`KNOWWORK_COOKIE_SECURE` 改成 `true`，执行 `docker compose up -d` 生效。

## 会话沙箱

默认打开。`deploy/.env` 里的 `COMPOSE_FILE` 带上了 `docker-compose.sandbox.yml`，它把本机的 `docker.sock`
挂给 api，api 按会话创建沙箱容器。

- **风险**：能创建容器就等于能控制这台机器的 Docker，挂 `docker.sock` 约等于给了 api 宿主机 root。只用于私有化单机部署。
  沙箱容器本身去掉了全部 Linux 能力、禁止提权，按会话隔离。
- **关闭**：`install.sh --no-sandbox`，或把 `COMPOSE_FILE` 改成只有 `docker-compose.yml`。关闭后模型不能执行命令，
  也生成不了 Word、Excel 这类文件。
- **程序化工具调用（PTC）**。在 `deploy/.env` 同时设 `KNOWWORK_SANDBOX_SSH_ENABLED=true` 和
  `KNOWWORK_SANDBOX_PTC_ENABLED=true`，再运行 `docker compose up -d`（在 deploy 目录中）。宿主与沙箱镜像须版本配套。
  开 SSH 前先等执行结束并保存会话工作文件。SSH 需要给容器增加 `SYS_CHROOT`，切换后旧容器会重建，未保存的文件会丢失。
  普通云端新对话选「智能体」后，模型可在会话容器里运行程序组合调用工具。该对话固定使用智能体，快速问答请另开对话。
  已有对话保留原方式。只关闭 PTC 开关可停止给新对话启用，已建的 PTC 对话仍需要 SSH。
- **Auto 自动审查（实验性，默认关闭）**。确认允许将对话历史、工作目录、工具参数和相关上下文交给该对话的模型审查后，
  在已部署 PTC 的环境里设置 `KNOWWORK_HOST_AUTO_REVIEW_ENABLED=true`，在 `deploy` 目录执行 `docker compose up -d runtime-host`。
  变更会重建共享宿主，请先结束运行中的任务。所有空间的新建和恢复的云端 PTC 对话都会生效。关闭时改回 `false` 并执行同一命令。
  每次程序调用工具会额外发起模型请求，增加用量和等待时间。审查不覆盖外层 `run_code` 程序直接执行的代码，仍须保留容器隔离。
  审查通过后继续检查原有工具权限。审查要求确认时，即使已有同工具授权也要人工决定。模型返回无效内容或超时会阻止该次调用。
  若审查插件未加载，PTC 对话无法打开，普通对话不受此限制。
- **远端 Docker**：去掉 `docker-compose.sandbox.yml`，在 `.env` 里打开 `KNOWWORK_SANDBOX_DOCKER_ENABLED`，
  填 `KNOWWORK_SANDBOX_DOCKER_HOST=tcp://主机:2376` 和 TLS 证书目录。
- **出网**：`KNOWWORK_SANDBOX_ALLOW_INTERNET=false` 时沙箱完全断网。
- **技能凭据与出网代理**（v0.1.6 起，默认不开）：技能凭据默认把真值放进沙箱的命令环境（v0.2.0 起输出不再打码，模型能看到），
  模型被提示词注入骗着把凭据发到别处时也挡不住。客户的技能要带密钥调外部系统时，建议 `deploy/install.sh --egress-proxy` 打开出网代理（叠上
  `docker-compose.egress.yml`，之后再跑不用再带）：技能凭据不进沙箱，容器里只有占位符，代理只往凭据允许发往的域名代填真值
  （在「技能 → 环境变量」里填允许发往的域名；没填域名的凭据仍是真值进命令环境）。开了以后沙箱仍能直连外面（数据库这类非网页
  连接）；`KNOWWORK_SANDBOX_DIRECT_EGRESS=false` 只留代理一条路。代理默认拦所有内网地址，内网的软件源、接口按
  `KNOWWORK_SANDBOX_EGRESS_ALLOW` 放行（有的云主机的 DNS 会把公共软件源解析到内网镜像，pip 下载被拦时看代理日志里拦下的地址）。
  打开或关掉后，已有的会话沙箱会按新配置重建一次（工作区里进行中的临时文件会丢，附件会重新放进去）。

## 附件解析

对话附件里的 PDF、Word、PPT 在沙箱里直接提取文字，用不着 MinerU；扫描件和图片要识别文字，才用得上 MinerU（知识库的文档解析也用它）。部署后在「管理后台 → 模型 → 文档解析」里填 MinerU 地址，保存后几秒内生效，不用重启；也可以在 `.env` 里用 `KNOWWORK_MINERU_BASE_URL` 给个默认值，后台配了以后台为准。两边都没配时，扫描件附件会提示要配文档解析服务，原件照样交给模型。

### 昇腾 NPU 上的 MinerU

ARM64 部署（鲲鹏 CPU + Atlas A2 / 910B NPU）用昇腾版的 MinerU：安装时加 `--mineru-ascend`，在本机 NPU 上起 MinerU，附件与
知识库的文档解析默认就走它，不用在管理后台另填。镜像照 MinerU 官方的昇腾适配构建（MinerU 3.4.5，模型在镜像里，运行时不联网），
只有 ARM64；下载约 11 GB、解开约 24 GB，磁盘留 30 GB 以上。

```sh
npu-smi info                      # 先确认驱动装好、看哪张卡空闲
deploy/install.sh --mineru-ascend # 装过以后再跑 install.sh 不用再带
```

- 默认用 0 号卡，两个服务（`mineru-vlm` 是 VLM 推理，`mineru-api` 是解析接口）在同一张卡上，VLM 占一半内存。卡上跑着别的模型时
  一定要换：`.env` 里写 `KNOWWORK_MINERU_NPU=<空闲的卡号>`，再跑一次 `install.sh`；分卡、调比例的写法见
  `deploy/docker-compose.mineru-ascend.yml` 开头；
- 第一次要把模型加载到卡上，几分钟：`docker compose ps` 里 `mineru-vlm`、`mineru-api` 都是 healthy 才能解析；
- 两个服务只在内部网络上，不映射到宿主机、不出公网，只有 api、worker 连得到；照官方的启动方式，容器是 privileged，宿主机的驱动、
  `npu-smi` 只读挂进去；
- 管理后台「模型 → 文档解析」里填过别的地址的，以后台为准：要改用这一套，把 MinerU 地址填成 `http://mineru-api:8000`、
  VLM 服务地址填成 `http://mineru-vlm:30000`；
- 不用了：把 `.env` 里 `COMPOSE_FILE` 的 `docker-compose.mineru-ascend.yml` 去掉，再跑一次 `install.sh`；
- 只支持 Atlas A2；A3、300I Duo 要换底座重新构建（`deploy/docker/mineru-ascend.Dockerfile` 开头有写法）；
- 这个镜像只在没有 NPU 的构建机上验证过（模型、接口、CPU 上解析一页），还没在昇腾机器上跑过：上线前先解析几份自己的文档看看。

## 升级

1. 先备份：在 `deploy/` 下运行 `./backup.sh`（见下一节）；
2. 换上新版本的部署文件：在仓库目录执行 `git fetch --tags && git checkout v0.2.4`（换成要升级到的版本）。编排文件
   可能随版本变，只改版本号会用旧的编排文件跑新镜像。`deploy/.env` 不在仓库里，切换版本不会动它；
3. 把 `deploy/.env` 的 `KNOWWORK_VERSION` 改成新版本；
4. 重新执行 `deploy/install.sh`：它会拉新镜像（包括会话沙箱镜像）并重启服务。

数据库迁移在 api 启动时自动执行（带锁，多实例不会重复跑）。每个版本要注意的事写在 [CHANGELOG](../CHANGELOG.md) 里。

## 备份与恢复

### 备份

在 `deploy/` 下运行：

```sh
./backup.sh                      # 备份到 deploy/backups/knowwork-<日期>-<时间>/，只留最近 7 份
./backup.sh --to /mnt/nas/knowwork --keep 14
```

**不用停机**：数据库在一个快照里导出（导出期间照常读写），文件经对象存储接口逐个导出，运行时宿主只在打包它的数据时暂停几秒。
一份备份包括：

| 文件 | 内容 |
|---|---|
| `database.dump`、`database-counts.tsv` | 数据库，和导出那一刻每张表的行数（恢复后逐表比对） |
| `files.tar` | 附件、产物、技能包等全部文件，带每个文件的大小与 sha256 |
| `secrets.tar`、`env` | 部署主密钥与由它派生的凭证、`.env`（里面有对象存储的密钥）。**主密钥丢了，库里加密保存的模型密钥就解不开** |
| `host-data.tar` | 运行时宿主的会话数据 |
| `manifest.txt`、`SHA256SUMS` | 版本、时间、各部分大小，和全部文件的校验和 |

Redis 只有缓存，不备份。备份目录里有主密钥和数据库口令，等于整套系统的钥匙：目录权限是 700，拷到别处也要妥善保管。
没跑完的那份会改名成 `knowwork-….failed`，不会被当成备份，确认不要了手动删掉。

**每天自动备份（默认开）**：`install.sh` 装好后，会在运行它的用户的 crontab 里配好每天凌晨 3 点备份、只留最近 7 份
（每天一份，就是最近 7 天），日志在备份目录的 `backup.log`。在 `.env` 里改，改完重跑一次 `install.sh` 生效：

| 设置 | 默认 | 说明 |
|---|---|---|
| `KNOWWORK_AUTO_BACKUP` | `true` | `false` 关掉；`install.sh --no-auto-backup` 也会关掉并记在这里，以后升级重跑不会再打开 |
| `KNOWWORK_BACKUP_HOUR` | `3` | 每天几点（0～23） |
| `KNOWWORK_BACKUP_KEEP` | `7` | 只留最近几份 |
| `KNOWWORK_BACKUP_TO` | 空（`deploy/backups/`） | 放在哪；指到挂载好的 NAS、网盘目录，备份就不和数据在同一块盘上 |

每次备份前先估要多大，盘不够就不备、在日志里写明（不会把业务盘写满）。机器上没有 cron 的，安装时会提醒。
要拷到另一台机器，可以自己再加一行，例如每天 4 点同步：

```cron
0 4 * * * rsync -a --delete /opt/knowwork/deploy/backups/ 备份机:/backup/knowwork/
```

只放在同一台机器上的备份防不住硬盘坏、机器丢，至少保留一份在别处。

### 恢复

在要恢复到的机器上（原机器或新机器都行）：

1. 装好 Docker，取**同一版本或更新版本**的部署文件（同「快速开始」）；备份比部署文件的版本新时脚本会拒绝；
2. 把备份目录拷过来；
3. 在 `deploy/` 下运行 `./restore.sh <备份目录>`。

脚本先核对校验和、检查版本；这台机器上已经有 KnowWork 的数据时会列出来，要你输入 `restore` 确认后才删掉（原来的 `.env` 另存一份）；
然后放回密钥与配置、导回数据库并**逐表核对行数和备份时完全一致**、写回文件并按 sha256 逐个核对，最后调用 `install.sh` 起全套、等就绪。
旧版本的备份恢复到新版本时，起来时自动升级数据库。中途失败的，修好原因后加 `--yes` 重跑（从头再来一遍）；机器不能上网、镜像已经
导入好的，加 `--no-pull`。

恢复完再人工看两眼：用原来的账号登录、打开几段旧对话接着聊一句、下载一个附件。

### 恢复演练

备份要恢复过才算数。建议每季度在一台空闲的机器上照「恢复」的步骤做一次：拷最新的备份过去、运行 `restore.sh`、做上面的人工检查。
在原机器上演练会删掉现有数据，不要这么做。

注意：数据库在导出那一刻的快照里，文件在它之后导出。导出这几分钟里被删掉的文件，恢复后会有记录但打不开（少见）；新传的文件只是多出来，
不影响使用。

## 离线部署

在能联网的机器上 `docker pull` 全部镜像（`docker compose config --images` 列得出来）并 `docker save`，
拷到目标机器 `docker load`，再执行 `deploy/install.sh --no-pull`，并在 `.env` 里设 `KNOWWORK_PULL_POLICY=never`。

## 排查

- 看服务状态：在 `deploy/` 下 `docker compose ps`；
- 看日志：`docker compose logs api runtime-host`；
- 就绪检查：`curl http://127.0.0.1:8080/ready`，返回里写着数据库和宿主各自是否正常。
