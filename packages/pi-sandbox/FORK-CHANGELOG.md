# Fork Changelog

Release history for `@xzzpig/pi-sandbox`; version headings refer only to this fork.
Upstream does not provide CHANGELOG.md at the recorded baseline.
Current upstream baseline (not a claim about older releases): [0.9.0 / feba36f26efe](https://github.com/carderne/pi-sandbox/tree/feba36f26efe10f8a8d5817572d79ccc206c3320).

Historical entries below were migrated from the repository's existing changelogs; missing dates and historical baselines have not been invented.

## [0.10.1] - 2026-12-21

- Notify Pi event listeners when a session publishes its sandbox service or settles any profile selection (including rollback) via `pi-sandbox:profile-changed:v1`.

## [0.10.0] - 2026-12-17

### Upstream sync

- Adopt [pi-sandbox 0.9.0](https://github.com/carderne/pi-sandbox/tree/feba36f26efe10f8a8d5817572d79ccc206c3320): check read access on edits, skip redundant queued approvals, report blocked prompts and support select dialogs in non-TUI hosts with UI.
- Bundle sandbox-runtime 0.1.4 with Linux mount-order and symlink fixes and macOS read-rule fixes.

### Upgrade notes

- Requires Pi and pi-tui 1.5.2 or newer in the 1.x series. Named profiles still hard-deny matching reads and edits; ordinary reads use specificity, allowing ties.
- Review allow and deny patterns: `*.key` is recursive, `dir/*.key` matches one level only; use `dir/**/*.key` for descendants. Session-relative `?` and `[]` runtime paths remain anchored to the session directory.

## [0.9.5] - 2026-12-15

### Fork changes

- Add `SandboxService.denyWriteTemporarily()` for session-local protection of a literal absolute path. The restriction composes with the selected profile, leaves saved permissions untouched, and lasts until the last holder releases it or the session ends.

## [0.9.4] - 2026-12-03

- Expose a versioned, read-only snapshot of the effective filesystem policy, active isolation, selected profile and policy generation for cooperating extensions.
- Keep shutdown cleanup independent from initialization status so a failed policy refresh does not leave resources behind.

## 0.9.3

### 修复

- 修复 Linux 沙箱无法显式透传 KVM 等额外设备的问题（#1）：新增可选 `filesystem.allowDevices`，仅接受明确设备节点，默认不开放额外设备；全局与明确受信项目配置可授权，未知/未受信项目不能授权。
- 设备列表贯通 profile 继承、替换、清空及会话服务；保留其他隔离，拒绝有效 deny 冲突、非法路径、链接及缺失节点。非 Linux 非空请求和初始化失败保持失败关闭，不退回普通 bash。
- 内嵌 `@xzzpig/sandbox-runtime@0.1.3`；声明内嵌 apply-seccomp 的可执行文件权限，避免安装包内权限丢失导致执行失败。
- 设备策略与初始化失败处理放在 fork-only helper，上游仅保留最小接入；补充真实 Pi/KVM、同会话撤销恢复、KVM/TUN 并发及安装包验证。配置示例与安全边界见 `FORK-DEVICE-E2E.md`。

## 0.9.2

### Changed

- **Conflict-surface refactor, no behavior change.** The profile launch path (startup acknowledgement file, startup diagnostics, one-shot profile warnings, trust resolution, failure recording) now lives in fork-only `src/fork-profile-startup.ts`, and the sandboxed-bash write-denial orchestration (violation-monitor attribution, `denyWrite` filtering, permission prompt, single retry per path) in fork-only `src/fork-bash-denial.ts`; `src/extension.ts` keeps the state accessors and one call each (1151 → 995 lines).
- Refreshed the bundled `@xzzpig/sandbox-runtime` (`0.1.2`): the unread `FsWriteRestrictionConfig.cwd?` field is gone and the subtree notes no longer describe the retired `protectNonexistentFiles` capability. No behavior change; the sandbox write-denial path is unchanged.

## 0.9.1

### Fixed

- **A `denyWrite` path was silently unenforced when `allowWrite` contained
  `/`.** The bundled `sandbox-runtime` spelled path containment as
  `target.startsWith(allowed + '/')`, which builds `'//'` for a root write
  path, so no absolute path ever matched: the deny was judged "already
  read-only from `--ro-bind / /`", its `--ro-bind` mask was skipped, and the
  writable root bind stayed. The same hole dropped the read-rule re-emit on
  macOS when `allowWithinDeny` named `/`.

  Continuation now goes through a root-aware `isAtOrUnder` helper at the four
  deny/allow seams (Linux symlink allowance, the missing-deny-path ancestor
  check, the existing-deny-path check, and the macOS read-rule re-emit),
  aligned with Anthropic's upstream fix (`@anthropic-ai/sandbox-runtime`
  0.0.77 on Linux, 0.0.80 on macOS) rather than the `path.relative` variant
  proposed in the fork-side pull request. The bundled runtime is now 0.1.1;
  `subtrees/sandbox-runtime.json` records the seam and its drop condition.

## 0.9.0

### Changed

- **Synced upstream `v0.7.3` → `v0.8.1`**: opt-in cross-sandbox process signals
  (`allowProcessSignals`, macOS only) and the `sandbox-runtime` v0.0.79 baseline.
- **Accepted upstream's removal of built-in mandatory file write denies.**
  Upstream sandbox-runtime v0.0.78 (#30) deleted the automatic protection of
  `.bashrc` / `.gitconfig` / `.mcp.json` and the ripgrep scan that implemented
  it. The fork therefore drops `filesystem.protectNonexistentFiles` and
  `filesystem.denyMandatoryCwdFiles` from config types, profile merging,
  validation, docs and tests; existing local config keys are silently ignored.
  Write protection now comes solely from explicit `denyWrite` rules (the fork's
  defaults `.env`, `.env.*`, `*.pem`, `*.key` are unchanged). All other fork
  features — `network.disabled`, named profiles, project trust, tool-display
  decoration, write-denial diagnostics and per-command cwd normalization —
  remain.

### Upstream provenance

- Upstream v0.7.3: [source 6a0681e8dba4](https://github.com/carderne/pi-sandbox/tree/6a0681e8dba42e259607e146ff585178348931da); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/b04ba8d370c850531221fd5aca968a0e8a8410c8/subtrees/pi-sandbox.json).
- Upstream v0.8.1: [source f22dcd672ee3](https://github.com/carderne/pi-sandbox/tree/f22dcd672ee3ce16dc56999d0868ef6f76f49565); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/a7b9800188ef709e12217342336cf01ed585a08b/subtrees/pi-sandbox.json).
- sandbox-runtime upstream v0.0.79: [source b280dd6f47c6](https://github.com/carderne/sandbox-runtime/tree/b280dd6f47c65e906369d3e39b08e64bcc9eaaf8); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/a7b9800188ef709e12217342336cf01ed585a08b/subtrees/sandbox-runtime.json).

## 0.8.2

### Changed

- **Synced upstream `v0.7.2` → `v0.7.3`**: serialize cancellable
  permission widgets, clear session grants when disabling the sandbox, improve
  literal domain detection, add opt-in access tools, and recognize Android/Termux.
- Preserved profile-specific hard denials and effective configuration in the
  new access tools, along with the fork's write-denial diagnostics and guarded
  retries. Individual tool cancellation also dismisses pending permission
  prompts without granting access.

### Upstream provenance

- Upstream v0.7.2: [source 1391cdfac55f](https://github.com/carderne/pi-sandbox/tree/1391cdfac55f989116d8a26b8924906e017974f1); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/09189ff6d7ed78cc7080b01770baea8643a34ce9/subtrees/pi-sandbox.json).
- Upstream v0.7.3: [source 6a0681e8dba4](https://github.com/carderne/pi-sandbox/tree/6a0681e8dba42e259607e146ff585178348931da); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/b04ba8d370c850531221fd5aca968a0e8a8410c8/subtrees/pi-sandbox.json).

## 0.8.1

### Changed

- **Synced upstream `v0.7.1` → `v0.7.2`**: forward `allowAppleEvents` and
  retain both the literal and canonical filesystem paths, while preserving the
  fork's session-relative glob handling and profile restrictions.
- Retained the fork's Bash write-denial monitor, fallback diagnostics, user
  permission prompts, and retry guard despite upstream removing its separate
  Bash write-failure handling. Recognized errors may have other causes and an
  allowed retry may repeat earlier side effects; these trade-offs are documented.

### Upstream provenance

- Upstream v0.7.1: [source ad8c63c18eec](https://github.com/carderne/pi-sandbox/tree/ad8c63c18eec7c70e3a91653758bd19eb1ae484c); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/9c7a6bcbb6aafc7225c0d67bce7328e256806e24/subtrees/pi-sandbox.json).
- Upstream v0.7.2: [source 1391cdfac55f](https://github.com/carderne/pi-sandbox/tree/1391cdfac55f989116d8a26b8924906e017974f1); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/09189ff6d7ed78cc7080b01770baea8643a34ce9/subtrees/pi-sandbox.json).

## 0.8.0

### Changed

- Fixed embedded-session filesystem policy when the host and session cwd differ: glob patterns keep their syntax while becoming session-relative, and both string/argv runtime wrappers scope Linux scans and macOS mandatory deny rules to the explicit per-command cwd without process-wide chdir.
- Synced upstream `v0.6.8` → `v0.7.1`: project trust, JSONC config reads and safe persistence, session-relative bash/settings/filesystem rules, shell command prefixes, credential forwarding, Linux write-glob warnings, SSH-agent socket opt-in, and `denyMandatoryCwdFiles` forwarding.
- Kept the fork runtime's native `network.disabled` switch and domain-prompt guard. Profile changes still recreate a missing proxy when network restrictions become active; disabled profiles now suppress macOS SSH proxy injection even when a previous profile left a live SOCKS proxy.
- Profile configuration reads reuse upstream JSONC parsing and apply project trust even when no profile is selected. Live profile selection follows the session working directory.
- Kept `protectNonexistentFiles`, profile hard denials, tool-display integration, and fork packaging behavior.

### Upstream provenance

- Upstream v0.6.8: [source 31fa50606896](https://github.com/carderne/pi-sandbox/tree/31fa5060689624467c1aeace2664ce91784522ff); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/3744ed09b2ba78e93c627e1cce8a04ec00d4222d/subtrees/pi-sandbox.json).
- Upstream v0.7.1: [source ad8c63c18eec](https://github.com/carderne/pi-sandbox/tree/ad8c63c18eec7c70e3a91653758bd19eb1ae484c); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/9c7a6bcbb6aafc7225c0d67bce7328e256806e24/subtrees/pi-sandbox.json).

## 0.7.0

### Changed

- **Project configuration may now define sandbox profiles** (OpenSpec change
  `add-project-scoped-profiles`). Previously a `profiles` key in a project's
  `.pi/sandbox.json` rejected the whole project config with "Project sandbox
  configuration ... must not define profiles"; now a trusted project's registry
  joins profile resolution, a same-named global and trusted-project profile
  merge (allow arrays replaced, deny arrays unioned so a global hard denial can
  never be weakened, sensitive relaxations still clamped), and a project-only
  name resolves when the project is trusted. An untrusted project's registry is
  ignored with an "N sandbox profile(s) not applied (project is not trusted)"
  warning that never changes the process exit code; selecting a project-only
  profile name on an untrusted project still fails closed with a trust error.
  `listGlobalSandboxProfiles` reports the merged global + trusted-project view.

## 0.6.3

### Changed

- **Conflict-surface refactor, no behavior change.** The write-denial attribution block moved to fork-only `src/write-denial.ts`; the sandbox-profile layer moved to fork-only `src/profile-config.ts` (`src/config.ts` is byte-identical to upstream again apart from fork type fields); the denyWrite existence check now reuses `pathEntryLstatExists` from `@xzzpig/sandbox-runtime` instead of a local copy; fork tests moved out of the upstream test files into `test/profiles-config.test.ts`, `test/write-denial.test.ts` and `test/policy-fork.test.ts`; `packageManager` aligned with the monorepo's pnpm.

## 0.6.2

### Added

- **Sandbox write denials are now attributed to the sandbox instead of looking
  like filesystem failures** (openspec change `sandbox-write-denial-awareness`,
  capability `sandbox-write-denial-diagnostics`). On Linux, bwrap's read-only
  root mount makes blocked writes surface as the kernel's `EROFS: Read-only
  file system` error, which agents previously saw verbatim and misdiagnosed as
  a broken or read-only disk. Three progressive layers now handle this:
  - **Violation monitor (primary).** `initializeSandbox` enables the runtime's
    seccomp USER_NOTIF violation monitor on Linux; every blocked write-intent
    syscall is reported with its kernel-resolved path and correlated to the
    exact command via the new `onCompleted` callback of
    `createSandboxedBashOps` / `collectBlockedWritePaths`. On kernels without
    seccomp user notification (every WSL2 kernel returns `EBUSY` for
    `SECCOMP_FILTER_FLAG_NEW_LISTENER`, verified with a minimal probe) the
    monitor degrades silently, as upstream intends.
  - **Degraded output parsing.** When no violations are recorded, the blocked
    path is recovered from the command's own denial text
    (`extractDeniedWritePathFromOutput`: bash/sh redirection, zsh, dash, GNU
    coreutils, and Node `EROFS` shapes), plus upstream's existing
    `extractBlockedWritePath` for macOS. On WSL2 this is the active channel.
  - **Text fallback.** Output that names an OS denial without an identifiable
    path still gets a path-free attribution notice
    (`hasSandboxWriteDenialText`).
  All layers append an agent-facing notice via `sandboxWriteDenialNotice`
  stating that the error comes from the OS-level sandbox (not the filesystem)
  with the blocked paths and how to proceed, and reuse the existing
  interactive allow-and-retry flow (`resolveWritePermission` →
  `refreshSandbox` → re-run) when a promptable path is identified. e2e-verified
  behaviors: the headless notice, the TUI `📝 Write blocked` dialog, allow →
  auto-retry success, and Escape → "stays blocked" guidance that the agent
  follows (no unprompted retries).
- **Retry loop guard.** Allowing a not-yet-existing file's path cannot help on
  Linux (bwrap skips write binds for non-existent paths), which previously
  meant an allow → retry → fail loop. Each path is retried at most once per
  tool call; a repeated failure returns a notice explaining that the sandbox
  can only mount write access for existing paths and suggesting the parent
  directory (`allowedStillFailingPath`).
- `denyWrite` hits never prompt and are explained as explicit config denials;
  headless (no-UI) sessions get the attribution notice without prompts; the
  `!cmd` (user bash) output channel stays untouched.

### Changed

- `src/extension.ts` bash tool post-processing now also treats thrown failures
  as results when the message carries an OS denial (pi's bash tool throws on
  every nonzero exit with the output as the message — the upstream catch only
  matched macOS's `Operation not permitted`, so Linux denials bypassed all
  handling). Non-denial failures keep pi's native error behavior.

## 0.6.1

### Changed

- **Synced upstream 0.6.6 → 0.6.8**, adopting two upstream releases:
  `fix: preserve active proxy connections during permission updates (#83)` —
  session-level updates now hot-apply through `updateConfig()` (network rules
  apply immediately, new commands pick up filesystem rules when wrapped)
  instead of `reset()` + `initialize()`, so a permission or profile change no
  longer tears down the proxy mid-command — and `fix: isolate sandbox managers
  between agent sessions (#84)` — the extension owns one per-registration
  `createSandboxManager()` instead of the process-wide singleton, threaded
  through `initializeSandbox(manager, …)` / `updateSandboxConfig(manager, …)` /
  `createSandboxedBashOps(manager, …)`. The fork's session profile service,
  named profiles, `network.disabled`, and `protectNonexistentFiles` behavior
  are preserved on top of the manager-based architecture.
- **Domain checks now follow the runtime's live allowlist.** Upstream removed
  the `createNetworkAskCallback` capture because an init-time snapshot could
  re-allow a domain removed by a later update; the runtime now decides against
  its current allowlist. The fork's interactive `/sandbox-allow` prompt flow
  and profile fail-closed reporting are unchanged.

### Upstream provenance

- pi-sandbox upstream v0.6.6: [source d76ad64a4253](https://github.com/carderne/pi-sandbox/tree/d76ad64a42532f83639f934019aabdeb8c20f4fa); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/693b75456ea62b3d1edbbbba37fb78ba8aaeec72/subtrees/pi-sandbox.json).
- pi-sandbox upstream v0.6.8: [source 31fa50606896](https://github.com/carderne/pi-sandbox/tree/31fa5060689624467c1aeace2664ce91784522ff); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/3744ed09b2ba78e93c627e1cce8a04ec00d4222d/subtrees/pi-sandbox.json).

## 0.6.0

### Added

- **Session sandbox profile service.** The package publishes a session-scoped
  `SandboxService` (`getSandboxService(sessionId?)`, `registerSandboxService`)
  so an in-process extension can select, change, or clear the sandbox profile for
  the session it is running in — for example a session role picker. The service
  is registered at `session_start` and removed at `session_shutdown`; only the
  profile name crosses the boundary, and it is validated against the same global
  registry a child launch uses before any state changes. `listProfiles()`
  returns the global registry names, and `getProfile()` the current selection.
  Selecting a profile never switches the sandbox on: the selection is recorded,
  `setProfile` reports a warning that no isolation is active, and the sandbox
  toggle stays under user control. With the sandbox enabled the policy is
  reinitialized immediately, and a failed reinitialize leaves the session
  fail-closed instead of continuing under the previous policy. A rejected
  selection changes nothing: the previous profile stays in force. The package
  now declares `main`, `types`, and an `exports` map so `@xzzpig/pi-sandbox` and
  `@xzzpig/pi-sandbox/service` can be imported.

### Fixed

- **The status line now reports the policy actually in force.** Selecting,
  changing, or clearing a profile re-renders the footer from the effective
  configuration, so the write-path count and the profile suffix always describe
  the current policy instead of the one from session start (an empty
  `allowWrite` no longer keeps advertising the baseline's write paths).
- **`/sandbox` states the profile read rule correctly.** With a named profile
  selected the summary no longer claims `denyRead` is only a prompt default; it
  now says `denyRead` is enforced before the read tool can prompt, which is what
  the profile path does.

## 0.5.0

### Added

- **Named sandbox profiles for subagents.** The global `<agentDir>/sandbox.json`
  may define a `profiles` map whose entries a `pi-subagents` child selects by
  name from agent frontmatter (`sandbox: reviewer-strict`). A profile replaces
  `network.allowedDomains`, `filesystem.allowRead`, and
  `filesystem.allowWrite` so it can narrow a role, while
  `network.deniedDomains`, `filesystem.denyRead`, and `filesystem.denyWrite` are
  unioned so no profile or allow list can drop an inherited hard denial.
  `inheritGlobalConfig` (default `true`) keeps the ordinary global configuration
  as the profile's base; `false` starts from the built-in safe defaults instead.
  Project layers participate only after Pi marked the project trusted. A
  selected profile never disables the sandbox, network isolation, or filesystem
  isolation.
- **Profile-only hard-deny hardening.** `denyRead` is checked before the native
  `read` tool can prompt, malformed profile deny lists are rejected instead of
  being ignored, and a literal `denyWrite` path forces
  `protectNonexistentFiles` so Bash cannot create a hard-denied target before it
  exists. Ordinary (profile-free) configuration keeps its previous behavior.
- **Startup acknowledgement and failure diagnostics for the child launcher.** A
  profile child writes a bounded acknowledgement once its policy is active, and
  writes the failure reason (including the available profile names) to a
  diagnostics file the launcher reads back.

### Fixed

- **A headless child no longer fails profile startup over cosmetic UI.** The
  status footer is rendered only in TUI sessions, and a failing notification can
  no longer mark a working sandbox as failed — previously a print/json child
  (which never initializes a theme) blocked every sandboxed subagent.
- **Launch environment values are captured at registration.** The
  acknowledgement channel, project trust flag, and diagnostics path are read
  while the launcher's transient environment is active, instead of later in
  `session_start` after those keys were restored.
- **An in-process child no longer sets the host exit code** when its profile is
  blocked; only a standalone child process reports that failure through its exit
  status.

## 0.4.1

### Changed

- **Synced upstream 0.6.5 → 0.6.6.** Adopted upstream's bundled-seccomp
  helper exposure on Linux (`buildRuntimeConfig` gains a platform parameter
  and adds the runtime's `vendor/seccomp` directory to `allowRead`, resolved
  from `@xzzpig/sandbox-runtime`), the `sandboxUserShell: false` config that
  skips sandboxing of user shell (`!cmd`) input, the exec teardown fix that
  stops hangs after an agent subprocess daemonizes while holding stdio pipes
  (#76), and `allowPty` passthrough to the sandbox extension (#75). Fork
  features preserved: the `network.disabled` guard composes with upstream's
  `sandboxUserShell` early return in the `user_bash` handler, and
  `protectNonexistentFiles` lstat existence filtering is unchanged. Upstream
  tests are taken with the fork's denyWrite / protectNonexistentFiles /
  network.disabled tests re-appended.

### Upstream provenance

- pi-sandbox upstream v0.6.5: [source 07ccbe9542c8](https://github.com/carderne/pi-sandbox/tree/07ccbe9542c82f3cddd150aefefea19761d09933); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/76e8a08b7238d3df2ca72f0fbf64d28017ef0329/subtrees/pi-sandbox.json).
- pi-sandbox upstream v0.6.6: [source d76ad64a4253](https://github.com/carderne/pi-sandbox/tree/d76ad64a42532f83639f934019aabdeb8c20f4fa); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/693b75456ea62b3d1edbbbba37fb78ba8aaeec72/subtrees/pi-sandbox.json).

## 0.4.0

### Added

- **`network.disabled` switch.** Setting `"network": { "disabled": true }`
  in `sandbox.json` turns off every network restriction while keeping the
  filesystem sandbox fully active: no domain prompts for bash or `!cmd`, no
  OS-level network isolation (macOS seatbelt emits `(allow network*)`; Linux
  bwrap skips `--unshare-net`), no local proxy listeners, and
  `NODE_USE_ENV_PROXY` is no longer set. The status footer reports
  "network unrestricted" and `/sandbox` marks the configuration accordingly;
  the `allowedDomains: ["*"]` warning is suppressed as meaningless in this
  mode. Defaults to absent/false, preserving upstream behavior exactly.
  Requires `@xzzpig/sandbox-runtime` 0.0.71+ (its `network.disabled` support).

## 0.1.0

### Added

- **Optional pi-tool-display bash rendering integration.** After registering
  the sandboxed `bash` tool, the fork reaches pi-tool-display's decoration API
  through a guarded dynamic import of
  `pi-tool-display/tool-display-api-consumer` and decorates the tool with
  `{ kind: "bash", overrideExistingRenderers: true }` — pi-tool-display takes
  over rendering (spinner + elapsed time, configurable output modes) while the
  fork keeps full control of execution and permission handling. There is no
  hard dependency: when pi-tool-display is absent (import fails) or loads
  later (decoration queued and drained once the API is installed), the bash
  tool safely keeps pi's built-in default rendering and sandbox behavior is
  unchanged. The integration is documented in the README, including the
  coexistence requirement to keep `pi-tool-display`'s
  `registerToolOverrides.bash` set to `false` so pi-tool-display does not
  register its own (non-sandboxed) bash tool.

### Changed

- Initial fork of `carderne/pi-sandbox` v0.6.5, published as
  `@xzzpig/pi-sandbox`.

### Upstream provenance

- Upstream v0.6.5: [source 07ccbe9542c8](https://github.com/carderne/pi-sandbox/tree/07ccbe9542c82f3cddd150aefefea19761d09933); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/76e8a08b7238d3df2ca72f0fbf64d28017ef0329/subtrees/pi-sandbox.json).
