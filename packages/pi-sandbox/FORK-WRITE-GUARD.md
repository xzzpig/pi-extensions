# 会话级临时拒写

SandboxService 的 denyWriteTemporarily 接受绝对路径并返回异步释放函数；拒写只叠加在当前配置上，不切换策略或开启沙箱。使用方应核对实际策略快照。相同路径的多个持有者分别释放。
