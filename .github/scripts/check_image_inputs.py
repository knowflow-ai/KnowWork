#!/usr/bin/env python3
"""核对发版工作流里每个镜像的构建输入有没有漏：Dockerfile 里 COPY、ADD 进去的每个仓库路径都要在清单里。

发版按构建输入（清单里的路径）和上一版比，决定这个镜像要不要重新构建；清单漏了 Dockerfile 拷进去的路径，只改那个路径时
不会重新构建，新版本悄悄带着旧内容（v0.2.0 前一次查出三个镜像各漏了一个被拷进去的目录或文件）。

清单的写法（工作流 env 里的多行值）：每行 `镜像名=空格分开的路径`，其中以 Dockerfile 结尾的那个是这个镜像的 Dockerfile。
一个拷进去的路径算在清单里：和清单里某个路径相同，或在它下面。通配符从第一个带通配的那一段起看作它的上级目录。

用法：.github/scripts/check_image_inputs.py <工作流文件> <env 里清单的名字>
"""

import json
import re
import shlex
import sys
from pathlib import Path

GLOB = re.compile(r"[*?\[]")


def inputs_of(workflow: Path, key: str) -> dict[str, list[str]]:
    """工作流里 `  <key>: |` 下面那几行：镜像名 → 构建输入的路径。"""
    lines = workflow.read_text(encoding="utf-8").splitlines()
    start = next((i for i, line in enumerate(lines) if line.strip() == f"{key}: |"), None)
    if start is None:
        raise SystemExit(f"{workflow} 里没有 {key}")
    indent = len(lines[start]) - len(lines[start].lstrip())
    images: dict[str, list[str]] = {}
    for line in lines[start + 1:]:
        if line.strip() and len(line) - len(line.lstrip()) <= indent:
            break
        name, sep, paths = line.strip().partition("=")
        if sep:
            images[name] = paths.split()
    return images


def copied(dockerfile: Path) -> list[str]:
    """Dockerfile 从构建上下文（仓库根）拷进去的路径；从别的构建阶段拷的（--from）、heredoc 不算。"""
    text = re.sub(r"\\\n", " ", dockerfile.read_text(encoding="utf-8"))
    sources: list[str] = []
    for line in text.splitlines():
        words = line.strip().split(None, 1)
        if len(words) < 2 or words[0].upper() not in {"COPY", "ADD"}:
            continue
        rest = words[1].strip()
        if rest.startswith("["):
            args = json.loads(rest)
        else:
            args = shlex.split(rest)
        flags = [a for a in args if a.startswith("--")]
        if any(f.startswith("--from") for f in flags) or any(a.startswith("<<") for a in args):
            continue
        paths = [a for a in args if not a.startswith("--")]
        sources.extend(paths[:-1])
    return sources


def normalized(path: str) -> str:
    parts = [p for p in path.split("/") if p not in ("", ".")]
    for index, part in enumerate(parts):
        if GLOB.search(part):
            parts = parts[:index]
            break
    return "/".join(parts)


def missing(sources: list[str], inputs: list[str]) -> list[str]:
    roots = [normalized(p) for p in inputs]
    return [s for s in sources
            if not any(root and (normalized(s) == root or normalized(s).startswith(f"{root}/")) for root in roots)]


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__.strip().splitlines()[-1], file=sys.stderr)
        return 2
    workflow, key = Path(sys.argv[1]), sys.argv[2]
    failed = False
    for image, inputs in inputs_of(workflow, key).items():
        dockerfiles = [p for p in inputs if p.endswith("Dockerfile")]
        if len(dockerfiles) != 1:
            print(f"{image}：清单里要恰好有一个 Dockerfile，现在是 {dockerfiles}")
            failed = True
            continue
        for source in missing(copied(Path(dockerfiles[0])), inputs):
            print(f"{image}：{dockerfiles[0]} 拷进去的 {source} 不在 {key} 里，只改它时不会重新构建")
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
