"""假内核和内核合同对得上：同名方法的参数名、参数种类一致。

替身的签名跟着产品代码走、不跟合同走时，用错参数的产品代码在单测里照样能过，一接真实宿主就崩
（11-23 合同的 subscribe 改成按来源给位置，工作流的 agent 步骤和它的替身都还是旧参数，v0.1.3、v0.1.4 一直这样）。"""

import inspect

import pytest

from knowwork_server.kernel.contract import AgentKernel

from ..fakes import FakeKernel
from .conftest import ScriptedKernel


def _params(function) -> list[tuple[str, inspect._ParameterKind]]:
    return [(p.name, p.kind) for p in inspect.signature(function).parameters.values() if p.name != "self"]


@pytest.mark.parametrize("double", [ScriptedKernel, FakeKernel])
def test_kernel_doubles_take_the_contract_parameters(double):
    names = [name for name in dir(AgentKernel)
             if not name.startswith("_") and callable(getattr(AgentKernel, name)) and hasattr(double, name)]
    assert "subscribe" in names
    for name in names:
        assert _params(getattr(double, name)) == _params(getattr(AgentKernel, name)), name
