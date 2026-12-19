# Tasks

## 1. 宿主进程隔离

- [x] 1.1 在 `packages/pi-openspec-x/scripts/host-peer-contracts.mjs` 创建每次运行专用的临时数据目录，覆盖共享子进程环境中的 `XDG_DATA_HOME`。检查两个模式均在启动前覆盖、父环境不变且目录处于原有 finally 清理范围。
- [x] 1.2 用符合脚本基线的 Pi 1.5.2 宿主（必要时设置 `OPSX_TEST_SDK_ENTRY`），临时 HOME 下分别设置和取消调用者 `XDG_DATA_HOME`，运行包内 `test:host-peer` 与 `typecheck:host-peer`。使用一次性 Node 预加载探针在 vitest/tsc 入口记录数据目录，确认各次独立、位于各自临时根下；检查正常结束及受控子进程非零退出后目录已清理，调用者预置入口不变、空目录不新增入口。缺少匹配宿主时报告阻塞，不放宽版本检查。

## 2. 用户级冲突诊断

- [x] 2.1 在 `packages/pi-openspec-x/src/requirements-schema.ts` 的外部用户入口拒绝分支按设计补充诊断。用临时项目及独立 Agent、XDG 目录调用 `prepareSchema`，分别放置外部测试断链、有效相对链接、文件、目录和循环链接；核对入口、类型、链接目标和存在性（循环为未知），确认各对象未被改动。
- [x] 2.2 核对 `packages/pi-openspec-x/src/plan-create.ts` 原确认分支透传诊断，取消不创建、继续沿用原 Schema 和受控需求文件。复用第 1 组隔离方式运行包内 `test:host-peer` 覆盖已有创建流程，并运行包内 `pnpm exec vitest run test/requirements-schema.test.ts` 验证托管入口更新、复用和外部目录保护不变。
