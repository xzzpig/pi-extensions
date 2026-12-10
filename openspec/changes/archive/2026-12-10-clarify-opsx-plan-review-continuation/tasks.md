# Tasks

## 1. 模型可见的规划与续审指引

- [x] 1.1 更新 `src/plan-flow.ts` 的规划模式消息，说明当前版本没有有效独立 `OKAY` 就不能启动 `/opsx:flow implement`，即使审查通过也要由用户显式启动；在 `test/plan-flow.test.ts` 验证模型可见文本保留只规划、不实现的边界。
- [x] 1.2 更新 `src/plan-review-tool.ts` 的最终工具文本，给正式 `ITERATE`、`REJECT` 追加明确区分于审查意见的续审指引，包括同回合调用 `opsx_review_spec`（`kind="review"`）、硬门禁和可停下的具体阻塞；在 `test/native-plan-review.test.ts` 检查两种非 `OKAY` 的文本、原生裁决及问题清单均被正确交付，并验证 `OKAY`、`gap` 和没有可信终态的路径不加该指引。

## 2. 集成验证

- [x] 2.1 从仓库根运行 `pnpm --filter @xzzpig/pi-openspec-x test` 和 `pnpm --filter @xzzpig/pi-openspec-x run typecheck`，确认规划消息、工具返回和现有实现准入回归全部通过；核对未新增自动续轮、后台重派或准入变更。
