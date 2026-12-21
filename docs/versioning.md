# Plugin versioning

**Every later release on the same `X.Y` line must remain backward compatible.**
Apply this rule to all `@xzzpig/pi-*` plugins, including forks, at `0.x` and
`1.x` and beyond. This repository does **not** use standard SemVer bump rules.
**Ship compatible changes as Patch (Z), including new features.** Minor (Y)
requires a concrete break in a previously supported use. Never bump Y just to
signal a significant change or to be safe.

## Choose one version per package

Use the last published version of that package as the base. Check the release
history against npm when needed; a local manifest may already contain an
unpublished candidate. Review the combined changes since that release, including
pending edits, dependency changes and adopted upstream work. Apply the first
matching row:

| Condition                                                      | Decision                          | From `0.4.5` | From `1.10.5` |
| -------------------------------------------------------------- | --------------------------------- | ------------ | ------------- |
| Nothing needs to ship (e.g. repository docs, tests or CI only) | No bump                           | `0.4.5`      | `1.10.5`      |
| The user explicitly designates a new major milestone           | Major: increment X, reset Y and Z | `1.0.0`      | `2.0.0`       |
| Any existing supported use becomes incompatible                | Minor: increment Y, reset Z       | `0.5.0`      | `1.11.0`      |
| All changes are backward compatible, including new features    | Patch: increment Z                | `0.4.6`      | `1.10.6`      |

Recalculate a pending candidate from the same published base instead of bumping
it again. For example, if `0.4.6` is pending and a breaking change joins the
release, prepare `0.5.0`. Never renumber published history. Components do not
roll over: the next compatible release after `1.10.99` is `1.10.100`.

## Check compatibility

Test the upgrade in one direction: **old use on the new package**. Keep the
user's existing commands, settings (including omitted defaults), saved data,
host and integrations unchanged. Can they still do the same job and rely on
the same guarantees? They need not see the same screen or follow identical
internal steps. Old versions need not understand new features or new data.

Before proposing **Minor**, complete this statement for at least one case:

> Before: [who] could [specific supported use] on [published version].
> After: with the same setup, [what fails or which guarantee is lost].
> Migration: [required action, or why no equivalent exists].

Check that case against the published behavior, documentation, examples or
contract tests. A changed README, snapshot, prompt or internal test describes a
change; by itself it does not show a broken use. Conversely, a silent change in
meaning or loss of protection can break a use even when all inputs still parse.

| Patch (Z): existing use still works                                              | Minor (Y): existing use breaks                                                               |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Add a command, flag or workflow; keep an old spelling as a working alias         | Remove an entry point or reinterpret a previously valid invocation                           |
| Change footer pills, wording, layout or progress reporting                       | Remove a supported action or break a machine-readable status contract                        |
| Add a setting or change a default without losing a supported outcome             | An existing config is rejected, or users must set a new option to retain a promised behavior |
| Add an optional tool argument, event or result field that old consumers tolerate | Require new input, remove a required field or change its meaning                             |
| Read or migrate existing data transparently                                      | Require manual conversion or lose access to existing sessions                                |
| Update bundled dependencies or enable a new feature only with a newer peer       | Drop a supported Pi or Node.js version or require a peer upgrade for an existing workflow    |
| Fix a bug, optimize or rewrite internals while preserving supported uses         | A fix also breaks a supported use                                                            |

Judge each package separately. For example, adding profile events is a Patch
for the provider if old listeners still work. A consumer that uses those events
for richer footer information is also a Patch if it still works with old
providers. If an old provider can no longer apply an existing selection, name
that failing combination when proposing a Minor for the affected package.

For forks, assess the combined result **after** local adaptations. An upstream
Major with compatibility restored can ship as a fork Patch. An upstream Patch
that breaks a supported fork workflow requires a fork Minor. A sync alone does
not require a release.

For a non-milestone release, choose Patch if review finds no broken use.
If a specific compatibility question remains unresolved, ask the user about
that case before choosing; do not treat uncertainty as evidence for Minor.

## Record the decision

Report the package, published base, proposed version (or no bump), reason and
any required migration. For a Minor, include the concrete break above. For example:

> `pi-sessions` 0.3.0 → 0.3.1 (Patch): batch archiving adds live progress and
> cancellation. Existing `/archive` and Ctrl+B entry points and the RPC
> confirmation flow still work without configuration changes.

> `pi-example` 1.10.5 → 1.11.0 (Minor): users who set `layout` now get a
> configuration error on startup. Move existing values to `panel.layout`.

Distinguish additions, changes and fixes in the changelog. For **every**
incompatible release, including a Major, label **Breaking Changes** explicitly
and explain who is affected and how to migrate. For forks, put that label and
instructions under `Upgrade notes` in `FORK-CHANGELOG.md` and follow the
[fork changelog contract](./fork-changelogs.md). Leave upstream logs intact.

## Dependency ranges

For dependencies between plugins following this policy, prefer a published
range such as `~1.10.5` (at least `1.10.5`, below `1.11.0`) or an exact pin for
tightly coupled packages. Set the lower bound to a version that provides all
required features. `^1.10.5` also admits `1.11.0`, which may be incompatible.
Check the range in the packed manifest after workspace conversion. Follow each
third-party dependency's own version policy.
