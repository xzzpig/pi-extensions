# 验证与录制演示

## 自动化回归

`pi-openspec-x` 普通套件 28 文件、326 项；固定 Pi 1.5.2 宿主套件 4 文件、103 项；普通与宿主类型检查均通过。本次补规格和录制未修改生产源码或测试。当前工具已上报时的卡片文案由 `test/native-plan-review.test.ts` 的 `Running read` 断言覆盖；本次录制的卡片实际显示 `Reviewing`，具体工具调用可在 Fleet 中看到。

## 真实 Pi TUI

在独立项目 `/tmp/pi-e2e-opsx-review-progress-1796806634/project` 用 Pi 1.5.2、`axonhub/hy4-flash` 启动本地 Sandbox、Subagents 和 OPSX。原始录制及证据保留在 `/tmp/pi-e2e-opsx-review-progress-1796806634/recordings/run-qw1jVU/`，不提交录制或会话文件。

```bash
asciinema play --idle-time-limit 2 --pause-on-markers /tmp/pi-e2e-opsx-review-progress-1796806634/recordings/run-qw1jVU/chapters.cast
```

| 录制位置 | 实际画面                                         |
| -------- | ------------------------------------------------ |
| 2:17     | 收起的工具卡片显示 change、审查状态和耗时        |
| 2:19     | 按 `Ctrl+O`，卡片展示最近输出                    |
| 2:20     | 从原生状态栏进入 Fleet，查看前台审查员的原生记录 |
| 3:06     | 回主界面确认原工具调用返回 `ITERATE`             |
| 3:38     | 通过 `/subagents-fleet` 查看同一已结束运行       |

独立视觉回放命中五处标记，Pi、录制和回放退出码均为 `0`。父会话仅有一次 `kind=review`，其工具结果（条目 `adf41390`）、项目裁决和原生前台 transcript 均对应运行 `d7291b6e-a41d-4a24-bf15-3a5a7218f5c9`。演示前的缺口分析是另一运行，不写正式裁决。规划工件哈希均未改变，临时模型凭据已清理。

原始 `session.cast` SHA-256：`c66539b29652af138af5eec23dea2b5ba49408a751ff74a032962d2f9cbc3131`。章节副本仅增加回放标记，未改动原始录制；`machine.json` 记录会话、裁决及 transcript 校验和。
