import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runCliProcess } from "../src/cli-process.ts";
import type { CliProcessRunner } from "../src/cli.ts";
import { createResourcesDiscoverHandler } from "../src/discover.ts";
import {
  ensureOpenspecSkills,
  OPENSPEC_SKILL_NAMES,
  renderSkill,
  resetSkillsFreezeForTests,
} from "../src/skills.ts";
import {
  FAKE_CLI_VERSION,
  fakeCliEnv,
  makeFakeCliDir,
  makeTempDir,
} from "./helpers.ts";

const STAMP = ".pi-openspec-x-stamp.json";
const owned: string[] = [];
function fixture() {
  const agentDir = makeTempDir("opsx-cache-agent-"),
    cwd = makeTempDir("opsx-cache-project-"),
    cli = makeFakeCliDir();
  owned.push(agentDir, cwd, cli);
  const parent = path.join(
    agentDir,
    "cache/pi-openspec-x/skills",
    FAKE_CLI_VERSION,
  );
  return {
    options: { agentDir, cwd, env: fakeCliEnv(cli), sessionId: "fixture-one" },
    parent,
    cli,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  resetSkillsFreezeForTests();
  for (const directory of owned.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

test("a schema failure does not freeze a nonexistent cache and real retry can publish", async () => {
  const { options, parent } = fixture();
  let attempts = 0;
  const runImpl: CliProcessRunner = (file, args, opts) => {
    if (args[0] === "schemas" && ++attempts === 1)
      return {
        stdout: "",
        stderr: "fixture schema failure",
        status: 6,
        signal: null,
      };
    return runCliProcess(file, args, opts);
  };
  await expect(
    ensureOpenspecSkills({ ...options, runImpl }),
  ).rejects.toMatchObject({ exitCode: 6 });
  expect(fs.existsSync(parent)).toBe(false);
  const result = await ensureOpenspecSkills({ ...options, runImpl });
  expect(result.cacheHit).toBe(false);
  expect(attempts).toBe(2);
  expect(fs.existsSync(path.join(result.skillsDir, STAMP))).toBe(true);
});

test("staged write failure leaves existing bundles intact and removes the stage before retry", async () => {
  const { options, parent } = fixture();
  const good = await ensureOpenspecSkills(options);
  const changed = {
    ...options,
    sessionId: "fixture-two",
    render: (
      name: Parameters<typeof renderSkill>[0],
      ctx: Parameters<typeof renderSkill>[1],
    ) => renderSkill(name, ctx) + "\nFixture changed template.\n",
  };
  const write = mutableFs.writeFileSync;
  const fault = vi
    .spyOn(mutableFs, "writeFileSync")
    .mockImplementation((filename, data, opts) => {
      if (
        String(filename).includes(".opsx-stage-") &&
        String(filename).endsWith("openspec-apply-change/SKILL.md")
      )
        throw new Error("injected stage write fault");
      return write(filename, data, opts);
    });
  syncBuiltinESMExports();
  await expect(ensureOpenspecSkills(changed)).rejects.toThrow(
    "injected stage write fault",
  );
  expect(fs.readdirSync(parent)).toEqual([path.basename(good.skillsDir)]);
  expect((await ensureOpenspecSkills(options)).skillsDir).toBe(good.skillsDir);
  fault.mockRestore();
  syncBuiltinESMExports();
  const retry = await ensureOpenspecSkills(changed);
  expect(retry.skillsDir).not.toBe(good.skillsDir);
  expect(fs.readFileSync(retry.skillFilePaths[0]!, "utf8")).toContain(
    "Fixture changed template.",
  );
});

test("same CLI and changed generator render uses a new digest only in a new session", async () => {
  const { options } = fixture();
  const before = await ensureOpenspecSkills(options);
  const changed = {
    ...options,
    render: (
      name: Parameters<typeof renderSkill>[0],
      ctx: Parameters<typeof renderSkill>[1],
    ) => renderSkill(name, ctx) + "\nIndependent template revision.\n",
  };
  vi.resetModules();
  const reloaded = (await import("../src/skills.ts")).ensureOpenspecSkills;
  expect((await reloaded(changed)).skillsDir).toBe(before.skillsDir);
  const after = await reloaded({ ...changed, sessionId: "fixture-two" });
  expect(after.version).toBe(before.version);
  expect(after.skillsDir).not.toBe(before.skillsDir);
  expect(path.dirname(after.skillsDir)).toBe(path.dirname(before.skillsDir));
  expect(fs.readFileSync(before.skillFilePaths[0]!, "utf8")).not.toContain(
    "Independent template revision.",
  );
  expect(fs.readFileSync(after.skillFilePaths[0]!, "utf8")).toContain(
    "Independent template revision.",
  );
});

test.each(["deleted", "same-size-edit", "foreign-extra"])(
  "a frozen bundle refuses %s; a new session can restore the full original bundle",
  async (problem) => {
    const { options } = fixture();
    const generated = await ensureOpenspecSkills(options);
    const skill = generated.skillFilePaths[0]!;
    const original = fs.readFileSync(skill);
    const copy = Buffer.from(original);
    copy[0] = (copy[0] ?? 0) ^ 1;
    if (problem === "deleted") fs.unlinkSync(skill);
    else if (problem === "same-size-edit") fs.writeFileSync(skill, copy);
    else
      fs.writeFileSync(path.join(generated.skillsDir, "extra.md"), "unmanaged");
    const sendMessage = vi.fn();
    const discover = createResourcesDiscoverHandler({ sendMessage }, options);
    expect(
      await discover(
        { type: "resources_discover", cwd: options.cwd, reason: "reload" },
        {} as never,
      ),
    ).toEqual({ skillPaths: [] });
    await expect(ensureOpenspecSkills(options)).rejects.toThrow(
      /frozen.*missing or changed/i,
    );
    if (problem === "same-size-edit")
      expect(fs.readFileSync(skill)).toEqual(copy);
    const repaired = await ensureOpenspecSkills({
      ...options,
      sessionId: "fixture-two",
    });
    expect(repaired.skillsDir).toBe(generated.skillsDir);
    expect(repaired.cacheHit).toBe(false);
    expect(fs.readFileSync(skill)).toEqual(original);
    expect(fs.readdirSync(repaired.skillsDir).sort()).toEqual(
      [STAMP, ...OPENSPEC_SKILL_NAMES].sort(),
    );
  },
);

test("concurrent discovery observes no addressable directory until all staged files validate", async () => {
  const { options, parent } = fixture();
  const runImpl = vi.fn<CliProcessRunner>(runCliProcess);
  const write = mutableFs.writeFileSync;
  let stages = 0;
  vi.spyOn(mutableFs, "writeFileSync").mockImplementation(
    (filename, data, opts) => {
      if (String(filename).includes(".opsx-stage-")) {
        stages++;
        expect(
          fs
            .readdirSync(parent)
            .every((entry) => entry.startsWith(".opsx-stage-")),
        ).toBe(true);
      }
      return write(filename, data, opts);
    },
  );
  syncBuiltinESMExports();
  const [first, second, crossSession] = await Promise.all([
    ensureOpenspecSkills({ ...options, runImpl }),
    ensureOpenspecSkills({ ...options, runImpl }),
    ensureOpenspecSkills({ ...options, runImpl, sessionId: "fixture-two" }),
  ]);
  expect(second.skillsDir).toBe(first.skillsDir);
  expect(crossSession.skillsDir).toBe(first.skillsDir);
  expect(runImpl).toHaveBeenCalledTimes(4);
  expect(stages).toBe(6);
  expect(
    [first, second, crossSession].filter((item) => !item.cacheHit),
  ).toHaveLength(1);
  expect(fs.readdirSync(parent)).toEqual([path.basename(first.skillsDir)]);
});

test("a version containing a path cannot create cache directories", async () => {
  const { options, parent } = fixture();
  const runImpl: CliProcessRunner = () => ({
    stdout: "../not-a-version\n",
    stderr: "",
    status: 0,
    signal: null,
  });
  await expect(ensureOpenspecSkills({ ...options, runImpl })).rejects.toThrow(
    /did not return a safe semantic version/,
  );
  expect(fs.existsSync(parent)).toBe(false);
  expect(fs.existsSync(path.join(options.agentDir, "cache"))).toBe(false);
});
