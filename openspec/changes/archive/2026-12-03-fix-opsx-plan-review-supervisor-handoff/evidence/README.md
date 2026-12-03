# 验收证据

## 当前方案：Goal-X 式只读答复子会话

- `live-side-session-machine.json` 与 `assert-live-side-session.py`：真实隔离 Pi 1.5.2 TUI，`axonhub/hy4-flash`。操作者先在独立回合确定默认保留期为 30 天；审查员询问这个既有决定，仅有提交答复工具的独立子会话代为传达，没有打开 OPSX 专用答复框。原工具调用 `chatcmpl-tool-a5497a576f94ae2e` 等到同一原生运行 `602173f2-0c79-4791-96fa-d78c4bdffd4a` 的结构化 `ITERATE`，并核对唯一现存裁决文件与终态及答复归属一致。等待期间没有新增用户或主模型消息，也未重派；工件哈希保持不变。Pi、录制器、独立终端回放与凭据扫描均退出 0；回放在 73.717 秒显示原生答复通知、134.302 秒显示裁决。TUI 收据统计的是最终文件，而非写次数；实际发布次数由下述固定宿主回归证明。
- `side-session-gates.json`：最终源码的普通套件 28 文件 / 308 项，固定宿主 4 文件 / 89 项，普通与固定宿主两段类型检查、声明构建与打包均退出 0。打包包含答复模块和公开声明，共 50 项，无测试或凭据文件。固定宿主用生产工具、真实 pi-subagents 路由和确定性 provider 复验提问后的 `OKAY` / `ITERATE` 与无提问场景各只原子发布一次，且写入内容匹配运行及版本。需要新决定、取消、审查中改版时全裁决目录没有任何发布（不只检查旧版本）。宿主还尝试从答复子会话调用未注册的 `read` 读取未送审文件，确认工具调用被拒绝、内容未进入子会话。没有伪造委托终态或替换记录实现。
- 原始录制、会话及回放只保留本机，不添加到暂存区。通过 `python3 openspec/changes/fix-opsx-plan-review-supervisor-handoff/evidence/assert-live-side-session.py /tmp/pi-e2e-opsx-side-review-1796237613` 可复核机器收据。最终版本的前两次补录分别因审查员收到答复后遭遇 DNS 错误、审查员未提问，未计入此路径的证据；两次录制保留在 `/tmp/pi-e2e-opsx-side-review-1796237131/recordings/run-2ee6Da/session.cast` 和 `/tmp/pi-e2e-opsx-side-review-1796237388/recordings/run-aVwwiS/session.cast`。临时 agent 凭据已移除。

```sh
asciinema play /tmp/pi-e2e-opsx-side-review-1796237613/recordings/run-jZjo4U/session.cast
```
