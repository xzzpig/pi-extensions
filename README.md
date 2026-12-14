# pi-extensions

A monorepo of independently installable [Pi](https://pi.dev/) coding agent
extensions. Every package under `packages/pi-*` can be installed on its own —
install only what you need.

> [!IMPORTANT]
> Pi extensions run with your full user permissions. Review an extension
> before installing it from any third party.

## Available packages

Packages can be installed from npm after a release, or from a local checkout
while developing changes.

| Package                                                           | What it does                                                                                                                                                                                                                                                                                                     | Install                                       |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| [`@xzzpig/pi-permission-system`](./packages/pi-permission-system) | Permission enforcement for the Pi coding agent; local fork of `@gotgenes/pi-permission-system` with configurable wrapper flooring.                                                                                                                                                                               | `pi install npm:@xzzpig/pi-permission-system` |
| [`@xzzpig/pi-notify`](./packages/pi-notify)                       | Cross-device notifications for Pi: OSC terminal notifications, ntfy push channels, semantic Pi events, and Herdr blocked-state integration.                                                                                                                                                                      | `pi install npm:@xzzpig/pi-notify`            |
| [`@xzzpig/pi-components`](./packages/pi-components)               | Internal shared transcript primitives for BTW and goal-x: bounded event capture, Pi-native message rendering, tool results, and a scroll viewport.                                                                                                                                                               | Bundled with consumers                        |
| [`@xzzpig/pi-tool-display`](./packages/pi-tool-display)           | OpenCode-style compact tool rendering and edit/write diff visualization; local fork of `MasuRii/pi-tool-display` with a tail-style live preview for running bash commands.                                                                                                                                       | `pi install npm:@xzzpig/pi-tool-display`      |
| [`@xzzpig/pi-goal-x`](./packages/pi-goal-x)                       | Durable goal mode with tasks, auto-continue, and independent completion audit; local fork of `tmonk/pi-goal-x` with a TUI-overlay guard so Esc in other extensions' overlays never pauses the goal.                                                                                                              | `pi install npm:@xzzpig/pi-goal-x`            |
| [`@xzzpig/pi-btw`](./packages/pi-btw)                             | Parallel side conversations in a focused `/btw` overlay; local fork of `dbachelder/pi-btw` that avoids clobbering pi-tui's mouse-reporting modes in fullscreen TUI (which broke message scrolling after closing the overlay).                                                                                    | `pi install npm:@xzzpig/pi-btw`               |
| [`@xzzpig/pi-starline`](./packages/pi-starline)                   | Starship-inspired statusline and Opencode-style editor chrome; local fork of `Andy8647/pi-starline` that runs git probes with `--no-optional-locks` so the statusline never churns `.git/index.lock`.                                                                                                            | `pi install npm:@xzzpig/pi-starline`          |
| [`@xzzpig/pi-context-cap`](./packages/pi-context-cap)             | Mid-turn context budget enforcement with model whitelist config and a session toggle; local fork of `lukeramsden/pi-context-cap` that compacts inside long tool loops instead of riding the model window.                                                                                                        | `pi install npm:@xzzpig/pi-context-cap`       |
| [`@xzzpig/pi-vibeguard`](./packages/pi-vibeguard)                 | Sensitive-string redaction before LLM requests with session-stable placeholders; local fork of `aizigao/pi-vibeguard` that adds `/vibeguard:list` and `/vibeguard:stats` viewers for the placeholder mapping table.                                                                                              | `pi install npm:@xzzpig/pi-vibeguard`         |
| [`@xzzpig/pi-sentinel`](./packages/pi-sentinel)                   | Declarative natural-language sentinel audits on Pi events: side-loop LLM rules that gate tool calls (blocking) or inject findings (background), with five triggers, a structured verdict protocol, session-level config, and `/sentinel:list`, `/sentinel:fleet`, `/sentinel:test`, `/sentinel:configure`.       | `pi install npm:@xzzpig/pi-sentinel`          |
| [`@xzzpig/pi-openspec-x`](./packages/pi-openspec-x)               | OpenSpec workflow skeletons and a unified `/opsx:flow` command for sandboxed exploration, independent plan review, and direct or delegated implementation with Goal-X.                                                                                                                                           | `pi install npm:@xzzpig/pi-openspec-x`        |
| [`@xzzpig/pi-group-collapse`](./packages/pi-group-collapse)       | Fold a settled turn's tools, thinking, and selected special messages into one-line summaries after the turn truly settles; abnormal turns stay visible and are folded by the next normal turn. Restore with a click or `/group-collapse expand`.                                                                 | `pi install npm:@xzzpig/pi-group-collapse`    |
| [`@xzzpig/pi-tidy`](./packages/pi-tidy)                           | Polished transcript chrome for Pi: framed user messages and final replies, error deduplication, hex swatches, and code-block copy controls; local fork of `Andy8647/pi-tidy` whose defaults leave tool framing, turn folding, grouping, split diffs, bash highlighting and background-job rows to other plugins. | `pi install npm:@xzzpig/pi-tidy`              |
| [`@xzzpig/pi-sessions`](./packages/pi-sessions)                   | Browse, search, resume, archive and delete sessions and their subagent trees; local fork of `Sion10032/pi-sessions` that opens the picker before loading, lists archived sessions from per-session sidecar metadata, and searches message bodies only when asked.                                                | `pi install npm:@xzzpig/pi-sessions`          |

## Install an extension

Install published packages:

```bash
pi install npm:@xzzpig/pi-permission-system
pi install npm:@xzzpig/pi-notify
pi install npm:@xzzpig/pi-tool-display
pi install npm:@xzzpig/pi-sentinel
pi install npm:@xzzpig/pi-openspec-x
```

For local development from a checkout:

```bash
# Install a package permanently
pi install ./packages/pi-permission-system

# Or try it for a single session without installing
pi -e ./packages/pi-permission-system/src/index.ts
```

To load the notify extension from a Git checkout during local development, use a resource filter:

```json
{
  "packages": [
    {
      "source": "git:github.com/xzzpig/pi-extensions@main",
      "extensions": ["packages/pi-notify/extensions/index.ts"]
    }
  ]
}
```

See the [Pi packages documentation](https://pi.dev/docs/packages) for all
install options.

## Development

[`AGENTS.md`](AGENTS.md) is the orientation for developers and AI agents
working on this repository; the project skills in
[`.agents/skills/`](./.agents/skills) are the normative workflow documentation.

## Publishing

Public plugins can be published automatically on pushes to `main` using npm
Trusted Publishing (OIDC), without a stored npm publishing token. Versions,
CHANGELOGs and `versions.json` remain manually managed. Uploads are disabled
until the repository variable `NPM_AUTO_PUBLISH` is explicitly set to `true`.
See [automatic publishing](./docs/automatic-publishing.md) for one-time setup,
local verification, first-release review and recovery instructions.
