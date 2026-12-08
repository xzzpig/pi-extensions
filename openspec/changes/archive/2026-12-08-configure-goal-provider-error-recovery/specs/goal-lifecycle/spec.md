# Spec Delta

## ADDED Requirements

### Requirement: 供应商错误恢复分类可配置

系统 SHALL 允许通过 `networkRecovery.recoverableErrors` 字符串列表声明额外可恢复的供应商错误文本。默认值为空列表，此时分类行为 MUST 与变更前完全一致。

#### Scenario: 默认空列表不改变既有分类

- **WHEN** 设置中未配置 `networkRecovery.recoverableErrors`
- **THEN** `axonhub API error (499): 499 Client Closed Request` 仍被判定为不可恢复，目标进入既有非瞬态错误路径（持久化并刷新界面，不排定继续或恢复定时器）

#### Scenario: 配置后报告的 499 进入恢复

- **WHEN** `networkRecovery.recoverableErrors` 配置为 `["499", "client closed request"]`，且一次运行以该 499 错误结束
- **THEN** 该错误被判定为可恢复，系统按既有恢复路径排定重试，并在界面提示重试延迟与恢复次数

### Requirement: 可恢复错误文本按字面子串匹配

条目 SHALL 以大小写不敏感的字面子串方式匹配助手错误的 `errorMessage` 与 `rawStopReason` 拼接文本，MUST NOT 被当作正则表达式解释。

#### Scenario: 大小写不敏感命中

- **WHEN** 配置为 `["CLIENT CLOSED REQUEST"]`，错误文本为 `axonhub API error (499): 499 Client Closed Request`
- **THEN** 该错误被判定为可恢复

#### Scenario: 正则元字符按字面解释

- **WHEN** 配置为 `["4.9"]`，错误文本为 `499 Client Closed Request`
- **THEN** 该错误不被命中，仍按不可恢复处理

#### Scenario: 非错误停止原因不受影响

- **WHEN** 一条助手消息的停止原因为 `toolUse`，其文本包含 `499`
- **THEN** 该消息不被可恢复清单命中，也不改变该回合的正常继续逻辑

### Requirement: 内置配额与计费否决优先于可恢复错误清单

内置非瞬态判定（配额、计费、预算耗尽）MUST 先于可恢复清单执行，并在命中时胜出。此类错误 MUST NOT 因清单命中而触发恢复。

#### Scenario: 配额错误含清单文本仍不重试

- **WHEN** 配置为 `["499"]`，错误文本同时包含 `insufficient_quota` 与 `499`
- **THEN** 该错误被判定为不可恢复，系统不排定任何重试

### Requirement: 可恢复清单沿用既有恢复退避策略

命中可恢复清单的错误 SHALL 使用与内置瞬态错误相同的恢复路径、退避阶梯与设置叶子（`networkRecovery.maxAttempts`、`networkRecovery.maxDelayMs`）。本能力 MUST NOT 引入独立的退避阶梯或额外开关。

#### Scenario: 复用退避阶梯

- **WHEN** 首次命中清单且 `networkRecovery.maxAttempts` 为 0
- **THEN** 系统在 5 秒后重试，后续延迟按既有阶梯递增并收敛于 `maxDelayMs`

#### Scenario: 有界恢复耗尽后不再排定

- **WHEN** `networkRecovery.maxAttempts` 配置为正整数且已耗尽
- **THEN** 系统按既有文案提示恢复次数已用尽，目标保持 active 且不再排定重试

### Requirement: 非法可恢复清单只产生诊断

`networkRecovery.recoverableErrors` 不是字符串数组、含非字符串条目、含空白条目、单条超长或条数超限时，系统 SHALL 产生 `invalid_value` 诊断并整体丢弃该叶子。系统 MUST 继续按内置词表分类，MUST NOT 因此中断该回合或改变目标状态。

#### Scenario: 字符串而非数组

- **WHEN** 配置为 `"recoverableErrors": "499"`
- **THEN** 系统输出一条指向 `networkRecovery.recoverableErrors` 的 `invalid_value` 诊断，并按未配置处理

#### Scenario: 含空串条目整体丢弃

- **WHEN** 配置为 `"recoverableErrors": ["", "499"]`
- **THEN** 系统输出诊断并整体丢弃该叶子，499 仍按不可恢复处理

### Requirement: 设置读取失败时降级为内置分类

分类所需的设置读取失败时，系统 MUST 按内置瞬态词表分类并继续该回合，MUST NOT 因设置读取异常中断回合或改变目标状态。

#### Scenario: 读取异常不影响分类与状态

- **WHEN** 设置读取抛出异常，且该回合以 503 错误结束
- **THEN** 该错误仍按内置瞬态判定进入恢复，目标状态不被改变
