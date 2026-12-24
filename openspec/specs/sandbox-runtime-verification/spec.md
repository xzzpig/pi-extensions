# sandbox-runtime-verification Specification

## Purpose

让本地全包检查在受限环境中保留所有可执行的沙箱运行时测试，并让操作者能够区分环境导致的覆盖缺口和软件故障，保持严格发布验证的含义不变。

## Requirements

### Requirement: 本地显式入口

全包检查 SHALL 仅允许本地 `--pack --check-all --local-sandbox-checks` 启用分层。

#### Scenario: 本地开启

- **WHEN** 操作者使用该组合
- **THEN** 仅替换 sandbox-runtime 的 test 步骤，保留构建、类型检查、其他包、打包及启动检查

#### Scenario: 禁止降级

- **WHEN** CI、发布或非全包打包模式收到该参数
- **THEN** 命令在执行检查或发布前拒绝并非零退出

#### Scenario: 默认严格

- **WHEN** 未提供新参数或直接运行包测试
- **THEN** 不启用本地能力豁免，原有失败仍导致失败

### Requirement: 按实际依赖选择

分层检查 SHALL 记录 Bun 版本并实测嵌套能力、监听器、工具和临时 HOME。公网步骤按 `sandbox-runtime-local-offline-policy` 固定省略，不探测公网；其余验证只能因已证实的前提缺失而省略。

#### Scenario: 嵌套可用而监听器忙

- **WHEN** 双层 bubblewrap 成功但独立监听器探针返回 EBUSY
- **THEN** 仅因此省略必须接收真实监听事件的用例，继续其余可执行检查

#### Scenario: 复合探针只作诊断

- **WHEN** 双层探针因网络命名空间失败但无网络 PID 嵌套可用
- **THEN** 仍运行无网络隔离用例，不增加组合探针，前提缺失证据不足时照跑

#### Scenario: 父代理隧道成功

- **WHEN** 回环父代理以有效的非 200 的 2xx 响应建立 CONNECT 隧道
- **THEN** 执行本地隧道验证并继续要求本地代理返回 200

#### Scenario: 公网与本地路径分开

- **WHEN** 用例同时包含公网 HTTP、CONNECT 或 SSH 步骤与本地代理或配置检查
- **THEN** 不探测外部端口或出口，记录省略的公网部分，继续执行所有具备本地前提的检查

#### Scenario: 离线叠加本地代理故障

- **WHEN** 外部成功步骤不可用但拒绝阶段发生连接失败、空响应或 502
- **THEN** 检查失败，不以未收到成功内容代替明确的策略拒绝

#### Scenario: 共享初始化缺少前提

- **WHEN** 缺少 socat 或无法建立私有 /proc
- **THEN** 不执行依赖该前提的初始化及关联清理，逐项报告缺口并运行同文件独立用例

#### Scenario: 证据不足

- **WHEN** 探针自身异常或只有版本、平台或失败输出提示受限
- **THEN** 不得据此跳过，探针异常或测试失败须使检查失败

### Requirement: 环境适配而非豁免

本地执行器 SHALL 隔离 HOME、SSH 测试配置及 control-fd 进程，支持 NixOS 的执行依赖，不得扩大外层权限。

#### Scenario: 只读用户目录与非标准路径

- **WHEN** 用户 HOME 不可写且执行依赖位于 Nix store
- **THEN** 使用含非空 .bashrc 的临时 HOME 并提供测试执行所需路径，仍验证允许与拒绝边界，结束后清理且不写真实 HOME

#### Scenario: 组合运行与 SSH 配置

- **WHEN** 运行控制描述符及 SSH 用例
- **THEN** control-fd 独立运行，保留 SSH 配置及 ControlMaster 约束，描述符错误、超时或夹具配置错误不能算环境跳过

### Requirement: 覆盖报告与退出状态

本地检查 SHALL 明示环境缺失、受影响用例及原因和数量，与原生跳过分开，并保留失败优先级。

#### Scenario: 受限成功

- **WHEN** 发生环境跳过且所有其余门禁通过
- **THEN** 退出零，最终摘要明确为环境受限的部分验证，不称完整通过

#### Scenario: 无新增跳过

- **WHEN** 所有检查成功且没有环境跳过或公网策略省略
- **THEN** 报告环境跳过为零并正常成功

#### Scenario: 同时有失败

- **WHEN** 存在环境跳过且任一支持的断言、子进程或后续门禁失败
- **THEN** 保留缺口信息并非零退出，不把崩溃、未知错误或失败重分类为跳过
