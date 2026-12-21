import { runCliProcess } from "../src/cli-process.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  OpenspecCliMissingError,
  resetOpenspecVersionCacheForTests,
  type CliProcessRunner,
} from "../src/cli.ts";
import {
  OPENSPEC_SKILL_NAMES,
  ensureOpenspecSkills,
  renderSkill,
  flowExploreSteps,
  flowCreateSteps,
  flowPlanSteps,
  flowApplySteps,
  resetSkillsFreezeForTests,
} from "../src/skills.ts";
import {
  FAKE_CLI_VERSION,
  FAKE_SCHEMAS,
  fakeCliEnv,
  makeFakeCliDir,
  makeTempDir,
} from "./helpers.ts";

beforeEach(() => {
  resetOpenspecVersionCacheForTests();
  resetSkillsFreezeForTests();
});

const STAMP_FILE_NAME = ".pi-openspec-x-stamp.json";

describe("ensureOpenspecSkills (real fake CLI)", () => {
  test("generates five skills into the versioned cache dir", async () => {
    const agentDir = makeTempDir("pi-openspec-x-agent-");
    const result = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir()),
      agentDir,
    });
    const expectedDir = path.join(
      agentDir,
      "cache",
      "pi-openspec-x",
      "skills",
      FAKE_CLI_VERSION,
    );

    expect(path.dirname(result.skillsDir)).toBe(expectedDir);
    expect(path.basename(result.skillsDir)).toMatch(/^[0-9a-f]{64}$/);
    expect(result).toEqual({
      skillsDir: result.skillsDir,
      version: FAKE_CLI_VERSION,
      cacheHit: false,
      skillFilePaths: OPENSPEC_SKILL_NAMES.map((name) =>
        path.join(result.skillsDir, name, "SKILL.md"),
      ),
    });
    for (const filePath of result.skillFilePaths) {
      expect(fs.existsSync(filePath)).toBe(true);
    }
  });

  test("resolves the agent dir from PI_CODING_AGENT_DIR when agentDir is omitted", async () => {
    const agentDir = makeTempDir("pi-openspec-x-agent-");
    const result = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir(), { PI_CODING_AGENT_DIR: agentDir }),
      homeDir: "/nonexistent-home",
    });
    expect(path.dirname(result.skillsDir)).toBe(
      path.join(agentDir, "cache", "pi-openspec-x", "skills", FAKE_CLI_VERSION),
    );
  });

  test("frontmatter follows the official skeleton format", async () => {
    const result = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir()),
      agentDir: makeTempDir("pi-openspec-x-agent-"),
    });
    const content = fs.readFileSync(
      path.join(result.skillsDir, "openspec-propose", "SKILL.md"),
      "utf-8",
    );
    const frontmatter = content.slice(0, content.indexOf("---", 3) + 3);

    expect(frontmatter).toContain("name: openspec-propose");
    expect(frontmatter).toContain(
      "description: Propose a new OpenSpec change with all artifacts generated in one step.",
    );
    expect(frontmatter).toContain("allowed-tools: Bash(openspec:*)");
    expect(frontmatter).toContain("license: MIT");
    expect(frontmatter).toContain("compatibility: Requires openspec CLI.");
    expect(frontmatter).toContain("metadata:");
    expect(frontmatter).toContain("  author: openspec");
    expect(frontmatter).toContain('generatedBy: "1.14.3"');
  });

  test("bodies instruct fetching authoritative instructions from the CLI at execution time", async () => {
    const result = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir()),
      agentDir: makeTempDir("pi-openspec-x-agent-"),
    });
    const instructionsDriven = OPENSPEC_SKILL_NAMES.filter(
      (name) => name !== "openspec-explore",
    );
    for (const name of OPENSPEC_SKILL_NAMES) {
      const content = fs.readFileSync(
        path.join(result.skillsDir, name, "SKILL.md"),
        "utf-8",
      );
      expect(content).toContain("source of truth at execution time");
      expect(content).toContain("--json");
      expect(content).toContain("openspec status --change");
    }
    for (const name of instructionsDriven) {
      const content = fs.readFileSync(
        path.join(result.skillsDir, name, "SKILL.md"),
        "utf-8",
      );
      expect(content).toContain("openspec instructions");
    }
    const explore = fs.readFileSync(
      path.join(result.skillsDir, "openspec-explore", "SKILL.md"),
      "utf-8",
    );
    expect(explore).toContain("openspec list --json");
  });

  test("artifact list comes from the schemas output (spec-driven)", async () => {
    const result = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir()),
      agentDir: makeTempDir("pi-openspec-x-agent-"),
    });
    const propose = fs.readFileSync(
      path.join(result.skillsDir, "openspec-propose", "SKILL.md"),
      "utf-8",
    );
    expect(propose).toContain(
      "`spec-driven` schema (Default OpenSpec workflow - proposal → specs → design → tasks)",
    );
    expect(propose).toContain("proposal, specs, design, tasks");
  });

  test("an empty schemas list still generates skills with a discovery fallback line", async () => {
    const result = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir({ schemasStdout: "[]" })),
      agentDir: makeTempDir("pi-openspec-x-agent-"),
    });
    const propose = fs.readFileSync(
      path.join(result.skillsDir, "openspec-propose", "SKILL.md"),
      "utf-8",
    );
    expect(propose).toContain("openspec schemas --json");
  });

  test("descriptions stay semantically aligned with the official static skills", async () => {
    const context = { cliVersion: FAKE_CLI_VERSION, schema: FAKE_SCHEMAS[0] };
    expect(renderSkill("openspec-explore", context)).toContain(
      "thinking partner for exploring ideas",
    );
    expect(renderSkill("openspec-apply-change", context)).toContain(
      "Implement tasks from an OpenSpec change.",
    );
    expect(renderSkill("openspec-archive-change", context)).toContain(
      "Archive a completed OpenSpec change",
    );
    expect(renderSkill("openspec-sync-specs", context)).toContain(
      "Sync delta specs from an OpenSpec change",
    );
  });
});

