"""沙箱配置（环境变量前缀 KNOWWORK_SANDBOX_）。

- 默认关闭：`KNOWWORK_SANDBOX_DOCKER_ENABLED=true` 才开（单机部署，容器跑在 Docker 上）。
  能创建容器就等于能控制这个 daemon，本机 docker.sock 等同宿主机 root，所以要部署方明确打开；
- 别的后端由扩展提供（扩展的 sandbox_backends，见 providers.py）：`KNOWWORK_SANDBOX_BACKEND=<后端名>` 选它，
  选了就是要用沙箱；它自己的配置由扩展读；
- daemon 地址留空时按 DOCKER_HOST → 当前 docker context → unix:///var/run/docker.sock 检测；
  远端 tcp:// 必须配 TLS 证书目录（ca.pem、cert.pem、key.pem）；
- 网络只允许 bridge（可出网）或 none（断网），默认 bridge；allow_internet=false 时一律 none；
- 流式执行（ssh_enabled，默认关）：宿主的官方 SSH 执行环境经 ssh_pipe 连进会话容器里的 `sshd -i`，
  执行中能来回通话的官方能力（PTC 控制管道、终端、stdin/stdout 管道）才用得了。要沙箱镜像带 sshd 与
  和宿主同一 DSH 版本的 dsh-ssh 辅助程序；打开后容器多加 SYS_CHROOT（sshd 的权限分离必须 chroot）。
- 出网代理代填凭据（egress_proxy，默认不配，sandbox/egress/）：配了代理地址，会话容器的
  HTTP(S)_PROXY 指向它（带这个容器的口令），技能凭据在容器里只是占位符，代理往绑定的域名代填真值；容器启动后把部署的
  出网 CA（egress_ca_file）装进系统信任库。没配时凭据真值注入命令环境（输出不打码）。
"""

import hashlib
import json
from dataclasses import asdict, dataclass

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from .docker_host import validate_docker_host, validate_remote_tls

GIB = 1024 * 1024 * 1024
MIB = 1024 * 1024
# 容器姿态的版本号：入口命令、能力集等改了就加一，旧容器按「配置对不上」重建。
POSTURE_VERSION = "4"  # 3：入口建 /sessions/<会话 id> 链接；4：预建 tmp、output
DEFAULT_IMAGE = "ghcr.io/knowwork/knowwork-sandbox:latest"
NETWORK_MODES = ("bridge", "none")
DOCKER = "docker"
BACKEND_NAME = r"^[a-z][a-z0-9_-]{0,31}$"


class SandboxSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="KNOWWORK_SANDBOX_", extra="ignore", hide_input_in_errors=True)

    docker_enabled: bool = False
    # docker 是自带的；别的名字由扩展提供（providers.py）
    backend: str = Field(default=DOCKER, pattern=BACKEND_NAME)
    image: str = DEFAULT_IMAGE
    docker_host: str = ""
    docker_tls_cert_path: str = ""
    http_timeout_seconds: float = Field(default=30.0, gt=0, le=600)
    pull_timeout_seconds: float = Field(default=600.0, gt=0, le=3600)

    cpus: float = Field(default=2.0, gt=0, le=64)
    memory_bytes: int = Field(default=2 * GIB, ge=64 * MIB)
    pids_limit: int = Field(default=512, ge=16, le=65536)
    network_mode: str = "bridge"
    allow_internet: bool = True
    runtime: str = Field(default="", pattern=r"^([A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$")
    # 命令与文件操作默认的执行账号：root，也可指定 uid[:gid]（镜像里保留 uid 1000 的 user）
    exec_user: str = Field(default="root", pattern=r"^(root|\d{1,10}(:\d{1,10})?)$")

    idle_ttl_seconds: int = Field(default=1800, ge=1)
    sweep_min_interval_seconds: float = Field(default=60.0, ge=0)
    orphan_grace_seconds: float = Field(default=600.0, ge=0)

    exec_default_timeout_seconds: int = Field(default=60, ge=1, le=3600)
    exec_max_timeout_seconds: int = Field(default=600, ge=1, le=3600)
    max_input_bytes: int = Field(default=20 * MIB, ge=1)
    # 原件预览的转换独立于附件放入、文字提取和重算；兼容部署方原先显式指定的输入限制。
    max_preview_input_bytes: int | None = Field(default=None, ge=1)
    max_write_bytes: int = Field(default=1 * MIB, ge=1)
    max_concurrent_execs: int = Field(default=32, ge=1, le=512)

    ssh_enabled: bool = False
    # 仅决定普通云端智能体新对话的预设。已有 PTC 会话继续依赖 SSH。
    ptc_enabled: bool = False

    # 出网代理：会话容器连它的地址（主机:端口），空是不用；CA 证书（PEM）交给容器装进信任库；
    # egress_secret 是代理来要规则时带的服务口令（不填由主密钥派生，部署时由 bootstrap 写给代理同一个派生）；
    # egress_allow 是代理额外放行的内网域名或网段（逗号分隔）
    egress_proxy: str = Field(default="", pattern=r"^([A-Za-z0-9][A-Za-z0-9.-]{0,252}:[0-9]{1,5})?$")
    egress_ca_file: str = ""
    egress_secret: SecretStr = SecretStr("")
    egress_allow: str = ""
    # 直连（12-07 定默认开）：会话容器除了经代理，还能直接连外面（数据库、SMTP 这类非网页连接）；关掉只剩代理一条路。
    # 没配代理时关掉直连就是断网
    direct_egress: bool = True
    # Docker 上只通出网代理的那张内部网络（compose 里 internal: true 的那张，代理也接在上面）
    egress_network: str = "knowwork_sandbox-egress"
    # 会话沙箱的守护进程管道（宿主读写文件与跑命令都经容器里的官方守护进程，environment_pipe.py，是唯一的路）：
    # 同时开着的上限，一段活跃会话一条
    environment_max_pipes: int = Field(default=256, ge=1, le=4096)
    # 同时开着的流式执行管道上限：每条占两个读写线程，一个打开的执行环境用一条
    ssh_max_pipes: int = Field(default=64, ge=1, le=1024)


    @field_validator("network_mode")
    @classmethod
    def _network_mode(cls, value: str) -> str:
        mode = value.strip().lower()
        if mode not in NETWORK_MODES:
            raise ValueError("network_mode 只能是 bridge 或 none（不接受 host、container: 或自定义网络名）")
        return mode

    @field_validator("docker_host")
    @classmethod
    def _docker_host(cls, value: str) -> str:
        return validate_docker_host(value)

    @model_validator(mode="after")
    def _consistent(self) -> "SandboxSettings":
        if self.ptc_enabled and not (self.enabled and self.ssh_enabled):
            raise ValueError("启用 PTC 需要会话沙箱和 KNOWWORK_SANDBOX_SSH_ENABLED=true")
        if self.exec_default_timeout_seconds > self.exec_max_timeout_seconds:
            raise ValueError("exec_default_timeout_seconds 不能大于 exec_max_timeout_seconds")
        validate_remote_tls(self.docker_host, self.docker_tls_cert_path)
        if self.enabled and not self.image.strip():
            raise ValueError("启用沙箱时必须配置镜像 KNOWWORK_SANDBOX_IMAGE")
        if self.egress_proxy and not self.egress_ca_file:
            raise ValueError("配了出网代理 KNOWWORK_SANDBOX_EGRESS_PROXY 就要配 KNOWWORK_SANDBOX_EGRESS_CA_FILE")
        return self

    @property
    def enabled(self) -> bool:
        """Docker 要显式打开；选了扩展提供的后端就是要用沙箱。"""
        return self.backend != DOCKER or self.docker_enabled

    @property
    def preview_input_limit(self) -> int:
        if self.max_preview_input_bytes is not None:
            return self.max_preview_input_bytes
        return self.max_input_bytes if "max_input_bytes" in self.model_fields_set else 200 * MIB

    @property
    def effective_network_mode(self) -> str:
        """会话容器能不能直连外面：不许上网、或者关了直连（只剩出网代理）时都是 none。"""
        return self.network_mode if self.allow_internet and self.direct_egress else "none"


@dataclass(frozen=True)
class ContainerPosture:
    """决定容器长什么样的全部参数；它的摘要写在容器 label 上，对不上就重建。"""

    image: str
    memory_bytes: int
    nano_cpus: int
    pids_limit: int
    network_mode: str
    runtime: str
    ssh: bool = False
    # 出网代理的地址与 CA 证书的摘要：换了代理或证书，容器的环境变量、信任库都要跟着换，按姿态重建
    egress_proxy: str = ""
    egress_ca: str = ""
    egress_network: str = ""

    @classmethod
    def of(cls, settings: SandboxSettings, *, egress_ca_pem: str = "") -> "ContainerPosture":
        return cls(image=settings.image.strip(), memory_bytes=settings.memory_bytes,
                   nano_cpus=int(settings.cpus * 1_000_000_000), pids_limit=settings.pids_limit,
                   network_mode=settings.effective_network_mode, runtime=settings.runtime,
                   ssh=settings.ssh_enabled, egress_proxy=settings.egress_proxy,
                   egress_network=settings.egress_network if settings.egress_proxy else "",
                   egress_ca=hashlib.sha256(egress_ca_pem.encode()).hexdigest()[:16] if egress_ca_pem else "")

    @property
    def digest(self) -> str:
        # 没开流式执行、出网代理时不写进摘要：摘要和以前一样，已有容器不因为多了这几个字段而重建
        fields = {key: value for key, value in asdict(self).items()
                  if key not in ("ssh", "egress_proxy", "egress_ca", "egress_network") or value}
        payload = json.dumps({"v": POSTURE_VERSION, **fields}, sort_keys=True)
        return hashlib.sha256(payload.encode()).hexdigest()[:32]
