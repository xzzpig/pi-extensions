# 1.1：Sandbox 公开能力探针

在隔离的临时项目、agent home 和会话中，使用 Pi 1.5.2 SDK、仓库中的 `pi-sandbox` 扩展和真实 Sandbox 运行时。模型为本地脚本化 provider；读写由注册的原生 Bash 实际执行，无远程请求。授权探针通过原生 `/sandbox-allow` 权限组件发送 `s` 键，由原生处理器更新权限；使用 SDK 的最小 UI 适配器，不作为 3.1 的 TUI 录制。

| 夹具工作区父目录 | Profile 规则                                | 读取 | 实际写入         |
| ---------------- | ------------------------------------------- | ---- | ---------------- |
| `/tmp`           | `allowWrite: []`                            | 成功 | 被拒，文件未创建 |
| `/tmp/agents`    | `allowWrite: []`，没有会话授权              | 成功 | 成功，文件已创建 |
| `/tmp/agents`    | 空白名单，另加 `denyWrite: ["/tmp/agents"]` | 成功 | 被拒，文件未创建 |

三个夹具的公开快照都显示文件系统隔离已生效，且实际允许项都含 `/tmp/agents`。底层默认写入路径并非配置白名单；第三行的硬拒绝不能用作可授权默认边界，否则会覆盖匹配的原生授权。

独立授权夹具中，普通配置允许项出现在 `sandbox_status.filesystem.allowWrite`，而 `sessionGrants.writePaths` 为空。切换到窄策略后该普通允许项消失；通过原生权限组件选择「仅本会话」后，该项重新出现在有效写入快照，且释放并重进窄策略后仍有效。`sandbox_status` 是可选模型工具（`enableAccessRequestTool`），不是始终可用的策略服务接口；`getPolicySnapshot()` 只返回合并后的写入边界，不标注允许项来源，也不提供读取和网络边界。

归属反例：拥有一条会话授权后，两次对同一路径再次授权、以及一次重新选择当前同名 profile，均使快照 `generation` 增加 2；两组前后快照的其他字段相同。不能以代际差、profile 名与写入边界区分这两类操作。源码对应 `packages/pi-sandbox/src/extension.ts` 的 `setProfile` / `applyChoice`，以及 `packages/pi-sandbox/src/fork-policy-snapshot.ts` 的快照接口。

原契约不能由该公开接口直接兑现。用户已确认修订：保留 `/tmp/agents` 的原生 Bash 写入规则，允许同名用户 profile 覆盖并采用按名恢复，不做逐字段比较或修改 Sandbox。探针验证了修订后所需的现有能力；结果见 `sandbox-capability.json`。
