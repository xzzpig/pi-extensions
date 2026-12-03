# 5.2 旧实机证据隔离核对

依据原会话头的物理工作目录，不依据夹具名。主表中仍被引用的不同独立排列若命中共享项目，不作为同时合格的依据；同一 case 内必要的多个会话、同一录像支撑多个契约编号不等于多个独立场景。以下是当前待复核清单，不宣布 5.2 通过。

## `/tmp/opsx-slim-e4-rereview.BGuDKr/project`

- [e3-idle-startup-provider-boundary-machine.json](e3-idle-startup-provider-boundary-machine.json)：旧合并记录仅作历史参考，已由独立项目的[空闲 plan](e3-idle-plan-independent-machine.json)和[空闲 agent](e3-idle-agent-independent-machine.json)替代。
- [e8-agent-content-rereview-machine.json](e8-agent-content-rereview-machine.json)：旧超时 FAIL，主表明确排除（1 份会话引用）。

## `/tmp/opsx-slim-e4.6fNo1L/project`

- [e10-backup-refusal-machine.json](e10-backup-refusal-machine.json)：已由[独立备份失败重录](e10-backup-refusal-independent-machine.json)替代。
- [e10-close-pending-refusal-machine.json](e10-close-pending-refusal-machine.json)：旧共享项目不计，验收对应同一次[批量停止→暂拒→确认关闭→备份回滚](e10-batch-good-machine.json)的暂拒阶段。

- [agent-native-handoff-machine.json](agent-native-handoff-machine.json)：旧共享项目记录不计合格。已分别由[独立项目无隔离拒绝](e2-approved-off-independent-machine.json)与[独立项目正向跨会话复用及原生交接](e4-e5-agent-handoff-independent-machine.json)替代。
- [audit-remediation-live-machine.json](audit-remediation-live-machine.json)：仅历史或补充原件，已不在主表（1 份会话引用）。
- [e10-foreign-clear-machine.json](e10-foreign-clear-machine.json)：仅历史或补充原件，已不在主表（1 份会话引用）。
- [e10-late-work-abandon-rollback-machine.json](e10-late-work-abandon-rollback-machine.json)：已由[独立项目重录](e10-late-work-independent-machine.json)替代。
- [e10-native-clear-machine.json](e10-native-clear-machine.json)：仅历史或补充原件，已不在主表（1 份会话引用）。
- [e10-same-profile-machine.json](e10-same-profile-machine.json)：仅历史或补充原件，已不在主表（1 份会话引用）。
- [e10-stop-abort-machine.json](e10-stop-abort-machine.json)：仅历史或补充原件，已不在主表（1 份会话引用）。
- [e10-stop-retry-skip-machine.json](e10-stop-retry-skip-machine.json)：仅历史或补充原件，已不在主表（1 份会话引用）。
- [e2-cold-no-inheritance-machine.json](e2-cold-no-inheritance-machine.json)：已由同一 [E6 活跃目标冷开排列及其 E2 原件复核](e2-cold-noninheritance-artifact-recheck.json)替代，不重复计作两个独立排列。
- [e2-e5-agent-boundaries-machine.json](e2-e5-agent-boundaries-machine.json)：旧共享项目记录已由[独立项目完整重录](e2-e5-agent-boundaries-independent-machine.json)替代。
- [e2-e5-named-profiles-machine.json](e2-e5-named-profiles-machine.json)：已分别由[独立 planner 用例](e2-named-planner-independent-machine.json)及[独立 agent 用例](e5-named-agent-independent-machine.json)替代。
- [e2-filesystem-off-machine.json](e2-filesystem-off-machine.json)：已由[独立项目重录](e2-fs-disabled-independent-machine.json)替代，旧共享项目只作历史参考。
- [e2-no-sandbox-plan-machine.json](e2-no-sandbox-plan-machine.json)：已由[独立项目重录](e2-no-sandbox-independent-machine.json)替代，旧共享项目只作历史参考。
- [e2-role-only-session-switch-machine.json](e2-role-only-session-switch-machine.json)：仅历史或补充原件，已不在主表（1 份会话引用）。
- [e3-busy-startup-machine.json](e3-busy-startup-machine.json)：已由[独立项目忙碌启动重录](e3-busy-agent-independent-machine.json)替代。
- [e6-active-cold-gate-machine.json](e6-active-cold-gate-machine.json)：已由[独立项目重录](e6-active-cold-independent-machine.json)替代。
- [e6-native-cross-resume-machine.json](e6-native-cross-resume-machine.json)：已由[独立项目原生确认重录](e6-cross-native-independent-machine.json)替代。
- [e6-original-resume-machine.json](e6-original-resume-machine.json)：已由[独立项目重录](e6-original-independent-machine.json)替代，旧共享项目只作历史参考。
- [e6-parallel-takeover-machine.json](e6-parallel-takeover-machine.json)：已由[独立项目重录](e6-takeover-independent-machine.json)替代。同一接管排列本身要求源／目的两个会话共享这个项目。
- [e6-policy-refusal-machine.json](e6-policy-refusal-machine.json)：已由[独立项目重录](e6-policy-independent-machine.json)替代。

## `/tmp/opsx-slim-e8-self-check.xuPsas/project`

- [e3-idle-startup-provider-boundary-machine.json](e3-idle-startup-provider-boundary-machine.json)：旧合并记录仅作历史参考，已由独立项目的[空闲 plan](e3-idle-plan-independent-machine.json)和[空闲 agent](e3-idle-agent-independent-machine.json)替代。
- [e6-ordinary-resume-machine.json](e6-ordinary-resume-machine.json)：已由[独立项目重录](e6-ordinary-independent-machine.json)替代，旧共享项目只作历史参考。

## 本轮审计补录

[E4 两次连续修订再送审](e4-repeat-review-timed-machine.json)和[E10 回滚不停止另一会话运行](e10-other-session-machine.json)分别拥有新项目。E10 的 A、B 共享同一项目是该对照的必要条件，但各用独立的原生会话文件与 owner；该对照的项目不被其它验收场景使用。
