# @xzzpig/pi-agent-role

Session roles for the interactive Pi session.

Pi already lets a subagent run under a named sandbox profile
(`@xzzpig/pi-sandbox`) and a named permission profile
(`@xzzpig/pi-permission-system`), selected from its agent definition. This
extension brings the same idea to the session you are sitting in: adopt an agent
or pick a profile by hand, and the session's sandbox and permission policy follow.

## Install

```bash
pi install npm:@xzzpig/pi-agent-role
```

## Commands

| Command                      | What it does                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/role`                      | Open a picker of every discoverable agent (including agents other extensions register at runtime) and adopt one. Each row shows the profiles that agent declares. |
| `/role <agent>`              | Adopt `<agent>` directly, by name or alias.                                                                                                                       |
| `/role none`                 | Clear the agent role.                                                                                                                                             |
| `/sandbox-profile`           | Pick one of the global sandbox profiles, or `none` to clear it.                                                                                                   |
| `/sandbox-profile <name>`    | Select a sandbox profile directly.                                                                                                                                |
| `/permission-profile`        | Pick one of the global permission profiles, or `none` to clear it.                                                                                                |
| `/permission-profile <name>` | Select a permission profile directly.                                                                                                                             |

Pickers navigate with `↑`/`↓` or `j`/`k`, confirm with `Enter`, and cancel with
`Esc`/`Ctrl+C`. The current selection is marked with `●`.

## Footer pills and click actions

Every TUI publishes three independent status entries through `ctx.ui.setStatus()`,
whether or not Starline is installed. Each entry carries only a category icon and
the selected name, falling back to `none` when nothing is selected:

| Key               | Icon | Shows                                  |
| ----------------- | ---- | -------------------------------------- |
| `role`            | 👤   | Adopted agent name, or `none`          |
| `role-sandbox`    | 🛡️   | Selected sandbox profile, or `none`    |
| `role-permission` | 🔑   | Selected permission profile, or `none` |

With no agent adopted, all three entries are shown. With an agent, each profile
is hidden only while it matches the agent declaration. For example, a temporary
OPSX sandbox override appears beside the agent and disappears on restoration.
The two profile commands change only their own channel, not the agent identity
or the other profile.

In the TUI, role reads `SandboxService.getProfile()` on startup and on
`pi-sandbox:profile-changed:v1`. It requests the permission selection via
`pi-permission-system:profile-request:v1` and listens for
`pi-permission-system:profile-changed:v1`. Events are scoped by `sessionId`.
The permission system also checks for changes before agent starts. Older
providers without events cannot announce external changes; the permission
fallback reads `PI_SUBAGENT_PERMISSION_PROFILE`. After every Sandbox selection attempt (including rollback) the service is re-read. Opening any picker refreshes
the selection; an open picker updates its summary and current marker without moving the cursor. Permission follows the provider even if it still uses a cached agent after Role clears the identity. Runtime updates never change role overrides or apply policy.

Profile names indicate selections, not proof of enforcement. A disabled sandbox
can still record a profile. Application errors and warnings remain notifications.

The three keys are independent of `pi-sandbox`'s native `sandbox` status key.
`pi-agent-role` never hides or changes that native status, and never edits your
Starline configuration.

### Click actions

When Starline's optional v1 pill API is available in a TUI session,
`pi-agent-role` automatically registers a click action for each of the three keys
during `session_start`; no Starline command mapping is needed. Clicking a pill
opens the existing no-argument picker directly:

| Pill key          | Opens                        |
| ----------------- | ---------------------------- |
| `role`            | `/role` picker               |
| `role-sandbox`    | `/sandbox-profile` picker    |
| `role-permission` | `/permission-profile` picker |

There is no intermediate menu. The click itself does not change the selection;
confirm, cancel, clear (`none`), and unavailable notices behave exactly like the
commands. The same actions are reachable from Starline's keyboard entry
(`/starline role`, `/starline role-sandbox`, `/starline role-permission`).
Actions are registered again for each session and unregistered before a new
session starts and on `session_shutdown`. They stay callable even while their
status entry is withdrawn (for example the two profile keys after an agent is
adopted).

Registered actions take precedence over `extensionStatuses.commands` for the same
key under Starline's rules, so an existing `role` click mapping is superseded by
the registered action.

Without Starline, or when the pill API lookup, registration, or unregistration
fails, the three status entries and all slash commands still work; only click
enhancement is skipped.

### Starline layout and hiding the native sandbox pill

The default Starline `pill.segments` includes `extensionStatus`, which expands to
every published status, so the three entries appear automatically. If you keep a
custom `pill.segments` whitelist containing only specific `extensionStatus:<key>`
entries, add the ones you want (`extensionStatus:role`,
`extensionStatus:role-sandbox`, `extensionStatus:role-permission`); new keys are
not shown by an explicit whitelist until added. The `/starline` **Pills** tab can
place individual keys without editing the file.

To hide only `pi-sandbox`'s long native status, set its placement to `off` in
`~/.pi/agent/starline.json`:

```json
{
  "extensionStatuses": {
    "placements": {
      "sandbox": "off"
    }
  }
}
```

or switch the `sandbox` row to `off` in `/starline`'s **Extension segments** tab.
That only hides the native `sandbox` key; the new `role-sandbox` pill and its
click action are unaffected and remain visible and clickable. Starline layout
rules still apply: segment order, terminal width, fonts, and overflow can shorten
or drop pills; this extension does not bypass Starline's layout or auto-hide the
native status.

## How a role is applied

A role is a name and nothing else — no policy is copied anywhere. Each system
resolves the name itself, through the contract it already has:

| Channel                          | Used for                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session `active_agent` entry     | The agent identity `pi-permission-system` resolves agent-scoped rules and the agent's own `permission:` / `permission-profile:` frontmatter from. |
| `PI_SUBAGENT_PERMISSION_PROFILE` | The explicit permission profile, which that package reads on every decision.                                                                      |
| `SandboxService.setProfile()`    | The sandbox profile, resolved by `pi-sandbox` against its global registry.                                                                        |

Precedence is **explicit selection > agent declaration > nothing**: the profile
you picked by hand wins, otherwise the agent's own declaration applies. Adopting
an agent is a full re-dress, so explicit profile overrides are dropped at that
point — pick the agent first, then narrow with a profile if you want to.

Every problem is reported: a profile that could not be applied, a sandbox that is
disabled (the profile is recorded but no isolation is active), or a sandbox
installed without the extension available. Nothing fails silently.

## Session scope and trust

- A role is **session-scoped**: nothing is written to settings or configuration
  files, and a restart starts from no role. A stale `active_agent` identity left
  in the session file is cleared on the next start.
- Profile registries stay **global and operator-owned**: a project cannot define,
  replace, or remove a profile name, so selecting one never grants access the
  global configuration does not already describe.
- Adopting an agent that comes from the project (a project agent file or a
  project-scoped override) requires a trusted project. Selecting a profile by
  hand is not gated — the names available are the operator's.
- Subagents are unaffected: a child runs under the agent identity its launcher
  gave it, never under this session's role.

## Dependencies

Both integrations are optional, and each reports what is missing instead of
failing to load:

| Package                | Used for                                                             |
| ---------------------- | -------------------------------------------------------------------- |
| `@xzzpig/pi-subagents` | Listing agents (including ones other extensions register at runtime) |
| `@xzzpig/pi-sandbox`   | Applying the session sandbox profile through its `SandboxService`    |

`@xzzpig/pi-permission-system` is not a dependency either: this extension reads
that package's global configuration file to list the available names, and hands
the selected name over through the session `active_agent` entry and the profile
environment key. Turning that hand-over into effective rules is its own job.

`@xzzpig/pi-starline` is optional too and is not imported: the extension looks
for its v1 pill API on `globalThis` during TUI `session_start` and registers the
three click actions when present. Without Starline, or if the API is missing or
throws, the status pills and commands continue to work and only click
enhancement is skipped.

Pair this package with builds that already speak those contracts:

| Package                | Minimum | Contract this extension uses                          |
| ---------------------- | ------- | ----------------------------------------------------- |
| `pi-subagents`         | 0.13.0  | The `./agents` export (`discoverAgentsWithRuntime`)   |
| `pi-sandbox`           | 0.6.0   | `SandboxService` (`getSandboxService` / `setProfile`) |
| `pi-permission-system` | 0.7.0   | Agent-scoped `permission-profile:` resolution         |
