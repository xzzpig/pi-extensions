import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function fileIdentity(file: string): string {
	try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}

function within(root: string, file: string): boolean {
	const relative = path.relative(root, file);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function existingDirectory(file: string): string | undefined {
	try {
		const canonical = fs.realpathSync(file);
		return fs.statSync(canonical).isDirectory() ? canonical : undefined;
	} catch { return undefined; }
}

function closestConfiguredRoot(cwd: string, configured: readonly unknown[]): string | undefined {
	const home = fileIdentity(os.homedir());
	let closest: string | undefined;
	for (const entry of configured) {
		if (typeof entry !== "string") continue;
		const expanded = entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry;
		if (!path.isAbsolute(expanded)) continue;
		const root = existingDirectory(expanded);
		if (!root || !within(home, root) || !within(root, cwd)) continue;
		if (!closest || root.length > closest.length) closest = root;
	}
	return closest;
}

/** Only user-global config may opt a subtree under HOME into adapter ancestor discovery. */
export function adapterMcpAncestorConfigPaths(
	cwd: string,
	configured: unknown,
	reserved: readonly string[],
	projectPaths: (cwd: string) => string[],
): string[] {
	if (!Array.isArray(configured) || configured.length === 0) return [];
	const canonicalCwd = fileIdentity(cwd);
	const root = closestConfiguredRoot(canonicalCwd, configured);
	if (!root || root === canonicalCwd) return [];
	const dirs: string[] = [];
	let dir = path.dirname(canonicalCwd);
	while (within(root, dir)) {
		dirs.push(dir);
		if (dir === root) break;
		dir = path.dirname(dir);
	}
	const reservedIdentities = new Set(reserved.map(fileIdentity));
	const sources = new Map<string, string>();
	for (const file of dirs.reverse().flatMap(projectPaths)) {
		if (!fs.existsSync(file)) continue;
		const identity = fileIdentity(file);
		if (reservedIdentities.has(identity)) continue;
		// A symlink alias takes the precedence of its nearest source.
		sources.delete(identity);
		sources.set(identity, file);
	}
	return [...sources.values()];
}
