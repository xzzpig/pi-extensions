# Changelog

All notable changes to the `@xzzpig/sandbox-runtime` fork are documented here.
This fork tracks [`carderne/sandbox-runtime`](https://github.com/carderne/sandbox-runtime)
(itself derived from Anthropic's sandbox-runtime) via git subtree; entries below
describe only fork-specific deviations from upstream.

## 0.1.4

- 同步 [carderne/sandbox-runtime 0.0.82](https://github.com/carderne/sandbox-runtime/tree/396a6fbe49c5c474ccc1ca5bdcd1cc261159f5dc)，修复 Linux 写入重绑定顺序和符号链接目录读取限制。
- macOS 保留根目录判断，读取规则同路径允许优先，更具体的字面路径及 glob 拒绝仍生效。

## 0.1.3

### 修复

- 新增显式 `filesystem.allowDevices` 白名单：校验规范设备节点、符号链接组件、节点类型及有效 deny 冲突，在最小 `/dev` 之后逐项 `--dev-bind`；拒绝整个目录、通配符、缺失节点及非 Linux 非空请求。
- 普通文件/网络规则关闭时仍保留设备隔离；设备规则独立生效并在执行时复验。配置优先级与 deny 组装保留在 fork-only helper，manager 仅转交参数。
- 增加设备校验、配置解析与 bubblewrap 回归测试；真实 KVM/TUN、Pi 同会话和安装包验收由 pi-sandbox 的 fork-only 测试脚本覆盖。详见 `FORK-DEVICES.md`。

## 0.1.2

### Changed

- Documented the retained upstream `tsconfig.test.json` as a manual diagnostic only (`FORK-NOTES.md`): no script or gate invokes it, its 67 test-only type errors are pre-existing upstream, and the package source typecheck stays green. The file itself is unchanged.

- Removed the unread `FsWriteRestrictionConfig.cwd?` field from the public write-restriction type. It had no producer or reader (its comment pointed at the mandatory-deny subsystem upstream deleted in v0.0.78); embedders that set it were not observed anywhere in the repo.
- Subtree notes now describe the actual fork surface (`network.disabled`, containment fixes, `pathEntryLstatExists`) instead of the retired `protectNonexistentFiles` capability.

## 0.1.0

### Changed

- **Synced upstream `v0.0.77` → `v0.0.79`**: cross-sandbox process signals
  (`allowProcessSignals`, macOS only) and upstream's removal of built-in
  mandatory file write denies (#30).
- **Accepted the removal of the mandatory-deny subsystem.** The fork drops
  `filesystem.protectNonexistentFiles`, `filesystem.denyMandatoryCwdFiles`,
  `DANGEROUS_FILES`, ripgrep scanning and the three obsolete fork-only tests.
  `pathEntryLstatExists` stays (fork-only `fork-filesystem.ts` plus the root
  re-export) because pi-sandbox still needs its lstat semantics for
  user-configured `denyWrite` paths. Preserved `network.disabled`, the
  `closeAllConnections` cast, the pinned TypeScript 5.6.3, the control-fd
  process helper and the `@xzzpig` package identity.

## 0.0.75

### Changed

- Synced upstream `v0.0.76` → `v0.0.77`: recognize Android/Termux as Linux and
  disable Nagle on the sandbox network proxy and bridge sockets.
- Preserved the fork's per-command cwd, `network.disabled`, and
  `protectNonexistentFiles` policy seams and mechanically regenerated the
  package lock with the upstream dependency graph.

## 0.0.74

### Changed

- Fixed embedded-session filesystem policy when the host and session cwd differ: glob patterns keep their syntax while becoming session-relative, and both string/argv runtime wrappers scope Linux scans and macOS mandatory deny rules to the explicit per-command cwd without process-wide chdir.
- Synced upstream `v0.0.72` → `v0.0.76`: dedicated `/tmp/agents` setup, private `/proc` dependency diagnostics, and complete `denyMandatoryCwdFiles` plumbing through `wrapWithSandbox`.
- Kept native `network.disabled` precedence and `protectNonexistentFiles`. The mandatory-CWD switch composes with the fork's nonexistent-path filter without dropping explicit `denyWrite` rules.
- Preserved the upstream npm lock dependency graph; only the two root name/version pairs follow the independently versioned fork.

## 0.0.73

### Changed

- **Conflict-surface refactor, no behavior change.** `pathEntryLstatExists` is now exported (also re-exported from the package root) for the pi-sandbox fork, whose duplicate `pathEntryExists` was removed; the network-disabled precedence logic consolidated into fork-only `src/sandbox/fork-network.ts` (`isNetworkDisabled`); the protectNonexistentFiles tests moved from `test/sandbox/mandatory-deny-paths.test.ts` (byte-identical to upstream again) to fork-only `test/sandbox/protect-nonexistent-files.test.ts`.

## 0.0.72

### Changed

- **Synced to upstream `v0.0.72`** (from `v0.0.70`), which bundles two upstream
  releases: `feat: add independent sandbox manager instances (#20)` — separate
  `createSandboxManager()` sessions with their own policy and proxies, a reworked
  proxy/lifecycle core in `sandbox-manager.ts`, a Windows `srt-win` installer and
  proxy-port-range pass, plus new `manager-instances` / `winsrt` / `proxy-env-vars`
  coverage — and `fix: reject sandbox commands when the network proxy is unavailable
(#19)`. The fork's `network.disabled` and `filesystem.protectNonexistentFiles`
  behavior is re-applied on top of the refactor and is unchanged.
- `wrapWithSandbox()` now fails closed when network restriction is requested but no
  proxy is running (upstream #19): a per-call `network` block that omits `disabled`
  after a session initialized with `network.disabled: true` now throws
  `Sandbox network proxy is not initialized` instead of silently emitting a
  hard-blocked command. Toggle network enforcement with `reset()` + `initialize()`.
  Callers that pass no per-call `network` block (e.g. pi-sandbox) are unaffected.

## 0.0.71

### Added

- **`network.disabled` switch.** Setting `disabled: true` on the network config
  turns off all network policy enforcement while leaving filesystem and
  credential-env restrictions untouched: no network rules are emitted, no local
  mux/HTTP/SOCKS proxy or Linux bridge is started, macOS seatbelt profiles emit
  `(allow network*)`, and Linux bwrap commands skip `--unshare-net` so sandboxed
  processes share the host network namespace. Wrap paths compute the flag with
  the same per-call override precedence as `filesystem.disabled` (a per-call
  network block owns its `disabled` key outright). Note that toggling network
  enforcement back on for a running session requires `reset()` +
  `initialize()`: a proxy skipped at initialization time cannot be adopted by a
  later wrap-time override.

## 0.0.70 (fork baseline)

### Changed

- Renamed `protectNonexistentDangerousFiles` to `protectNonexistentFiles`
  (default `true`): when `false`, bwrap no longer mounts read-only placeholders
  over not-yet-existing dangerous files, so no temporary dotfiles are
  materialized in allowed write paths during command execution; existing files
  and dangling symlinks stay fully protected.
- Published locally as `@xzzpig/sandbox-runtime` (upstream package name kept
  out of npm).
