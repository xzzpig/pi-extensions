# Fork Changelog

Release history for `@xzzpig/pi-sessions`; version headings refer only to this fork.
Upstream does not provide CHANGELOG.md at the recorded baseline.
Current upstream baseline (not a claim about older releases): [0.2.0 / 5f49f02df6aa](https://github.com/Sion10032/pi-extensions/tree/5f49f02df6aa4fc99d3828e9adea6429b11b3251).

## [0.1.0] - 2026-12-09

Initial `@xzzpig` fork of `Sion10032/pi-sessions` at upstream `0.2.0`.

### Upstream sync

- Imported `packages/pi-sessions` from [Sion10032/pi-extensions@5f49f02df6aa](https://github.com/Sion10032/pi-extensions/tree/5f49f02df6aa4fc99d3828e9adea6429b11b3251) as a squashed subtree.

### Fork changes

- **Progressive, scope-aware session listing.** `/sessions` mounts before loading, publishes batches and reads only the selected scope and archive filter. Active JSONL files still require a linear scan for metadata and message counts; the scanner retains a bounded preview instead of building the full `allMessagesText` corpus.
- **Archived sessions use per-session sidecars.** Archiving writes `<session>.meta.json` alongside each archived JSONL; a valid sidecar is listed without reading that JSONL. Legacy `sessions-archive/index.json` is read only for migration when the string ID matches and its date is not older than the file.
- **Full-text search is opt-in and lazy.** `ctrl+f` or the rebindable `app.tools.expand` key (default `ctrl+o`) toggles a cancellable scan of message bodies in the selected range. Unsafe or unverifiable descriptor access is explicitly refused; see [FORK.md](./FORK.md) for host requirements and the alt-screen focus sequence.
- **Mutation safety.** Disk-derived confirmation plans, physical identity checks, sidecar invalidation and scoped mutation results protect archive, restore, delete, rename and deferred shutdown operations, including shared-inode writes.

### Upgrade notes

- The first listing of each legacy archive scans it to build a sidecar; subsequent listings use a valid sidecar. Unstable files and failed writes remain visible and retry on a later load.
- `sessions-archive/index.json` is no longer written. It is left on disk and read only for archives that predate this release.
