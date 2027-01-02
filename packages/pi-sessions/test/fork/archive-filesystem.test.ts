import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  createRcloneClient,
  RcloneError,
} from "../../src/fork/rclone/client.ts";
import type { ArchiveFileSystem } from "../../src/fork/storage/archive-filesystem.ts";
import { LocalFileSystem } from "../../src/fork/storage/local-filesystem.ts";
import { RcloneFileSystem } from "../../src/fork/storage/rclone-filesystem.ts";

for (const remote of [false, true])
  test(`file contract: ${remote ? "rclone" : "local"}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "archive-fs-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const command = join(root, "fake.mjs");
    copyFileSync(
      join(import.meta.dirname, "fixtures/fake-rclone.mjs"),
      command,
    );
    chmodSync(command, 0o755);
    const fs: ArchiveFileSystem = remote
      ? new RcloneFileSystem(
          createRcloneClient({
            command,
            env: { ...process.env, FAKE_RCLONE_ROOT: root },
          }),
        )
      : new LocalFileSystem();
    const folder = join(root, "archive");
    mkdirSync(folder);
    const dir = remote ? "test:archive" : folder;
    const source = join(root, "source");
    const target = `${dir}/item`;
    writeFileSync(source, "hello");
    assert.equal(await fs.stat(target), undefined);
    await fs.copyTo(source, target, { payload: true });
    assert.equal((await fs.stat(target))?.size, 5);
    assert.deepEqual(
      (await fs.list(dir)).map((e) => e.path),
      ["item"],
    );
    assert.equal(await fs.readText(target), "hello");
    const chunks: Buffer[] = [];
    await fs.stream(target, (chunk) => chunks.push(chunk));
    assert.equal(Buffer.concat(chunks).toString(), "hello");
    await assert.rejects(
      fs.stat(target, { signal: AbortSignal.abort() }),
      (error) =>
        remote
          ? error instanceof RcloneError && error.kind === "cancelled"
          : error instanceof Error && error.name === "AbortError",
    );
    if (remote)
      await assert.rejects(
        fs.readText(target, { timeoutMs: 1 }),
        (error) => error instanceof RcloneError && error.kind === "timeout",
      );
    await fs.remove(target);
    assert.equal(await fs.stat(target), undefined);
  });
