#!/usr/bin/env bash
set -euo pipefail

package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
repo_dir=$(git -C "$package_dir" rev-parse --show-toplevel)
baseline="$package_dir/.baseline"
commit=5f49f02df6aa4fc99d3828e9adea6429b11b3251

if [[ -e "$baseline" ]]; then
  if [[ ! -d "$baseline" ]] || [[ $(git -C "$baseline" rev-parse --show-toplevel 2>/dev/null || :) != "$baseline" ]] ||
     [[ $(git -C "$baseline" rev-parse HEAD 2>/dev/null || :) != "$commit" ]] ||
     [[ -n $(git -C "$baseline" status --porcelain -- packages/pi-sessions) ]]; then
    echo "Baseline is not the clean expected worktree. Inspect it, then run: git worktree remove '$baseline'" >&2
    exit 1
  fi
else
  if ! git -C "$repo_dir" cat-file -e "$commit^{commit}" 2>/dev/null; then
    git -C "$repo_dir" fetch upstream-pi-sessions "$commit" ||
      git -C "$repo_dir" fetch https://github.com/Sion10032/pi-extensions.git "$commit"
  fi
  git -C "$repo_dir" worktree add --detach "$baseline" "$commit"
fi

node --input-type=module - "$package_dir/src/sessions.ts" "$baseline/packages/pi-sessions/src/sessions.ts" <<'NODE'
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
function resolveSdk(loader) {
  let dir = dirname(loader);
  while (true) {
    const manifest = join(dir, 'node_modules/@earendil-works/pi-coding-agent/package.json');
    if (existsSync(manifest)) return { path: realpathSync(dirname(manifest)), version: JSON.parse(readFileSync(manifest, 'utf8')).version };
    if (dir === parse(dir).root) throw new Error(`Cannot resolve SDK from ${loader}`);
    dir = dirname(dir);
  }
}
const [current, baseline] = process.argv.slice(2).map(resolveSdk);
if (current.version !== '1.4.0' || baseline.version !== '1.4.0' || current.path !== baseline.path) {
  throw new Error(`SDK resolution mismatch: ${JSON.stringify({ current, baseline })}`);
}
console.log(`Baseline SDK: ${current.path} (${current.version})`);
NODE
