# Plugin versioning

**Every later release on the same `X.Y` line must remain backward compatible.**
Apply this rule to all `@xzzpig/pi-*` plugins, including forks, at `0.x` and
`1.x` and beyond. This is a repository convention, not standard SemVer: a new
feature can ship in a Patch and a Minor signals an incompatibility.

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

Can existing users and integrations upgrade without changing their setup or
losing supported behavior? Check the installed result, not the commit prefix,
size of the diff, number of features or upstream version number.

| Compatible (Patch)                                          | Incompatible (Minor unless a Major was explicitly requested)                     |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Add a command or keep the old name as a working alias       | Remove a command or rename it without an alias                                   |
| Add an optional setting or opt-in workflow                  | Invalidate existing settings or change defaults so an old workflow stops working |
| Add an optional tool argument                               | Require a new argument or break an API, tool result or cross-plugin contract     |
| Read existing data transparently                            | Require manual data migration                                                    |
| Add support for another runtime                             | Drop a supported Pi or Node.js version, or require a coordinated plugin upgrade  |
| Fix a bug, improve performance or ship a compatible rewrite | Ship a fix that also breaks a supported use                                      |

For forks, assess the combined result **after** local adaptations. An upstream
Major with compatibility restored can ship as a fork Patch. An upstream Patch
that breaks a supported fork workflow requires a fork Minor. A sync alone does
not require a release.

If compatibility is unclear, inspect the previous contract, examples and tests.
Ask the user about any remaining uncertainty before selecting a version.

## Record the decision

Report the package, published base, proposed version (or no bump), reason and
any required migration. For example:

> `pi-example` 1.10.5 → 1.11.0 (Minor): the new panel is optional, but the
> `layout` setting was removed. Move existing values to `panel.layout`.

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
