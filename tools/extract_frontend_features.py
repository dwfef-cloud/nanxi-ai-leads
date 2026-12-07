#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从竞品 ui/ 编译产物提取「功能点验收清单」。
只提取功能/思想层（按钮动作、表单字段、导航项、通道名、表头），不复制代码/视觉表达。

输出：docs/competitor-feature-inventory.md
"""
import re
from pathlib import Path
from collections import defaultdict

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "ui" / "assets"
OUT = ROOT / "docs" / "competitor-feature-inventory.md"

PAGE_NAMES = {
    "index": "主壳/导航", "Dashboard": "实况大屏", "AccountManager": "账号池",
    "AccountData": "账号数据", "AccountNurture": "账号养号", "AiPersonas": "AI 人设/智能体",
    "LeadgenTasks": "关键词获客", "EntityLeadgenTasks": "评论获客",
    "CommentLikeTasks": "评论点赞", "MonitorTasks": "监控任务", "SelfWarmup": "养号",
    "WorkPublish": "作品发布", "LeadPool": "线索池", "LeadDetailModal": "线索详情",
    "MessageCenter": "消息中心", "Settings": "设置", "SystemSettings": "系统设置",
    "Faq": "帮助/FAQ", "SupportChatModal": "在线客服", "AuthModal": "授权激活",
    "CommentVisibilitySamplePicker": "评论可见性取样", "CreatorAggregate": "达人数据",
    "ProfileShareQrOption": "主页二维码", "live-preview": "实况预览", "live-dashboard": "实况大屏运行时",
}

# 动作词：命中的中文串视为「按钮/操作」
ACTION_WORDS = [
    "新建", "新建任务", "创建", "保存", "删除", "编辑", "修改", "更新", "启动", "停止", "暂停", "继续",
    "开始", "结束", "重试", "导出", "导入", "批量", "刷新", "重置", "恢复", "撤销", "取消", "确认", "确定",
    "添加", "移除", "清空", "下载", "上传", "复制", "粘贴", "发送", "回复", "点赞", "关注", "私信", "发表",
    "评论", "采集", "监控", "养号", "发布", "搜索", "筛选", "查询", "测试", "试跑", "试测", "激活", "授权",
    "登录", "退出", "切换", "选择", "设置", "配置", "绑定", "解绑", "同步", "申请", "提交", "关闭", "打开",
    "查看", "详情", "更多", "展开", "收起", "全选", "反选", "领取", "兑换", "升级", "购买", "续费", "返回",
    "一键", "立即", "手动", "自动", "执行", "运行", "添加账号", "导入账号", "绑定账号", "保存并", "仅保存",
]

# 字段词：命中的视为「表单字段/表头」
FIELD_WORDS = [
    "名称", "类型", "状态", "账号", "关键词", "话题", "视频", "评论", "时间", "日期", "数量", "上限", "次数",
    "概率", "时长", "间隔", "冷却", "关键词", "分组", "标签", "来源", "意向", "备注", "说明", "描述", "内容",
    "标题", "作者", "昵称", "人设", "别名", "身份", "职业", "人群", "策略", "目标", "规则", "条件", "阈值",
    "额度", "配额", "并发", "代理", "cookie", "Cookie", "缩放", "静音", "语言", "主题", "版本", "缓存",
    "人设", "话术", "样本", "链接", "地址", "成本", "金额", "价格", "阶段", "优先级", "进度", "结果", "原因",
]

CJK = re.compile(r"[\u4e00-\u9fa5]")
CN_RUN = re.compile(r"[\u4e00-\u9fa5][\u4e00-\u9fa5A-Za-z0-9（）()·：:%/\-—\s]{1,24}")
HYPHEN = re.compile(r"^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,6}$")

# 明确排除：纯示例/噪声/过长句子
NOISE_EXACT = {
    "买房", "买车", "二手车", "分手", "前任", "创业", "家居", "家装", "医美", "护肤", "教育", "英语",
    "深圳", "广州", "上海", "北京", "杭州", "成都", "武汉", "南京", "苏州", "重庆", "西安",
    "晚上", "早上", "中午", "今天", "明天", "昨天", "星期", "周一", "周二", "周三", "周四", "周五",
    "晚风吹过", "睡不着", "想转型", "干的好", "普通人", "打工", "挣钱", "增收", "准备上车",
}


def page_of(fname: str) -> str:
    base = fname.rsplit("-", 1)[0] if "-" in fname else fname.replace(".js", "")
    return PAGE_NAMES.get(base, base)


# 提示语/错误语/状态描述：不是功能点，剔除
STATUS_NOISE = [
    "失败", "成功", "错误", "异常", "暂不可用", "尚未", "未激活", "已过期", "已用完", "不可用",
    "请重试", "请稍候", "请先", "请输入", "请填写", "请选择", "才能启动", "需要处理", "以", "为准",
    "已保存", "已删除", "已更新", "已恢复", "已重置", "已同步", "已复制", "已创建", "未保存", "尚未保存",
    "次数", "额度:", "额度：", "点亮", "解锁", "缓存中", "同步中", "正在同步", "回退", "将回退",
    "最多", "不少于", "无需", "可以不", "无需先", "会自动", "这里", "以下", "实际", "真实", "当前",
    "支持", "不支持", "可用", "有效", "无效", "状态", "为准", "按", "仅做", "可选",
]


def classify(s: str) -> str | None:
    s = s.strip()
    if not s or s in NOISE_EXACT:
        return None
    if len(CJK.findall(s)) < 2:
        return None
    if len(s) > 16 or len(s) < 2:
        return None
    # 排除明显是例句/长描述/状态提示
    if any(x in s for x in ["例如", "，", "。", "？", "！", "；", "怎么办", "如何", "为什么", "—", "-"]):
        return None
    if any(x in s for x in STATUS_NOISE):
        return None
    for w in ACTION_WORDS:
        if w in s:
            return "action"
    for w in FIELD_WORDS:
        if w in s:
            return "field"
    return None


def load_channel_whitelist() -> set:
    """从已有功能清单读取真实通道白名单，过滤掉 CSS 类名噪声。"""
    whitelist = set()
    inv = ROOT / "docs" / "frontend-feature-inventory.md"
    if inv.exists():
        for m in re.finditer(r"`([a-z][a-z0-9-]+)`", inv.read_text(encoding="utf-8")):
            whitelist.add(m.group(1))
    return whitelist


def extract():
    whitelist = load_channel_whitelist()
    data = defaultdict(lambda: {"action": set(), "field": set(), "channel": set()})
    for f in sorted(ASSETS.glob("*.js")):
        try:
            txt = f.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue
        key = page_of(f.name)
        # UI 文案
        for m in CN_RUN.finditer(txt):
            s = m.group(0).strip()
            kind = classify(s)
            if kind:
                data[key][kind].add(s)
        # 通道：形如 "word-word" 的连字符字面量，且不在 CSS/aria 命名空间
        for m in re.finditer(r'"([a-z][a-z0-9]*(?:-[a-z0-9]+){1,6})"', txt):
            ch = m.group(1)
            if whitelist and ch in whitelist:
                data[key]["channel"].add(ch)
    return data


def main():
    data = extract()
    lines = [
        "# 竞品前端功能点验收清单（从编译产物提取）",
        "",
        "> 用途：功能等价重写的**验收基线**——确保新前端功能点一个不漏。",
        "> 范围：只含功能/思想层（按钮动作、字段、通道名）；代码、视觉、文案表达必须原创。",
        "> 生成：`tools/extract_frontend_features.py`",
        "",
        "## 分类口径",
        "",
        "- **按钮/动作**：含新建/保存/删除/启动/停止/导出/发送等动作词",
        "- **字段/表头**：含账号/关键词/状态/数量/时间/人设等字段词",
        "- **通道**：连字符命名的功能调用（可能含框架事件，需人工甄别）",
        "",
        "## 各模块功能点",
        "",
    ]
    total = {"action": 0, "field": 0, "channel": 0}
    for module in sorted(data.keys()):
        act = sorted(data[module]["action"])
        fld = sorted(data[module]["field"])
        ch = sorted(data[module]["channel"])
        for k, v in (("action", act), ("field", fld), ("channel", ch)):
            total[k] += len(v)
        lines.append(f"### {module}")
        lines.append("")
        if act:
            lines.append(f"**按钮/动作（{len(act)}）**：" + "、".join(act))
            lines.append("")
        if fld:
            lines.append(f"**字段/表头（{len(fld)}）**：" + "、".join(fld))
            lines.append("")
        if ch:
            lines.append(f"**通道（{len(ch)}）**：" + "、".join(f"`{x}`" for x in ch))
            lines.append("")

    lines += [
        "## 汇总",
        "",
        f"- 模块数：{len(data)}",
        f"- 按钮/动作：{total['action']}",
        f"- 字段/表头：{total['field']}",
        f"- 通道名：{total['channel']}",
        "",
        "## 使用方式",
        "",
        "1. 逐模块核对新前端是否覆盖上述功能点；存疑项回查竞品运行态确认。",
        "2. 本清单是**思想层**功能，可合法复用；实现时必须原创代码/视觉/文案。",
        "3. 通道名含框架事件噪声，需与 `docs/frontend-feature-inventory.md`（真实通道表）交叉核对。",
    ]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("\n".join(lines), encoding="utf-8")
    print(f"已生成：{OUT}")
    print(f"模块 {len(data)} / 动作 {total['action']} / 字段 {total['field']} / 通道 {total['channel']}")


if __name__ == "__main__":
    main()
