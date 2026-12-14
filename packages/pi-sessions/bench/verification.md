# 验证记录

基线：上游 `5f49f02df6aa4fc99d3828e9adea6429b11b3251`；两侧解析的 Pi SDK 均为 1.4.0。运行环境为 Linux，目录、metadata、JSONL 与 Full 能力探测均通过。单次结果见 [benchmark-results.json](./benchmark-results.json)；其中 SDK 路径已替换为工作区相对标识。

以下是单次运行而非统计基准；耗时为毫秒，内存为本进程两次采样的 MiB 差值（可能受 GC 影响为负），不保证普遍性能提升。first-batch 是首次非空 progress，不是实际渲染时间。归档 sidecar 行为 fork-only，基线没有可比阶段。

| scope   | 阶段              | 实现     | 筛选   | 首批 ms | 完成 ms | heap Δ MiB | RSS Δ MiB | Full 正文字节 |
| ------- | ----------------- | -------- | ------ | ------: | ------: | ---------: | --------: | ------------: |
| current | first-batch       | baseline | all    |   22.93 |   52.33 |     -10.97 |      2.75 |             — |
| current | first-batch       | fork     | all    |   14.67 |   20.49 |       1.05 |      0.12 |             — |
| current | complete          | baseline | all    |    4.37 |    8.96 |       0.93 |      0.00 |             — |
| current | complete          | fork     | all    |    5.96 |    9.45 |       0.93 |      0.25 |             — |
| current | repeat            | baseline | all    |    2.57 |    5.94 |       0.84 |      0.12 |             — |
| current | repeat            | fork     | all    |    1.81 |    6.13 |       0.58 |      0.00 |             — |
| current | active-projection | fork     | active |    5.90 |    6.14 |       0.46 |      0.25 |             — |
| current | archive-sidecar   | fork     | all    |    4.41 |    6.94 |       1.26 |      0.00 |             — |
| current | archive-migrate   | fork     | all    |    4.55 |   16.16 |       2.00 |      1.38 |             — |
| current | full-text         | fork     | active |    4.30 |    4.52 |       1.02 |      1.38 |          1455 |
| current | full-text         | fork     | all    |    5.38 |   16.34 |       2.86 |      3.12 |          3016 |
| all     | first-batch       | baseline | all    |    4.15 |   13.87 |       1.62 |      1.88 |             — |
| all     | first-batch       | fork     | all    |    6.00 |   13.24 |     -25.36 |     -2.37 |             — |
| all     | complete          | baseline | all    |    3.05 |    8.64 |       1.65 |      0.12 |             — |
| all     | complete          | fork     | all    |    2.84 |    9.97 |       1.64 |      0.25 |             — |
| all     | repeat            | baseline | all    |    3.30 |   13.04 |       1.65 |      0.38 |             — |
| all     | repeat            | fork     | all    |    0.98 |    6.88 |       1.13 |      0.00 |             — |
| all     | active-projection | fork     | active |    2.83 |    7.15 |       0.79 |      0.75 |             — |
| all     | archive-sidecar   | fork     | all    |    5.55 |   15.34 |       2.16 |      2.12 |             — |
| all     | archive-migrate   | fork     | all    |    3.35 |   23.93 |       3.48 |      3.38 |             — |
| all     | full-text         | fork     | active |    2.69 |    6.28 |       1.75 |      1.75 |          2540 |
| all     | full-text         | fork     | all    |    4.29 |   27.83 |     -21.36 |     -2.05 |          5268 |

## 验证与维护记录

- 包测试 612 项、固定 SDK 1.4.0 oracle 测试 18 项、发布脚本测试 61 项通过；另已验证类型检查、格式、OpenSpec、fork 差异审计及候选包打包。运行结果与时间随环境变化，可重新执行相关命令。
- 本地独立完成审计已通过。`evidence/implementation-chronology.json` 保留真实实施顺序；2.6a–2.6b 的历史顺序例外依据当前共用前置检查及回归测试评估，不改写原始记录。
- 实际 Pi 交互验证使用隔离的临时目录与合成会话，录屏留在临时目录，不纳入 Git 或 npm 包。该项不替代自动化测试。
- 用户确认的边界见 [FORK.md](../FORK.md)：嵌套 JSONL 别名与伴生目录重叠的风险，以及保留上游恢复时按 UUID 后缀清理 pending 的行为。

## 复现

在仓库根目录运行 `pnpm --filter @xzzpig/pi-sessions run bench`。脚本通过 `scripts/setup-baseline.sh` 检查并准备固定上游基线，两侧使用相同的 SDK 1.4.0；如宿主缺少安全 Full 读取能力，脚本验证显式拒绝而不虚报性能。基准结果仅为一次测量，不代表所有设备或数据集的性能。
