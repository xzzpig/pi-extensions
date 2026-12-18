import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { affectedTests } from "./affected-tests.mjs";
import { changedFiles } from "./ci-scope.mjs";
import { createTestCompileCache } from "./fork-test-compile-cache.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const testsRoot = join(projectRoot, "tests");
const integrationRoot = join(testsRoot, "integration");
const e2eRoot = join(testsRoot, "e2e");
// Tests that compile the package. Only the release workflow runs them (npm run test:release).
const releaseRoot = join(testsRoot, "release");
const manifestPath = join(testsRoot, ".test-manifest.json");
const suite = process.argv[2] ?? "unit";
const wantSelfCheck = process.argv.includes("--selfcheck");
const wantWriteManifest = process.argv.includes("--write-manifest");
// `--shard=1/2` runs half of the files; CI uses it to spread the suite over jobs.
const shard = process.argv.find((arg) => arg.startsWith("--shard="))?.slice("--shard=".length);
if (shard && !/^[1-9]\d*\/[1-9]\d*$/.test(shard)) throw new Error("Bad --shard value: " + shard);
if (shard && Number(shard.split("/")[0]) > Number(shard.split("/")[1])) throw new Error("Bad --shard value: " + shard);

// `--affected=<sha>` runs only the test files that the changes since that commit can reach.
// CI uses it on pull requests; every push to main runs the whole suite.
const affected = process.argv.find((arg) => arg.startsWith("--affected="))?.slice("--affected=".length);

function discover(directory) {
	return readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
		.map((entry) => join(directory, entry.name))
		.sort();
}

const rel = (file) => "./" + relative(projectRoot, file).replaceAll("\\", "/");
const unitFiles = discover(testsRoot);
const integrationFiles = discover(integrationRoot);
const e2eFiles = discover(e2eRoot);
const testFiles = suite === "release"
	? discover(releaseRoot)
	: suite === "integration"
	? integrationFiles
	: suite === "e2e"
		? e2eFiles
		: suite === "all"
			// The slow end-to-end files go first so they overlap with the many quick ones.
			? [...e2eFiles, ...integrationFiles, ...unitFiles]
			: unitFiles;

// `--shard=1/4` runs a share of the files. Each file goes to the shard with the least work so far,
// slowest first, so no shard is left holding all the slow ones. The shards together cover every file exactly once.
// Seconds each slow file takes on a CI-sized machine. Every other file takes about half a second.
const SLOW_SECONDS = {
	"tests/e2e/goal-prefix-lifecycle-sdk.test.ts": 10.5,
	"tests/e2e/goal-codemode-requests-sdk.test.ts": 5.5,
	"tests/e2e/goal-session-safety.test.ts": 4.5,
	"tests/goal-cache-simulation.test.ts": 3.7,
	"tests/e2e/goal-real-flow-sdk.test.ts": 1.5,
	"tests/e2e/goal-continuation-user.test.ts": 2.3,
	"tests/e2e/goal-scheduler-sdk.test.ts": 2.1,
	"tests/e2e/goal-tool-input-sdk.test.ts": 1.9,
	"tests/e2e/goal-stale-dispatch-sdk.test.ts": 1.9,
	"tests/e2e/goal-commands-rpc.test.ts": 3,
	"tests/e2e/goal-restart-rpc.test.ts": 5.5,
	"tests/e2e/goal-print-mode-cli.test.ts": 1.8,
	"tests/goal-network-recovery.test.ts": 1.6,
	"tests/e2e/goal-context-system-sdk.test.ts": 1.5,
	"tests/goal-controls.test.ts": 1.5,
	"tests/e2e/goal-prompt-cache-sdk.test.ts": 1.4,
	"tests/goal-scheduler.test.ts": 1.1,
};
function shardFiles(files, shardSpec) {
	if (!shardSpec) return files;
	const [index, count] = shardSpec.split("/").map(Number);
	const cost = (file) => SLOW_SECONDS[rel(file).slice(2)] ?? 0.5;
	const load = new Array(count).fill(0);
	const mine = [];
	for (const file of [...files].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b))) {
		const target = load.indexOf(Math.min(...load));
		load[target] += cost(file);
		if (target === index - 1) mine.push(file);
	}
	return mine.sort();
}
let selectedFiles = testFiles;
if (affected) {
	const picked = affectedTests(projectRoot, testFiles.map((file) => rel(file).slice(2)), changedFiles(affected, projectRoot));
	if (picked !== "all") {
		const names = new Set(picked);
		selectedFiles = testFiles.filter((file) => names.has(rel(file).slice(2)));
		console.log(`[runner] Pull request: ${selectedFiles.length} of ${testFiles.length} test file(s) can reach the changed files. Main runs them all.`);
	}
}
const shardedFiles = shardFiles(selectedFiles, shard);

if (testFiles.length === 0) {
	throw new Error("No " + suite + " test files were discovered.");
}

// ---- Self-check / manifest maintenance -------------------------------
// The manifest pins the EXPECTED discovered entries so drift (a new test
// file, a deleted one, or a directory change) is caught explicitly instead
// of silently changing what `npm test` covers.
if (wantWriteManifest) {
	writeFileSync(manifestPath, JSON.stringify({
		version: 1,
		note: "Expected test-entry manifest for the runner self-check (pnpm run test:selfcheck). Regenerate with: node scripts/run-unit-tests.mjs --write-manifest",
		unitFiles: unitFiles.map(rel),
		integrationFiles: integrationFiles.map(rel),
		e2eFiles: e2eFiles.map(rel),
	}, null, 2) + "\n");
	console.log("Wrote " + manifestPath + " (" + unitFiles.length + " unit, " + integrationFiles.length + " integration, " + e2eFiles.length + " e2e entries).");
	process.exit(0);
}

