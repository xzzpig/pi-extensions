# Spec Delta

## ADDED Requirements

### Requirement: 宿主契约检查隔离 Schema 数据目录

host-peer 检查 SHALL 为每次运行的子进程显式设置独立临时 `XDG_DATA_HOME`，随本次临时环境清理。检查期间 MUST NOT 在调用者的 OpenSpec 数据目录创建、替换或遗留 Schema 入口。

#### Scenario: 调用者指定或未指定数据目录

- **WHEN** 调用者设置了 `XDG_DATA_HOME` 或依赖默认用户目录，启动宿主测试或宿主类型检查
- **THEN** 子进程启动时使用本次独有的临时数据目录，不使用上述任一用户目录；正常返回或子进程失败后临时环境一并清理，用户入口保持原状

### Requirement: 用户级派生 Schema 冲突诊断

新建变更时，若用户级 `opsx-spec-driven` 入口被非当前 OPSX 管理的对象占用，OPSX MUST 在原创建前确认中显示入口路径和对象类型。符号链接还须显示目标路径及可判定的目标状态。诊断 MUST NOT 扩大入口管理范围或新增清理操作。

#### Scenario: 旧测试目录已经删除

- **WHEN** 外部入口是指向已删除的 host-peer 临时缓存的符号链接
- **THEN** 提示显示入口路径、链接目标并明确目标不存在；不删除或替换链接，取消时不创建变更

#### Scenario: 外部链接指向现存对象

- **WHEN** 外部符号链接的目标仍存在
- **THEN** 提示显示入口和目标路径并明确目标存在；仅在明确继续后才沿用原 Schema 与受控 `requirements.md`，链接和目标不变

#### Scenario: 入口为实际文件或目录

- **WHEN** 外部入口是普通文件或实际目录而非符号链接
- **THEN** 提示显示入口路径并分别标明文件或目录，不显示虚构的链接目标，保留原对象和原确认选择
