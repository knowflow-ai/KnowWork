"""按用户取能和业务数据对上的身份（identity/lookup.py）：登录邮箱，各来源里的账号名、工号、手机号；来源判离职的那条不算。"""

import pytest

from knowwork_server.identity.directory_accounts import DirectoryPerson as Person
from knowwork_server.identity.lookup import ACCOUNT, EMAIL, EMPLOYEE_NO, MOBILE, identity_lookup

pytestmark = pytest.mark.anyio
AD, WECOM = "ldap:src_ad", "wecom:corp1"
ALL = lambda deactivations, active: True


async def test_email_and_the_account_employee_number_and_mobile_in_each_source(identity, sessionmaker):
    people = (Person("u-zhang", "张三", email="zhangsan@corp.cn", email_trusted=True, account="zhangsan",
                     attributes={"title": "销售", "employee_no": "E001"}),
              Person("u-li", "李四", account="lisi"))
    synced = await identity.accounts.apply(AD, "src_ad", people, allow_deactivate=ALL)
    # 同一个人在企业微信里也有：可信邮箱对上同一个账号；企业微信里有手机号
    await identity.accounts.apply(WECOM, "src_wx", (Person("ZhangSan", "张三", email="zhangsan@corp.cn",
                                                           email_trusted=True, account="ZhangSan",
                                                           attributes={"employee_no": "E001",
                                                                       "mobile": "13800000000"}),),
                                  allow_deactivate=ALL)
    lookup = identity_lookup(sessionmaker)
    zhang = await lookup(synced.users["u-zhang"])
    assert zhang.values(EMAIL) == ("zhangsan@corp.cn",)
    assert zhang.values(ACCOUNT, AD) == ("zhangsan",) and zhang.values(ACCOUNT, WECOM) == ("ZhangSan",)
    assert zhang.values(EMPLOYEE_NO, WECOM) == ("E001",) and zhang.values(MOBILE, WECOM) == ("13800000000",)
    assert zhang.values(MOBILE, AD) == (), "域账号里没填手机号"
    assert zhang.values(ACCOUNT) == () and zhang.values("nope", AD) == (), "来源要写明，项要认得"
    li = await lookup(synced.users["u-li"])
    assert li.values(EMAIL) == () and li.values(ACCOUNT, AD) == ("lisi",), "目录来的人可以没有邮箱"

    await identity.accounts.apply(AD, "src_ad", people[:1], allow_deactivate=ALL)
    assert (await lookup(synced.users["u-li"])).sources == (), "来源判他离职：按旧账号不再对得上"
    assert await lookup("u_nobody") is None
