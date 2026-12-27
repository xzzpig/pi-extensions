# 供应商错误恢复

目标级恢复会在一次模型调用因供应商或传输错误失败后重发该轮。Pi 自己负责即时的请求重试（`retry.*`）；这一层只决定**目标循环**是否在 Pi 放弃后重新发起。

## 哪些失败会被重试

内置分类器匹配瞬态供应商文本：`network error`、`protocol error`、`server_error`、`finish_reason: error`、`429/502/503/504/529`、限流、`service unavailable`、`bad gateway`、`gateway timeout`、`upstream request failed`、`endpoint is unavailable`、`overloaded_error`。带 `stopReason: "aborted"` 且没有用户中止信号的助手消息也进入同一恢复路径。

配额与计费文本（`insufficient_quota`、`out of budget`、`quota exceeded`、`billing`、`GoUsageLimitError`、`FreeUsageLimitError`）**永不**重试，且该否决最先判定：下面的配置无法覆盖它。

其余失败属于非瞬态。目标保持 `active`，本轮会被持久化并刷新界面，但**不会排定继续，也不会排定恢复定时器**——循环就此停住，直到你发一条消息或运行 `/goal-resume`。

## 配置额外的可恢复错误

有些网关失败不在内置清单里，循环会因此停住。最常见的是一次请求被反向代理中断，表现为：

```text
axonhub API error (499): 499 Client Closed Request
```

把你想当作可恢复的文本写进设置：

```json
{
  "networkRecovery": {
    "recoverableErrors": ["499", "client closed request"]
  }
}
```

规则：

- 条目是**大小写不敏感的字面子串**，匹配 `errorMessage` 与 `rawStopReason`，不会被当作正则表达式。
- 这个列表就是分类器的全部扩展内容。默认值是 `[]`，因此未配置的安装行为与引入该设置之前完全一致；全局、项目、本地逐层追加，文本完全相同只保留首次出现。`[]` 不清空继承内容；要关闭扩展，须移除所有配置层中的匹配项，包括重复项。
- 上限：每个输入层最多 20 条，合并结果不截断，每条 2–120 个字符。违反上限会产生指向 `networkRecovery.recoverableErrors` 的 `invalid_value` 诊断，并整体忽略该叶子——其余设置照常生效。
- 没有环境变量形式；请使用全局、项目或本地设置文件。`/goal-status verbose` 会显示当前生效的列表及首次贡献新条目的来源层。

## 恢复节奏

重试沿用既有阶梯：5s、10s、20s、40s，之后在 80s 平台重复。`networkRecovery.maxAttempts` 限制尝试次数（`0` 或未设置 = 无上限，这是默认值），`networkRecovery.maxDelayMs` 限制平台延迟。

如果同一次失败在每次尝试中重复出现，重试并不能修好它——对于代理侧中断，应提高代理的读超时（AxonHub 自身的 `llm_stream_request_timeout` 远长于典型代理超时）。配置较长的可恢复清单时，建议同时给 `maxAttempts` 设一个上限，让系统性失败暂停而不是空转。

## 作用范围

该分类只作用于主目标循环。完成审计运行在独立的子会话中，并且已把审计错误视为“目标保持 active、工作继续”，因此不受影响。Pi 自身的供应商级与代理级重试分类未改动，这正是 499 只在这里被重试的原因。