if (wantSelfCheck) {
	if (!existsSync(manifestPath)) {
		throw new Error("Missing " + manifestPath + ". Run: node scripts/run-unit-tests.mjs --write-manifest");
	}
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		throw new Error("Unreadable test manifest " + manifestPath + ": " + (error instanceof Error ? error.message : String(error)));
	}
	const expectedUnit = new Set(manifest.unitFiles ?? []);
	const expectedIntegration = new Set(manifest.integrationFiles ?? []);
	const expectedE2e = new Set(manifest.e2eFiles ?? []);
	const problems = [];
	for (const file of unitFiles) if (!expectedUnit.has(rel(file))) problems.push("unexpected unit entry: " + rel(file));
	for (const file of integrationFiles) if (!expectedIntegration.has(rel(file))) problems.push("unexpected integration entry: " + rel(file));
	for (const file of e2eFiles) if (!expectedE2e.has(rel(file))) problems.push("unexpected e2e entry: " + rel(file));
	for (const file of manifest.unitFiles ?? []) if (!unitFiles.map(rel).includes(file)) problems.push("missing unit entry: " + file);
	for (const file of manifest.integrationFiles ?? []) if (!integrationFiles.map(rel).includes(file)) problems.push("missing integration entry: " + file);
	for (const file of manifest.e2eFiles ?? []) if (!e2eFiles.map(rel).includes(file)) problems.push("missing e2e entry: " + file);
	if (problems.length > 0) {
		console.error("Runner self-check FAILED:");
		for (const problem of problems) console.error("  - " + problem);
		console.error("Refresh the manifest with: node scripts/run-unit-tests.mjs --write-manifest");
		process.exit(1);
	}
	console.log("Runner self-check OK: " + unitFiles.length + " unit + " + integrationFiles.length + " integration + " + e2eFiles.length + " e2e entries match " + manifestPath + ".");
	// The self-check is a LIST gate: it must not silently continue into a full
	// suite run (the approved fork/flake-free contract expects a check-and-exit).
	process.exit(0);
}

// ---- Execution ---------------------------------------------------------
if (shardedFiles.length === 0) {
	console.log("[runner] No test files to run in this part.");
	process.exit(0);
}
const startedAt = Date.now();
// `--test-isolation=none` (single-process suite, shared module state) is only
// accepted by Node >= 23.4; probe the running binary and omit it on older
// releases so the same script works across the supported Node range (22.19+).
const { planTestGroups, groupArgs } = await import("./test-groups.mjs");
const { validateForkTestList } = await import("./fork-test-runner.mjs");
// The fork suite list is part of this runner's contract: a broken list must fail
// here instead of silently shrinking what the fork gate covers.
const forkProblems = validateForkTestList({ packageRoot: projectRoot });
if (forkProblems.length > 0) {
	console.error("fork suite list FAILED:");
	for (const problem of forkProblems) console.error("  - " + problem);
	process.exit(1);
}

const isolationProbe = spawnSync(process.execPath, ["--test-isolation=none", "--test", "--help"], { stdio: "ignore" });
const isolationArgs = isolationProbe.status === 0 ? ["--test-isolation=none"] : [];
// Precise groups (approved supplement): stub suites with the adapter, real-SDK
// suites WITHOUT it and with NODE_OPTIONS cleared, all non-empty groups executed
// even when an earlier one fails, and the first failure propagated.
const selected = new Set(shardedFiles);
const groups = suite === "release"
	? [{ name: "release", files: shardedFiles, adapter: true, clearNodeOptions: false }]
	: planTestGroups({ unitFiles: unitFiles.filter(f => selected.has(f)), integrationFiles: integrationFiles.filter(f => selected.has(f)), e2eFiles: e2eFiles.filter(f => selected.has(f)), suite });
const adapterPath = join(projectRoot, "scripts", "test-adapter-hooks.mjs");
let firstFailure = 0;
const executed = [];
for (const group of groups) {
	const env = { ...process.env };
	if (group.clearNodeOptions) delete env.NODE_OPTIONS;
	const compileCache = createTestCompileCache();
	env.NODE_COMPILE_CACHE = compileCache.dir;
	console.log(`[runner] group '${group.name}': ${group.files.length} file(s)${group.adapter ? "" : " (real SDK, no stub adapter)"}`);
	let result;
	try {
		result = spawnSync(process.execPath, groupArgs(group, { adapterPath, isolationArgs }), {
			cwd: projectRoot,
			stdio: "inherit",
			env,
		});
	} finally {
		compileCache.cleanup();
	}
	if (result.error) throw result.error;
	const status = result.status ?? 1;
	executed.push({ name: group.name, status });
	if (status !== 0 && firstFailure === 0) firstFailure = status;
}

const elapsedMs = Date.now() - startedAt;
console.log(`[runner] ${testFiles.length} test file(s) discovered; suite finished in ${elapsedMs} ms.`);
console.log(`[runner] groups executed: ${executed.map((entry) => entry.name + "=" + entry.status).join(", ")}`);
console.log("[runner] Timings are evidence on this machine, not machine-independent performance promises.");

process.exitCode = firstFailure;
