# Fork Changelog

Release history for `@xzzpig/pi-btw`; version headings refer only to this fork.
Upstream history: [CHANGELOG.md](./CHANGELOG.md).
Current upstream baseline (not a claim about older releases): [v0.11.0 / f9e113cbe19b](https://github.com/dbachelder/pi-btw/tree/f9e113cbe19bff3dc632c19ec4b9d6ff6b9adef9).

Historical entries below were migrated from the repository's existing changelogs; missing dates and historical baselines have not been invented.

## [0.13.0] - 2026-12-18

### Upstream sync

- Adopt [v0.11.0](https://github.com/dbachelder/pi-btw/tree/f9e113cbe19bff3dc632c19ec4b9d6ff6b9adef9). Use Alt+h for in-place height changes, preserving the draft and transcript. Invalid configured focus, width or height lists warn and disable the toggle instead of restoring defaults. Conflicts favor focus, then width, then height. Shared transcript folding stays independent.

## [0.12.0] - 2026-12-17

### Upstream sync

- Adopt [pi-btw 0.10.1](https://github.com/dbachelder/pi-btw/tree/fc34d9222aaf2c1dbd2c198ba6566024e72448d2): provider extensions, `/btw:copy`, `/btw:compact`, IME positioning and folding controls.
- Keep thread-local native thinking and provider interactions. Plain fallback output previews five wrapped rows and is capped at 2,000 lines or 50 KB. Focused overlays use Pi's normalized wheel delta.

## 0.11.2

### Changed

- **Synced upstream `v0.8.0` → `v0.8.1`**: `/btw` and its variants no longer
  hold the main editor while the main agent is idle (TUI commands now return as
  soon as the BTW turn starts), and the BTW child prompt no longer repeats the
  working directory. Preserved the fork's shared pi-components transcript
  renderer, contextual boundary marker, mouse behavior and independent package
  identity. Fork-only test harnesses now settle detached BTW turns before
  asserting overlays.

### Upstream provenance

- Upstream v0.8.0: [source 2bf85893c375](https://github.com/dbachelder/pi-btw/tree/2bf85893c3755a09e987ce23468757d82bc20e16); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/a35b18d44c4a1f574a001c9777e97913432c4af8/subtrees/pi-btw.json).
- Upstream v0.8.1: [source 374465f0a2bd](https://github.com/dbachelder/pi-btw/tree/374465f0a2bd3df502c4f981405e61567d92046b); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/0d42c7f516b6b773c900c79ec964761bbe0accb2/subtrees/pi-btw.json).

## 0.11.1 — 2026-11-01

### 修复与改进

- 使用 pi-components 0.5.0 的可选有状态展示器，保留真实思考流式状态、完成折叠、逐块点击与本地可配置 Ctrl+T；关闭重开和缩放保留展开选择。
- 接入只读工具显示提供者与子会话公开 renderer 解析链；同名子会话 renderer 逐字段优先，next() 基线保持为子会话自身定义。
- 修复消息分段、缓存失效、renderer 故障隔离及 SSH 本地预览边界，不扩大工具执行权限；原生 Markdown 表格仍按可用宽度降级。

## 0.11.0

### Changed

- **Synced upstream `v0.7.1` → `v0.8.0`**, adding in-modal BTW command
  completion, opt-in SSH workspaces with read-only ask mode, and workspace
  labels. Contextual sessions also strip parent tool declarations from seeded
  system messages to prevent unknown-tool errors on Pi 1.1.
- Retained the fork's shared pi-components transcript renderer, contextual
  boundary prompt, mouse behavior, and independent package identity. The new
  upstream completion tests use the fork's transcript-renderer callbacks.

### Upstream provenance

- Upstream v0.7.1: [source d0d1ba5404b6](https://github.com/dbachelder/pi-btw/tree/d0d1ba5404b66058c501ed3e286733660df56aa9); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/7ecf2299f09844d1730e6b86af8d791a6453e899/subtrees/pi-btw.json).
- Upstream v0.8.0: [source 2bf85893c375](https://github.com/dbachelder/pi-btw/tree/2bf85893c3755a09e987ce23468757d82bc20e16); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/a35b18d44c4a1f574a001c9777e97913432c4af8/subtrees/pi-btw.json).

## 0.10.0

### Changed

- **Synced upstream `v0.6.1` → `v0.7.1`**, adopting the opt-in headless
  extension tools for `/btw`, `/side`, and `/btw:tangent` (btw.json extension
  allowlists, separate BTW cache for remote sources, child-lifecycle
  startup/shutdown) and the child capability-claims fix. The pi-components
  transcript migration and outcome threading were re-applied onto the new
  session-options shape (`builtinTools`/`noTools`, the four-argument
  `createBtwResourceLoader`), keeping the `[BTW SESSION BOUNDARY]` marker and
  the model-runtime sharing spreads.
- Peer dependencies follow the workspace Pi 1.0.0 baseline (`>=1.0.0 <2`),
  devDependencies moved to the pnpm catalog; the upstream `package-lock.json`
  resurrection was deleted again per the standing knownDebt.

### Upstream provenance

- Upstream v0.6.1: [source cf71cdee7d43](https://github.com/dbachelder/pi-btw/tree/cf71cdee7d43551d569cb990f95b020dc401a293); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/fa6b7d22109bcf9071ed75c0ac01d7d499d6503c/subtrees/pi-btw.json).
- Upstream v0.7.1: [source d0d1ba5404b6](https://github.com/dbachelder/pi-btw/tree/d0d1ba5404b66058c501ed3e286733660df56aa9); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/7ecf2299f09844d1730e6b86af8d791a6453e899/subtrees/pi-btw.json).

## 0.8.1

### Changed

- **Conflict-surface refactor, no behavior change.** Fork-only cleanup of `extensions/btw.ts`: dead `removeTranscriptTurn` import removed, in-code SAFETY annotations removed. The transcript overlay now caches rendered lines per state-mutation version and width, so streaming frames no longer re-run the full markdown render of the whole thread (output is unchanged).
- The npm package no longer ships the deregistered `skills/` directory, and the stale `package-lock.json` (pinned to an old `@xzzpig/pi-components`, unparseable with `catalog:` devDependencies) was deleted; this pnpm monorepo never reads it.

## 0.8.0

### Changed

- **Synced upstream `v0.4.1` → `v0.5.0`**, adopting the new features: `Alt+w`
  full-width overlay toggle, abort-first Escape while streaming, configurable
  `PI_BTW_FOCUS_KEYS` focus shortcuts, Markdown rendering in the overlay,
  custom-provider support in BTW sub-sessions, subscription/keyless model
  auth, mouse-scroll preservation across TUI modes, overlay double-close
  fix, RPC-host note surfacing, and the bundled `btw` skill in the npm
  package. Turn endings now record an outcome (`completed`/`aborted`/
  `failed`).
- **The fork keeps its pi-components migration on top of the upstream
  rewrite.** Upstream's own overlay transcript builder
  (`buildOverlayTranscript` + per-entry helpers) is not adopted; rendering
  stays on `@xzzpig/pi-components`'s shared `renderTranscriptLines` (already
  markdown-aware via Pi's native components). The new outcome semantics were
  added as an optional `outcome` field on turn-boundary entries in
  `@xzzpig/pi-components` (`TranscriptTurnOutcome`, `finishTurn` third
  parameter) so aborted/failed turns render and are counted consistently
  with upstream.

### Upstream provenance

- Upstream v0.4.1: [source 4f8581027069](https://github.com/dbachelder/pi-btw/tree/4f858102706910ee9d520a9666832f3103631b61); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/8921511fe4899f0a0ce2997abe52135c8e3a6cb2/subtrees/pi-btw.json).
- Upstream v0.5.0: [source 1b599b2234d8](https://github.com/dbachelder/pi-btw/tree/1b599b2234d8c83002dfb2986bea021167712cfe); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/9aea4eef84c30f5c049acd6b688f309bb4d14abc/subtrees/pi-btw.json).

## 0.7.1

### Changed

- Removed the unused BTW skill registration from the published package.
- Corrected npm installation instructions to use `npm:@xzzpig/pi-btw`.

### Fixed

- **Prevented contextual BTW sessions from resuming main-session work.** Each
  new contextual BTW child session now inserts one internal
  `[BTW SESSION BOUNDARY]` instruction after inherited main-session context and
  before the BTW conversation. The marker is not rendered in the overlay or
  included in inject/summarize handoffs; tangent sessions do not receive it and
  follow-up turns do not duplicate it.

## 0.7.0

### Changed

- **Migrated to the shared builder API.** The hand-written transcript state
  machine (~200 lines: `appendTranscriptEntry`, `ensureTranscriptTurn`,
  `finishTranscriptTurn`, `removeTranscriptTurn`, `findLatestTranscriptEntry`
  and the upsert helpers) was removed in favor of `@xzzpig/pi-components`'s
  public builder exports (`appendEntry`, `ensureTurn`, `finishTurn`,
  `findLatestEntry`, `ensureToolCall`, `upsertText`, `upsertToolResult`,
  `removeTranscriptTurn`, `hasStreamingTranscriptEntry`); entry/state types
  now alias the library's `TranscriptEntry`/`TranscriptState`. Behavior is
  equivalent (58/58 tests match the pre-migration baseline).
- `@xzzpig/pi-components` is declared via `bundledDependencies` (stays
  private, never published to npm) and bumped to 0.3.0, which also stops
  tool-call backgrounds being reset to the dark theme in the main session
  after opening a thread (the shared theme is probed, never re-initialized).

## 0.6.0

### Changed

- **Native tool call rendering.** BTW threads now render tool calls through
  Pi's native `ToolExecutionComponent` (bundled
  `@xzzpig/pi-components@0.2.0`) instead of a summarized badge/preview row.
  Built-in tools keep their main-transcript output; output stays collapsed by
  default, matching the main transcript.
- Transcript entries store raw provider `args` and structured tool results;
  component instances are pruned together with their entries when turns are
  removed or history is trimmed.
- The bundled `@xzzpig/pi-components` now ships its runtime as TypeScript
  source, so the overlay shares the host's core-package module instances in
  every load layout. Prototype patches from other plugins (pi-starline's
  user-message rail, pi-tool-display's message box) now apply to BTW threads
  when extensions are mixed from local paths and npm installs.

### Fixed

- The overlay attaches its live TUI to the tool component registry
  (`attachTui`), so streaming tool output repaints while a command is still
  running instead of appearing only after completion.

## 0.5.2

### Fixed

- **Pi package dependency bundling.** BTW now bundles compiled
  `@xzzpig/pi-components@0.1.1` into its tarball. The published manifest has
  no pnpm-only `workspace:*` protocol and Pi's npm installer no longer needs a
  separately installed shared package.

## 0.5.1

### Changed

- **Shared transcript runtime.** The BTW overlay now consumes
  `@xzzpig/pi-components` for its bounded session transcript and Pi-native
  transcript rendering. BTW retains ownership of its composer, side-thread
  lifecycle, focus controls, and its existing mouse-scroll behavior.

## 0.5.0

### Added

- **Overlay renders user/assistant messages with the main-window markdown
  pipeline.** The BTW popup now renders user and assistant messages through
  `@earendil-works/pi-coding-agent`'s `UserMessageComponent` /
  `AssistantMessageComponent` (with `getMarkdownTheme()`), so headings, fenced
  code blocks with syntax highlighting, lists, tables, and block quotes match
  the main session instead of leaking raw markdown source. Thinking blocks are
  rendered with the main-window thinking style. Tool-call/result rows stay
  textual.

### Changed

- **Raised peer dependency floor to `>=0.83.0 <1`** for
  `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and
  `@earendil-works/pi-tui`: the overlay now statically imports the main-window
  message components.

## 0.4.1

### Fixed

- **Fullscreen TUI mouse-mode conflict (scrolling broken after closing the BTW
  overlay).** In fullscreen (alt-screen) mode, `@earendil-works/pi-tui` owns
  terminal mouse-reporting modes (`?1000`/`?1006`/`?1002`/`?1004`) and enters
  them exactly once on start, never re-asserting them. The BTW overlay's
  constructor and `dispose()` wrote `?1000h ?1006h` / `?1000l ?1006l`
  unconditionally, so closing the overlay disabled the modes pi-tui relies on
  to parse wheel events and scroll the message view — leaving the transcript
  unscrollable for the rest of the session.

  The overlay now only opts in to mouse reporting when pi-tui is **not**
  managing it (`tui.mode !== "fullscreen"`), and `dispose()` only undoes the
  modes it actually enabled. In fullscreen mode pi-tui already forwards wheel
  events to a focused overlay, so the writes were unnecessary there anyway.
  `tui.mode` is read defensively so the code still compiles against pi-tui
  versions that predate the `mode` property.

- **Type-check against the catalog-pinned pi-coding-agent SDK.** The upstream
  `btw.ts` referenced APIs that the monorepo's catalog-pinned
  `@earendil-works/pi-coding-agent@0.83.0` / `pi-tui@0.83.0` no longer (or not
  yet) expose, so `pnpm --filter @xzzpig/pi-btw run typecheck` failed on a clean
  import. Resolved the drift without changing runtime behavior:
  - `createBtwResourceLoader` now implements the two `ResourceLoader` members
    added by 0.83.0 — `getSystemPromptSource()` (returns `undefined`) and
    `getAppendSystemPromptSources()` (returns `[]`) — so the inline BTW system
    prompt still flows via `getSystemPrompt()`/`getAppendSystemPrompt()`.
  - `createAgentSession({ modelRegistry: ctx.modelRegistry as
    AgentSession["modelRegistry"] })` referenced a non-existent type/option in
    both call sites; it is redundant because BTW resolves auth up front via
    `ctx.modelRegistry.getApiKeyAndHeaders(model)` and the SDK builds its own
    model runtime. The option is no longer forwarded.
  - Updated the sub-session creation test to assert the option is not passed.

### Fork metadata

- Initial fork of upstream `dbachelder/pi-btw` at tag `v0.4.1`
  (commit `4f858102706910ee9d520a9666832f3103631b61`), imported via
  `git subtree add --squash`.
- npm package name renamed from `pi-btw` to `@xzzpig/pi-btw` per the monorepo
  fork convention.

### Upstream provenance

- Upstream v0.4.1: [source 4f8581027069](https://github.com/dbachelder/pi-btw/tree/4f858102706910ee9d520a9666832f3103631b61); [recorded sync metadata](https://github.com/xzzpig/pi-extensions/blob/8921511fe4899f0a0ce2997abe52135c8e3a6cb2/subtrees/pi-btw.json).
