import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// Real processes, no SDK/network or production proof writer. The observer
// writes only to the disposable fixture, after its own ChildProcess.close.
const observer = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [dir, action] = process.argv.slice(1);
const record = (name, data) => {
  fs.writeFileSync(dir + '/' + name + '.tmp', JSON.stringify(data));
  fs.renameSync(dir + '/' + name + '.tmp', dir + '/' + name);
};
const runner = spawn(process.execPath, ['-e', ${JSON.stringify(`
  const fs = require('node:fs');
  const dir = process.argv[1];
  setInterval(() => {
    if (fs.existsSync(dir + '/finish')) {
      fs.writeFileSync(dir + '/runner-finishing', 'true');
      process.exit(7);
    }
  }, 20).ref();
  // Also bound the lifetime if the probe itself is interrupted.
  setTimeout(() => process.exit(9), 5000).unref();
`)}, dir], {stdio:'ignore'});
runner.once('spawn', () => record('ready', {runner: runner.pid, observer: process.pid, parent: process.ppid}));
runner.once('close', (code, signal) => record('close', {code, signal, observedBy: process.pid}));
if (action === 'unavailable') {
  const timer = setInterval(() => {
    if (fs.existsSync(dir + '/observer-loss')) {
      clearInterval(timer);
      record('observer-ending', true);
      process.exit(0);
    }
  }, 20);
}
`;

const parent = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [dir, action] = process.argv.slice(1);
const child = spawn(process.execPath, ['-e', ${JSON.stringify(observer)}, dir, action], {
  detached: true, stdio:'ignore'
});
child.unref();
// Keep this parent alive just long enough for the observer to confirm launch.
const timer = setInterval(() => { if (fs.existsSync(dir + '/ready')) clearInterval(timer); }, 20);
setTimeout(() => { if (!fs.existsSync(dir + '/ready')) process.exit(12); }, 4000).unref();
`;

function close(child: ChildProcess) {
	return new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
}

async function readOptional(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function readEventually(file: string) {
	const until = Date.now() + 3000;
	do {
		const result = await readOptional(file);
		if (result !== undefined) return JSON.parse(result);
		await delay(20);
	} while (Date.now() < until);
	throw new Error(`Probe did not write ${file}`);
}

for (const action of ["natural", "signal", "unavailable"] as const) {
	test(`independent observer after parent process exit: ${action}`, { skip: process.platform === "win32", timeout: 12000 }, async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "subagent-retirement-probe-"));
		const file = (name: string) => path.join(root, name);
		const launcher = spawn(process.execPath, ["-e", parent, root, action], { stdio: "ignore" });
		try {
			assert.equal(await close(launcher), 0);
			const ids = await readEventually(file("ready"));
			assert.equal(ids.parent, launcher.pid);
			assert.notEqual(ids.observer, ids.runner);
			assert.equal(await readOptional(file("close")), undefined);
			if (action === "signal") process.kill(ids.runner, "SIGTERM");
			if (action === "natural") await writeFile(file("finish"), "", { flag: "wx" });
			if (action === "unavailable") {
				await writeFile(file("observer-loss"), "", { flag: "wx" });
				assert.equal(await readEventually(file("observer-ending")), true);
				await writeFile(file("finish"), "", { flag: "wx" });
				assert.equal(await readEventually(file("runner-finishing")), true);
				assert.equal(await readOptional(file("close")), undefined);
				return;
			}
			assert.deepEqual(await readEventually(file("close")), action === "natural"
				? { code: 7, signal: null, observedBy: ids.observer }
				: { code: null, signal: "SIGTERM", observedBy: ids.observer });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}
