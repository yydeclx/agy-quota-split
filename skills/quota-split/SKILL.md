---
name: quota-split
description: 查看 Antigravity 账号的 5 小时与 7 天额度，估算本人消耗、并发他人和空窗他人，或打开右侧「拼车额度」面板。依赖 Agy PowerTools。
---

# 拼车额度（agy-quota-split）

1. 调用 MCP 工具 `open_quota_panel`（服务名 `agy-quota-split_quota-split`），在右侧边栏打开「拼车额度」
2. 按周限额与 5 小时窗口分别报告本人消耗、并发他人、空窗他人。对应字段为 `selfFraction`、`concurrentSplitOther` 和 `idleOtherFraction`，比例乘以 100 后显示。不要再加上已包含后二者的 `otherFraction`
3. 说明这些是依据本机可见记录得到的估算。其他设备上的本人使用可能被归给他人。缺失、过期或只有快照的数据须注明，不能当作实际零消耗