describe("skills cache", () => {
  test("cache hit: the second call runs no CLI command at all", async () => {
    const env = fakeCliEnv(makeFakeCliDir());
    const agentDir = makeTempDir("pi-openspec-x-agent-");
    const first = await ensureOpenspecSkills({ env, agentDir });
    expect(first.cacheHit).toBe(false);

    // Even the version probe must be served from the per-session cache:
    // a spawning runImpl would throw and fail the test.
    const runImpl = vi.fn(() => {
      throw new Error("cache hit must not run the CLI");
    });
    const second = await ensureOpenspecSkills({ env, agentDir, runImpl });
    expect(second.cacheHit).toBe(true);
    expect(second.skillsDir).toBe(first.skillsDir);
    expect(second.skillFilePaths).toEqual(first.skillFilePaths);
  });

  test("a CLI version change regenerates into a new versioned directory", async () => {
    const agentDir = makeTempDir("pi-openspec-x-agent-");
    const first = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir()),
      agentDir,
    });
    // A CLI upgrade takes effect in a NEW session; the session freeze is what
    // stops it from taking effect mid-session.
    resetSkillsFreezeForTests();
    const upgraded = await ensureOpenspecSkills({
      env: fakeCliEnv(makeFakeCliDir({ version: "99.0.0-rc.1" })),
      agentDir,
    });

    expect(upgraded.version).toBe("99.0.0-rc.1");
    expect(upgraded.cacheHit).toBe(false);
    expect(path.dirname(upgraded.skillsDir)).toBe(
      path.join(agentDir, "cache", "pi-openspec-x", "skills", "99.0.0-rc.1"),
    );
    expect(
      fs.readFileSync(
        path.join(upgraded.skillsDir, "openspec-explore", "SKILL.md"),
        "utf-8",
      ),
    ).toContain('generatedBy: "99.0.0-rc.1"');
    // The old version's cache is left untouched.
    expect(fs.existsSync(first.skillsDir)).toBe(true);
  });

  test("a missing or mismatched stamp forces regeneration", async () => {
    const env = fakeCliEnv(makeFakeCliDir());
    const agentDir = makeTempDir("pi-openspec-x-agent-");
    const first = await ensureOpenspecSkills({ env, agentDir });
    fs.rmSync(path.join(first.skillsDir, STAMP_FILE_NAME));

    let spawnCount = 0;
    const runImpl = vi.fn<CliProcessRunner>((file, args, options) =>
      runCliProcess(file, args, options),
    );
    runImpl.mockImplementation((file, args, options) => {
      spawnCount += 1;
      return runCliProcess(file, args, options);
    });
    resetOpenspecVersionCacheForTests();
    resetSkillsFreezeForTests();
    const second = await ensureOpenspecSkills({ env, agentDir, runImpl });

    expect(second.cacheHit).toBe(false);
    expect(second.skillsDir).toBe(first.skillsDir);
    // --version + schemas --json, both through the (counted) real spawn.
    expect(spawnCount).toBe(2);
    expect(fs.existsSync(path.join(first.skillsDir, STAMP_FILE_NAME))).toBe(
      true,
    );
  });

  test("a partially generated cache (missing skill file) is regenerated", async () => {
    const env = fakeCliEnv(makeFakeCliDir());
    const agentDir = makeTempDir("pi-openspec-x-agent-");
    const first = await ensureOpenspecSkills({ env, agentDir });
    fs.rmSync(path.join(first.skillsDir, "openspec-sync-specs", "SKILL.md"));

    // Same-session re-discovery is frozen, so model a new session to exercise
    // the incomplete-cache regeneration path.
    resetSkillsFreezeForTests();
    const second = await ensureOpenspecSkills({ env, agentDir });
    expect(second.cacheHit).toBe(false);
    expect(
      fs.existsSync(
        path.join(first.skillsDir, "openspec-sync-specs", "SKILL.md"),
      ),
    ).toBe(true);
  });
});

