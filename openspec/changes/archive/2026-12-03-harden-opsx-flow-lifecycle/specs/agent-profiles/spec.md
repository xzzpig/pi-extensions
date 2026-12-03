# agent-profiles 规格增量

## MODIFIED Requirements

### Requirement: sandbox 显式服务

pi-sandbox SHALL 提供公开的会话级服务 `SandboxService`，供同进程扩展调用：`setProfile(profileName: string | undefined): Promise<{ ok: boolean; message?: string }>`、`getProfile(): string | undefined`、`listProfiles(): string[]`。`setProfile` MUST 校验 profile 名为合法标识符且存在于全局注册表；非法或缺失名称 MUST 返回 `ok: false` 与明确消息，不得改变当前配置。当沙箱当前未启用时，`setProfile` MUST 应用配置但 MUST NOT 强制开启沙箱，并返回警告消息说明隔离未生效。服务 SHALL 按会话注册/注销，未注册会话的调用 MUST NOT 抛出未捕获异常。

服务 SHALL 额外提供版本化、只读的有效策略快照，明确所选 profile、服务初始化／失败状态、实际文件系统隔离是否有效、有效写入边界及策略代际；快照不得返回可变配置对象或密钥，读取不得改变 profile 或开启隔离。选择成功不等于隔离成功，调用方 MUST 能以结构化字段判断受限模式是否可建立。现有 setProfile/getProfile/listProfiles 语义保持；会话注销后不能读取旧快照。

#### Scenario: 设置合法 profile

WHEN 调用 `setProfile('strict')` 且 `strict` 存在于全局注册表
THEN 返回 `{ ok: true }`，后续配置解析按 strict profile 合并

#### Scenario: 设置非法 profile

WHEN 调用 `setProfile('../escape')` 或注册表中不存在的名称
THEN 返回 `{ ok: false, message }`，当前配置保持不变

#### Scenario: 沙箱未启用时设置 profile

WHEN 沙箱处于关闭状态（如 `--no-sandbox` 或用户禁用）时调用 `setProfile('strict')`
THEN 返回 `ok: true` 且消息警告"profile 已应用但沙箱未启用，隔离未生效"，沙箱开关状态不被改变

#### Scenario: 已启用沙箱下重新初始化失败

WHEN 沙箱已启用且 `setProfile` 选中的合法 profile 在重新初始化时失败
THEN 返回 `{ ok: false, message }`，会话保持 fail-closed（后续输入被阻塞），MUST NOT 静默以旧配置继续运行

#### Scenario: 关闭状态快照

- **WHEN** 未启用沙箱而选择合法 profile
- **THEN** 快照显示已选择但文件系统隔离无效，开关不被强制开启

#### Scenario: 有效边界与初始化失败

- **WHEN** 策略实际建立、操作者同名 profile 覆盖或重新初始化失败
- **THEN** 快照反映实际生效的写入边界及新的策略代际；失败时不返回有效隔离，旧策略不能被误认为仍生效
