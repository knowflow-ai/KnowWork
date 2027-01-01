"""沙箱内一次打开演示文稿，按页段连续导出。通过既有 Docker/K8s 管道边生成边交付。"""

import asyncio
import secrets
import struct

from .backend import STDOUT, Pipe, SandboxBackend
from .contract import PdfBatches, SandboxConversionFailed
from .execution import ExecRequest, _kill_group, wrap

# 分批和整份导出使用相同的 Impress 选项，保证预览页码对应原始幻灯片。
HIDDEN_SLIDES = '{"ExportHiddenSlides":{"type":"boolean","value":"true"}}'

# 只在沙箱里执行。LibreOfficeKit.h / LibreOfficeKitInit.h 的 C 接口，按结构长度检查可用性。
# 产物走独立的文件描述符，避免引擎本身的输出混入 PDF。帧头是页数和字节数，0 页代表最终合并文件。
EXPORT = r"""
import ctypes as c
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys

root, step, limit = Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
stream = os.fdopen(os.dup(1), 'wb')
os.dup2(2, 1)
ptr, string = c.c_void_p, c.c_char_p
destroy = c.CFUNCTYPE(None, ptr)

class Office(c.Structure):
    _fields_ = [('size', c.c_size_t), ('destroy', destroy),
                ('load', c.CFUNCTYPE(ptr, ptr, string))]

class Document(c.Structure):
    _fields_ = [('size', c.c_size_t), ('destroy', destroy),
                ('save', c.CFUNCTYPE(c.c_int, ptr, string, string, string)),
                ('kind', c.CFUNCTYPE(c.c_int, ptr)), ('parts', c.CFUNCTYPE(c.c_int, ptr))]

def methods(obj, table):
    if not obj:
        raise RuntimeError('open failed')
    api = c.cast(obj, c.POINTER(c.POINTER(table)))[0].contents
    if api.size < c.sizeof(table):
        raise RuntimeError('incompatible kit')
    return api

def pages(path):
    info = subprocess.check_output(['pdfinfo', path], env={**os.environ, 'LC_ALL':'C'})
    return int(re.search(rb'^Pages:\s+(\d+)', info, re.M)[1])

def emit(path, count):
    size = path.stat().st_size
    if not 0 < size <= limit:
        raise ValueError('size')
    stream.write(struct.pack('!II', count, size))
    with path.open('rb') as pdf:
        shutil.copyfileobj(pdf, stream)
    stream.flush()

program = b'/usr/lib/libreoffice/program'
lib = c.CDLL(program + b'/libmergedlo.so', mode=c.RTLD_GLOBAL)
init = lib.libreofficekit_hook_2
init.argtypes, init.restype = [string, string], ptr
office = init(program, (root/'profile').as_uri().encode())
app = methods(office, Office)
files, total, written = [], 0, 0
try:
    doc = app.load(office, (root/'in.pptx').as_uri().encode())
    api = methods(doc, Document)
    try:
        count = api.parts(doc)
        if api.kind(doc) != 2 or not 0 < count <= 10000:
            raise ValueError('presentation')
        for start in range(1, count+1, step):
            end = min(count, start+step-1)
            path = root/f'batch-{start}.pdf'
            options = json.loads(sys.argv[4])
            options['PageRange'] = {'type':'string', 'value':f'{start}-{end}'}
            if not api.save(doc, path.as_uri().encode(), b'pdf', json.dumps(options).encode()):
                raise ValueError('export')
            written += path.stat().st_size
            length = pages(path)
            if written > limit or not 0 < length <= end-start+1:
                raise ValueError('invalid batch')
            if 'ExportHiddenSlides' in options and length != end-start+1:
                raise ValueError('missing slides')
            files.append(path)
            total += length
            emit(path, length)
    finally:
        api.destroy(doc)
finally:
    app.destroy(office)

if len(files) == 1:
    emit(files[0], 0)
else:
    target = root/'combined.pdf'
    subprocess.run(['pdfunite', *files, target], check=True, stdout=subprocess.DEVNULL)
    if pages(target) != total:
        raise ValueError('incomplete PDF')
    emit(target, 0)
"""


class _EndOfStream(SandboxConversionFailed):
    """管道已经关闭，无需额外终止进程组。"""


async def receive(pipe: Pipe, batches: PdfBatches, limit: int) -> bytes:
    """管道的帧与 PDF 边界无关。逐批消费，先检查长度，不能把半份文件当作完整预览。"""
    buffer = bytearray()

    async def read(size: int) -> bytes:
        while len(buffer) < size:
            item = await pipe.read()
            if item is None:
                raise _EndOfStream("分批转换中断")
            if item[0] == STDOUT:
                buffer.extend(item[1])
        data = bytes(memoryview(buffer)[:size])
        del buffer[:size]
        return data

    remaining = limit
    pages = 0
    while True:
        count, size = struct.unpack("!II", await read(8))
        pages += count
        if pages > 10000 or count > batches.pages or not 0 < size <= (remaining if count else limit):
            raise SandboxConversionFailed("分批转换结果超出上限")
        pdf = await read(size)
        if not pdf.startswith(b"%PDF-"):
            raise SandboxConversionFailed("分批转换结果无效")
        if not count:
            return pdf
        remaining -= size
        await batches.publish(count, pdf)
        del pdf


async def convert(backend: SandboxBackend, container: str, directory: str, batches: PdfBatches,
                  limit: int, timeout: float, include_hidden_slides: bool = False) -> bytes:
    token = secrets.token_hex(12)
    request = ExecRequest(("python3", "-I", "-c", EXPORT, directory, str(batches.pages), str(limit),
                           HIDDEN_SLIDES if include_hidden_slides else "{}"),
                          "root", "/", timeout, limit)
    async with asyncio.timeout(timeout):
        pipe = await backend.pipe(container, wrap(token, request), user="root", workdir="/")
        try:
            return await receive(pipe, batches, limit)
        except _EndOfStream:
            raise
        except BaseException:
            await _kill_group(backend, container, "root", token)
            raise
        finally:
            await pipe.close()