describe("failure surfacing", () => {
  test("a missing CLI raises OpenspecCliMissingError (no partial generation)", async () => {
    const agentDir = makeTempDir("pi-openspec-x-agent-");
    await expect(
      ensureOpenspecSkills({ env: { PATH: "" }, agentDir }),
    ).rejects.toThrow(OpenspecCliMissingError);
    expect(fs.existsSync(path.join(agentDir, "cache"))).toBe(false);
  });
});

describe("session-level skills freeze", () => {
  test("keeps the first resolved skills dir and version for the session", async () => {
    const agentDir = makeTempDir("opsx-skills-");
    const cwd = makeTempDir("opsx-skills-");
    const first = await ensureOpenspecSkills({
      agentDir,
      cwd,
      env: fakeCliEnv(makeFakeCliDir()),
    });
    expect(first.version).toBe(FAKE_CLI_VERSION);

    // Spec: 同一会话内发生 skill 重新发现（如扩展 reload）时路径与内容保持不变，
    // 期间发生的 CLI 升级不在本会话生效。
    const second = await ensureOpenspecSkills({
      agentDir,
      cwd,
      env: fakeCliEnv(makeFakeCliDir({ version: "1.14.5" })),
    });
    expect(second.version).toBe(FAKE_CLI_VERSION);
    expect(second.skillsDir).toBe(first.skillsDir);
    expect(second.cacheHit).toBe(true);
  });

  test("does not freeze a failed resolution", async () => {
    const agentDir = makeTempDir("opsx-skills-");
    const cwd = makeTempDir("opsx-skills-");
    await expect(
      ensureOpenspecSkills({
        agentDir,
        cwd,
        env: fakeCliEnv(makeTempDir("opsx-skills-")),
      }),
    ).rejects.toThrow(OpenspecCliMissingError);

    // The CLI appears afterwards: a later discovery in the same session may
    // still succeed, because nothing was pinned.
    const resolved = await ensureOpenspecSkills({
      agentDir,
      cwd,
      env: fakeCliEnv(makeFakeCliDir()),
    });
    expect(resolved.version).toBe(FAKE_CLI_VERSION);
  });
});

test("Flow shares skill methods but not standalone lifecycle instructions", () => {
  const context = { cliVersion: FAKE_CLI_VERSION, schema: FAKE_SCHEMAS[0] };
  for (const [name, steps, phrases] of [
    [
      "openspec-explore",
      flowExploreSteps,
      ["summarize them back", "distinguish observed behavior", "trade-offs"],
    ],
    [
      "openspec-propose",
      flowCreateSteps,
      ["scope-affecting ambiguity", "never create the root"],
    ],
    [
      "openspec-propose",
      flowPlanSteps("bound"),
      [
        "applyRequires",
        "resolvedOutputPath",
        "Re-read completed dependency",
        "after each artifact",
      ],
    ],
    [
      "openspec-apply-change",
      flowApplySteps("bound"),
      [
        "instructions apply",
        "from disk before starting",
        "surface blockers",
        "report remaining work",
      ],
    ],
  ] as const) {
    const standalone = renderSkill(name, context);
    for (const phrase of phrases) {
      expect(standalone).toContain(phrase);
      expect(steps).toContain(phrase);
    }
    expect(steps).not.toMatch(
      /openspec-propose|openspec new change|apply workflow|which change to apply|marking each complete|<change-id>/,
    );
  }
});
