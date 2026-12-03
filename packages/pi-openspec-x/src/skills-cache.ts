import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const GENERATOR_VERSION = 2;
const STAMP = ".pi-openspec-x-stamp.json";
const MAX_RENDERED_BYTES = 4 * 1024 * 1024;
const digest = (body: string) =>
  createHash("sha256").update(body).digest("hex");

export interface SkillBundleProof {
  readonly files: readonly {
    readonly name: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
  readonly stamp: string;
}

export interface SkillBundle {
  readonly identity: string;
  readonly files: readonly { readonly name: string; readonly body: string }[];
  readonly proof: SkillBundleProof;
}

export function makeSkillBundle(
  cliVersion: string,
  schemaSummary: string,
  files: SkillBundle["files"],
): SkillBundle {
  if (
    files.reduce((bytes, file) => bytes + Buffer.byteLength(file.body), 0) >
    MAX_RENDERED_BYTES
  )
    throw new Error("Generated OpenSpec skills exceeded the content budget.");
  const hashes = files.map(({ name, body }) => ({
    name,
    bytes: Buffer.byteLength(body),
    sha256: digest(body),
  }));
  const schemaSha256 = digest(schemaSummary);
  const identity = digest(
    JSON.stringify([GENERATOR_VERSION, schemaSha256, hashes]),
  );
  return {
    identity,
    files,
    proof: {
      files: hashes,
      stamp: `${JSON.stringify(
        {
          generatedBy: cliVersion,
          generatorVersion: GENERATOR_VERSION,
          generatorDigest: identity,
          schemaSha256,
          files: hashes,
        },
        null,
        2,
      )}\n`,
    },
  };
}

function contentsMatch(
  filename: string,
  length: number,
  hash: string,
): boolean {
  if (!fs.lstatSync(filename).isFile()) return false;
  const fd = fs.openSync(
    filename,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size !== length) return false;
    const actual = Buffer.alloc(length + 1);
    let read = 0;
    while (read < actual.length) {
      const count = fs.readSync(fd, actual, read, actual.length - read, read);
      if (count === 0) break;
      read += count;
    }
    const after = fs.fstatSync(fd);
    return (
      before.size === after.size &&
      before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs &&
      read === length &&
      createHash("sha256").update(actual.subarray(0, read)).digest("hex") ===
        hash
    );
  } finally {
    fs.closeSync(fd);
  }
}

function directoryMatches(dir: string, expected: readonly string[]): boolean {
  if (!fs.lstatSync(dir).isDirectory()) return false;
  // Check no more than one entry over budget; never recursively enumerate an
  // unexpected directory from which Pi could load extra skills.
  const names = new Set(expected);
  const handle = fs.opendirSync(dir);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (!names.delete(entry.name)) return false;
    }
    return names.size === 0;
  } finally {
    handle.closeSync();
  }
}

export function verifySkillBundle(
  dir: string,
  proof: SkillBundleProof,
): boolean {
  try {
    return (
      fs.lstatSync(path.dirname(dir)).isDirectory() &&
      directoryMatches(dir, [STAMP, ...proof.files.map(({ name }) => name)]) &&
      contentsMatch(
        path.join(dir, STAMP),
        Buffer.byteLength(proof.stamp),
        digest(proof.stamp),
      ) &&
      proof.files.every(({ name, bytes, sha256 }) => {
        const skillDir = path.join(dir, name);
        return (
          directoryMatches(skillDir, ["SKILL.md"]) &&
          contentsMatch(path.join(skillDir, "SKILL.md"), bytes, sha256)
        );
      })
    );
  } catch {
    // Missing/inaccessible contents are never a verified hit.
    return false;
  }
}

function exists(pathname: string): boolean {
  try {
    fs.lstatSync(pathname);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function writeBundle(dir: string, bundle: SkillBundle) {
  for (const { name, body } of bundle.files) {
    const skillDir = path.join(dir, name);
    fs.mkdirSync(skillDir, { mode: 0o700 });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), body, {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
  }
  fs.writeFileSync(path.join(dir, STAMP), bundle.proof.stamp, {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  if (!verifySkillBundle(dir, bundle.proof))
    throw new Error("Staged OpenSpec skills did not pass verification.");
}

function publishBundle(
  staged: string,
  dir: string,
  bundle: SkillBundle,
): boolean {
  // A cooperative writer never moves an already verified cache. In particular
  // two processes repairing a corrupt cache cannot displace one another's winner.
  const lock = `${dir}.publish`;
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (verifySkillBundle(dir, bundle.proof)) return true;
    throw new Error(
      "OpenSpec skills are being published by another session. Retry discovery after publication.",
    );
  }
  try {
    if (verifySkillBundle(dir, bundle.proof)) return true;
    const backup = path.join(
      path.dirname(staged),
      `${path.basename(staged)}.old`,
    );
    if (exists(dir)) fs.renameSync(dir, backup);
    try {
      fs.renameSync(staged, dir);
    } catch (error) {
      if (exists(backup) && !exists(dir)) fs.renameSync(backup, dir);
      throw error;
    }
    fs.rmSync(backup, { recursive: true, force: true });
    return false;
  } finally {
    fs.rmdirSync(lock);
  }
}

/** Return true only for a fully verified preexisting bundle. */
export function installSkillBundle(dir: string, bundle: SkillBundle): boolean {
  if (verifySkillBundle(dir, bundle.proof)) return true;
  const parent = path.dirname(dir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(parent).isDirectory())
    throw new Error(
      "OpenSpec skill cache version directory is not a real directory.",
    );
  const staged = fs.mkdtempSync(path.join(parent, ".opsx-stage-"));
  try {
    writeBundle(staged, bundle);
    const cacheHit = publishBundle(staged, dir, bundle);
    if (!verifySkillBundle(dir, bundle.proof))
      throw new Error("Published OpenSpec skill cache is invalid.");
    return cacheHit;
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}
