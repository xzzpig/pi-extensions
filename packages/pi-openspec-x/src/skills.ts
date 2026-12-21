/**
 * Official-track skill generation for pi-openspec-x.
 *
 * Generates five local workflow skeletons from the discovered schema into a
 * content-addressed cache keyed by CLI version and generator digest.
 *
 * The generated bodies are English skeletons that keep the CLI's own flavor:
 * they tell the agent when the skill triggers, sketch the workflow steps, and
 * direct it to fetch the authoritative instructions from the CLI at execution
 * time (`openspec status/list/instructions <artifact> --change <id> --json`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { openspecXSkillsDir, resolveAgentDir } from "./agent-dir.ts";
import {
  installSkillBundle,
  makeSkillBundle,
  verifySkillBundle,
  type SkillBundleProof,
} from "./skills-cache.ts";
import { OpenspecQueryScope } from "./cli-query.ts";
import {
  listOpenspecSchemas,
  probeOpenspecVersion,
  type OpenspecCliOptions,
  type OpenspecSchemaInfo,
} from "./cli.ts";

/** The five generated skills, matching the official openspec skill set. */
export const OPENSPEC_SKILL_NAMES = [
  "openspec-explore",
  "openspec-propose",
  "openspec-apply-change",
  "openspec-archive-change",
  "openspec-sync-specs",
] as const;

export type OpenspecSkillName = (typeof OPENSPEC_SKILL_NAMES)[number];

/**
 * Trigger descriptions, semantically aligned with the official static skills
 * shipped by `openspec init` (wording may be refined, meaning is preserved).
 */
const SKILL_DESCRIPTIONS: Record<OpenspecSkillName, string> = {
  "openspec-explore":
    'Enter OpenSpec explore mode - a thinking partner for exploring ideas, investigating problems, and clarifying requirements in a project that uses OpenSpec. Use when the user wants to think through something before or during an OpenSpec change. Also use when the user says "openspec explore" or "opsx explore".',
  "openspec-propose":
    'Propose a new OpenSpec change with all artifacts generated in one step. Use when the user wants to quickly describe what they want to build and get a complete proposal with design, specs, and tasks ready for implementation. Also use when the user says "openspec propose" or "opsx propose".',
  "openspec-apply-change":
    'Implement tasks from an OpenSpec change. Use when the user wants to start implementing, continue implementation, or work through tasks. Also use when the user says "openspec apply", "opsx apply", or "openspec implement".',
  "openspec-archive-change":
    'Archive a completed OpenSpec change in the experimental workflow. Use when the user wants to finalize and archive a change after implementation is complete. Also use when the user says "openspec archive" or "opsx archive".',
  "openspec-sync-specs":
    'Sync delta specs from an OpenSpec change to main specs. Use when the user wants to update main specs with changes from a delta spec, without archiving the change. Also use when the user says "openspec sync" or "opsx sync".',
};

// ── rendering ───────────────────────────────────────────────────────────────

export interface SkillRenderContext {
  cliVersion: string;
  /** Schema preferred for generation: `spec-driven` when present, else the first reported schema. */
  schema: OpenspecSchemaInfo | undefined;
}

function renderFrontmatter(
  name: OpenspecSkillName,
  context: SkillRenderContext,
): string {
  return [
    "---",
    `name: ${name}`,
    `description: ${SKILL_DESCRIPTIONS[name]}`,
    "allowed-tools: Bash(openspec:*)",
    "license: MIT",
    "compatibility: Requires openspec CLI.",
    "metadata:",
    "  author: openspec",
    '  version: "1.0"',
    `  generatedBy: "${context.cliVersion}"`,
    "---",
  ].join("\n");
}

function renderAuthoritativeBlock(changeScoped: boolean): string {
  const commands = changeScoped
    ? [
        "openspec list --json",
        'openspec status --change "<change-id>" --json',
        'openspec instructions <artifact> --change "<change-id>" --json',
      ]
    : ["openspec list --json", 'openspec status --change "<change-id>" --json'];
  return [
    `This SKILL.md is a local trigger and workflow skeleton rendered by pi-openspec-x using CLI schema discovery. It is not the official skill source. The OpenSpec CLI is the single source of truth at execution time: run the \`--json\` commands below fresh in every session and follow their output over anything written here.`,
    "",
    "```bash",
    ...commands,
    "```",
  ].join("\n");
}

function renderArtifactLine(context: SkillRenderContext): string {
  if (!context.schema) {
    return "Run `openspec schemas --json` at execution time to discover the available workflow schemas and their artifacts; none could be captured at generation time.";
  }
  return [
    `Default artifacts for the \`${context.schema.name}\` schema (${context.schema.description}): ${context.schema.artifacts.join(", ")}.`,
    'Always confirm the artifact set with `openspec status --change "<change-id>" --json` at execution time.',
  ].join(" ");
}

// Share the method, not the standalone skill's lifecycle decisions.
const placeholder = '"<change-id>"';
const inspectProject =
  "1. **Ground in the CLI first.** Run `openspec list --json` (add `--specs` to include specifications) and read the current changes and specs before saying anything substantive. If the project has no OpenSpec root, treat this as a normal exploration conversation and do not create anything.";
const clarify =
  "2. **Clarify the question.** Ask open-ended questions until the problem, constraints, and desired outcome are concrete; summarize them back before proposing anything.";
const investigate =
  "3. **Investigate.** Read the specs, change artifacts, and code the question touches. Quote what you find; distinguish observed behavior from assumptions.";
const exploreBoundary =
  "- Explore mode is conversational: no artifact writes, no implementation.";
const refreshExplore =
  '- Re-run `openspec list --json` / `openspec status --change "<id>" --json` whenever state may have changed; never answer from memory of a previous run.';
const checkRoot =
  "**Ground in the CLI.** Run `openspec list --json` to check the project has an OpenSpec root and to see existing changes. If there is no root, stop and ask the user how to proceed; never create the root as a side effect.";
const buildOrder = (id: string) =>
  `**Read the build order.** Run \`openspec status --change ${id} --json\` and use \`applyRequires\` plus each artifact's \`requires\` edges to compute the full required artifact set.`;
const readArtifacts =
  "**Read the artifacts.** Read `tasks.md` (and the other artifacts the instructions name) from disk before starting; never rely on conversation memory.";
const verifyWork = (id: string) =>
  `**Verify.** Run the project checks the artifacts call for, then re-run \`openspec status --change ${id} --json\` and report remaining work.`;
const resolveConflict =
  "- Follow the change's artifacts; if code reality conflicts with them, stop and reconcile with the user instead of improvising.";
const noArchive = "- Do not archive as a side effect of implementation.";
const discuss =
  "4. **Discuss, do not build.** Offer options, trade-offs, and recommendations.";
const scopeQuestions = "Ask when scope-affecting ambiguity exists;";
const writeArtifact = (id: string) =>
  `For each artifact run \`openspec instructions <artifact> --change ${id} --json\`, then write the artifact to the returned \`resolvedOutputPath\` using its \`template\`; treat its \`context\`, \`rules\`, and \`instruction\` as constraints (never copy them into the file). Re-read completed dependency artifacts from disk before using them.`;
const refreshStatus = (id: string) =>
  `Re-run \`openspec status --change ${id} --json\` after each artifact`;
const artifactAuthority =
  "- The `openspec instructions` output is authoritative for each artifact, even for familiar artifact names.";
const checkStatus = (id: string) =>
  `\`openspec status --change ${id} --json\` for artifact completion.`;
const applyInstructions = (id: string) =>
  `Run \`openspec instructions apply --change ${id} --json\` and follow its \`instruction\`, \`context\`, and \`rules\``;
const reportBlockers =
  "Keep implementation grounded in the tasks; surface blockers instead of silently skipping.";

export const flowExploreSteps = [
  inspectProject,
  clarify,
  investigate,
  discuss,
  exploreBoundary,
  refreshExplore,
].join("\n");
export const flowCreateSteps = [
  scopeQuestions + " record only confirmed requirements.",
  checkRoot,
].join("\n");

export function flowPlanSteps(id: string, designOnly = false) {
  return [
    buildOrder(id),
    designOnly
      ? "For delegation-only supplementation, apply these steps only to design (the design.md delegation section)."
      : "In dependency order, process only missing or requested revisions in the actual schema. Preserve other completed artifacts. For delegation-only supplementation limit this to design.",
    "Exclude requirements.md from direct writes even if listed by the schema. Stop and report any scope or path conflict.",
    writeArtifact(id),
    artifactAuthority,
    refreshStatus(id) + ".",
  ].join("\n");
}

export function flowApplySteps(id: string) {
  return [
    "After Goal-X confirms the goal and task list, check the bound change via " +
      checkStatus(id),
    applyInstructions(id) +
      " within the reviewed scope and OPSX controls only. Stop and reconcile conflicts with the user. Use Goal-X for progress, not CLI checkboxes; do not sync tasks.md.",
    readArtifacts,
    reportBlockers,
    resolveConflict,
    verifyWork(id),
    noArchive,
    "Only suggest archiving after Goal-X independent audit approval.",
  ].join("\n");
}

const SKILL_BODIES: Record<
  OpenspecSkillName,
  (context: SkillRenderContext) => string
> = {
  "openspec-explore": (context) =>
    [
      renderAuthoritativeBlock(false),
      "",
      "## When to use",
      "",
      "- The user wants to think through something before or during an OpenSpec change.",
      '- The user says "openspec explore" or "opsx explore".',
      "",
      "## Workflow skeleton",
      "",
      inspectProject,
      clarify,
      investigate,
      discuss +
        " If the user wants to proceed to a change, hand off to the openspec-propose workflow.",
      "",
      renderArtifactLine(context),
      "",
      "## Guardrails",
      "",
      exploreBoundary,
      refreshExplore,
    ].join("\n"),
  "openspec-propose": (context) =>
    [
      renderAuthoritativeBlock(true),
      "",
      "## When to use",
      "",
      "- The user wants to describe what they want to build and get a complete proposal ready for implementation.",
      '- The user says "openspec propose" or "opsx propose".',
      "",
      "## Workflow skeleton",
      "",
      '1. **Understand the request.** Derive a kebab-case change id (e.g. "add user authentication" -> `add-user-auth`). ' +
        scopeQuestions +
        " make and record reasonable assumptions for minor details.",
      "2. " + checkRoot,
      '3. **Create the change.** Run `openspec new change "<change-id>"` (pass `--schema <name>` only if the user explicitly requested a schema).',
      "4. " + buildOrder(placeholder),
      "5. **Create every artifact in dependency order.** " +
        writeArtifact(placeholder),
      "6. **Iterate to done.** " +
        refreshStatus(placeholder) +
        "; create newly unblocked artifacts; stop when every artifact in the required set is done or deliberately skipped.",
      "7. **Hand off.** Summarize what was created and point the user to the apply workflow for implementation.",
      "",
      renderArtifactLine(context),
      "",
      "## Guardrails",
      "",
      "- Planning boundary: this workflow authorizes planning only. Do not implement the change or edit project code; stop after the artifacts are complete.",
      artifactAuthority,
      '- If the user names a registered store, append `--store "<id>"` to the commands that accept it (discover ids with `openspec store list --json`).',
    ].join("\n"),
  "openspec-apply-change": (context) =>
    [
      renderAuthoritativeBlock(true),
      "",
      "## When to use",
      "",
      "- The user wants to start implementing, continue implementation, or work through the tasks of an existing change.",
      '- The user says "openspec apply", "opsx apply", or "openspec implement".',
      "",
      "## Workflow skeleton",
      "",
      "1. **Ground in the CLI.** Run `openspec list --json` to see in-progress changes and " +
        checkStatus(placeholder) +
        " Confirm with the user which change to apply when it is ambiguous.",
      "2. **Fetch authoritative apply instructions.** " +
        applyInstructions(placeholder) +
        "; they override this skeleton.",
      "3. " + readArtifacts,
      "4. **Implement task by task.** Work through tasks in order, marking each complete exactly as the apply instructions specify. " +
        reportBlockers,
      "5. " + verifyWork(placeholder),
      "6. **Archive or stop.** When every task is complete, point the user to the archive workflow; archive only when the user asks.",
      "",
      renderArtifactLine(context),
      "",
      "## Guardrails",
      "",
      resolveConflict,
      noArchive,
    ].join("\n"),
  "openspec-archive-change": (context) =>
    [
      renderAuthoritativeBlock(true),
      "",
      "## When to use",
      "",
      "- The user wants to finalize and archive a change after implementation is complete.",
      '- The user says "openspec archive" or "opsx archive".',
      "",
      "## Workflow skeleton",
      "",
      '1. **Ground in the CLI.** Run `openspec list --json` and `openspec status --change "<change-id>" --json` to confirm the change exists and its work is complete. If tasks remain, confirm with the user before archiving.',
      '2. **Fetch authoritative archive instructions.** Run `openspec instructions archive --change "<change-id>" --json` and follow the returned `instruction`, `context`, and `rules`.',
      '3. **Archive.** Run `openspec archive "<change-id>"`, appending any flags the instructions require (for example skip-specs handling for changes without spec deltas).',
      "4. **Verify.** Re-run `openspec list --json` (and `--specs`) to confirm the change moved to archive and main specs were updated as the instructions described.",
      "",
      renderArtifactLine(context),
      "",
      "## Guardrails",
      "",
      "- Archiving updates main specs: read the archive instructions' spec-update rules and verify the resulting specs before declaring success.",
      "- Never hand-edit archived changes; use the CLI.",
    ].join("\n"),
  "openspec-sync-specs": (context) =>
    [
      renderAuthoritativeBlock(true),
      "",
      "## When to use",
      "",
      "- The user wants to update main specs with changes from a delta spec, without archiving the change.",
      '- The user says "openspec sync" or "opsx sync".',
      "",
      "## Workflow skeleton",
      "",
      '1. **Ground in the CLI.** Run `openspec list --json` and `openspec status --change "<change-id>" --json` to locate the change and confirm its `specs` artifact exists.',
      '2. **Fetch authoritative instructions.** Run `openspec instructions specs --change "<change-id>" --json` (or the artifact id the status output names) and follow its `instruction`, `context`, and `rules` for how this change\'s deltas apply to main specs.',
      "3. **Apply the deltas.** Update the main spec files exactly as the instructions and the change's delta spec direct; preserve the main specs' organization and existing capability paths.",
      "4. **Verify.** Run the validation command the instructions name (e.g. `openspec validate --json`) and show what changed.",
      "",
      renderArtifactLine(context),
      "",
      "## Guardrails",
      "",
      "- Sync does not archive: the change stays open until the user explicitly archives it.",
      "- The CLI instructions and the change's delta spec are authoritative over this skeleton.",
    ].join("\n"),
};

export function renderSkill(
  name: OpenspecSkillName,
  context: SkillRenderContext,
): string {
  return `${renderFrontmatter(name, context)}\n\n${SKILL_BODIES[name](context)}\n`;
}

// ── cache & generation ──────────────────────────────────────────────────────

export interface EnsureOpenspecSkillsOptions extends OpenspecCliOptions {
  /** Override the resolved agent dir. */
  agentDir?: string;
  homeDir?: string;
  /** Pi session identity; omitted for standalone use scoped to cwd. */
  sessionId?: string;
  /** Renderer used by fixture tests to model a template upgrade. */
  render?: typeof renderSkill;
}

export interface EnsureOpenspecSkillsResult {
  /** `<agentDir>/cache/pi-openspec-x/skills/<cliVersion>/<generatorDigest>` */
  skillsDir: string;
  version: string;
  cacheHit: boolean;
  skillFilePaths: string[];
}

interface FrozenSkills {
  skillsDir: string;
  version: string;
  proof: SkillBundleProof;
}

// A Pi reload may evaluate a new module in the same process. Keep the first
// verified version pinned to the actual session, not the extension instance.
const freezeSymbol = Symbol.for("@xzzpig/pi-openspec-x/frozen-skills-v2");
const processRegistry = globalThis as typeof globalThis & {
  [freezeSymbol]?: {
    frozen: Map<string, FrozenSkills>;
    pending: Map<string, Promise<EnsureOpenspecSkillsResult>>;
  };
};
const { frozen, pending } = (processRegistry[freezeSymbol] ??= {
  frozen: new Map(),
  pending: new Map(),
});

/** Test-only: drop the session freeze. */
export function resetSkillsFreezeForTests(): void {
  frozen.clear();
  pending.clear();
}

function skillResult(
  entry: FrozenSkills,
  cacheHit: boolean,
): EnsureOpenspecSkillsResult {
  if (!verifySkillBundle(entry.skillsDir, entry.proof))
    throw new Error(
      "The frozen OpenSpec skill cache is missing or changed. It is unavailable in this session; start a new session to regenerate it.",
    );
  return {
    skillsDir: entry.skillsDir,
    version: entry.version,
    cacheHit,
    skillFilePaths: entry.proof.files.map(({ name }) =>
      path.join(entry.skillsDir, name, "SKILL.md"),
    ),
  };
}

async function prepareSkills(
  agentDir: string,
  options: EnsureOpenspecSkillsOptions,
) {
  // New sessions must probe even when an upgraded CLI reused its executable
  // path. Re-discovery of the same session takes the verified freeze path.
  const query = { ...options, scope: new OpenspecQueryScope() };
  const version = await probeOpenspecVersion(query);
  const schemas = await listOpenspecSchemas(query);
  const schema =
    schemas.find((entry) => entry.name === "spec-driven") ?? schemas[0];
  const context = { cliVersion: version, schema };
  const render = options.render ?? renderSkill;
  const bundle = makeSkillBundle(
    version,
    JSON.stringify(schemas),
    OPENSPEC_SKILL_NAMES.map((name) => ({
      name,
      body: render(name, context),
    })),
  );
  const skillsDir = path.join(
    openspecXSkillsDir(agentDir, version),
    bundle.identity,
  );
  options.signal?.throwIfAborted();
  const cacheHit = installSkillBundle(skillsDir, bundle);
  return { entry: { skillsDir, version, proof: bundle.proof }, cacheHit };
}

/** Verify even frozen hits; never replace a session's pinned contents on failure. */
export async function ensureOpenspecSkills(
  options: EnsureOpenspecSkillsOptions = {},
): Promise<EnsureOpenspecSkillsResult> {
  options.signal?.throwIfAborted();
  const agentDir = path.resolve(
    options.agentDir ?? resolveAgentDir(options.env, options.homeDir),
  );
  const cwd = fs.realpathSync(options.cwd ?? process.cwd());
  const key = JSON.stringify([agentDir, cwd, options.sessionId ?? null]);
  const known = frozen.get(key);
  if (known) return skillResult(known, true);

  const inFlight = pending.get(key);
  if (inFlight) {
    await inFlight;
    options.signal?.throwIfAborted();
    const installed = frozen.get(key);
    if (!installed)
      throw new Error("OpenSpec skill discovery was invalidated.");
    return skillResult(installed, true);
  }

  const created = prepareSkills(agentDir, { ...options, cwd }).then(
    ({ entry, cacheHit }) => {
      const result = skillResult(entry, cacheHit);
      if (pending.get(key) === created) frozen.set(key, entry);
      return result;
    },
  );
  pending.set(key, created);
  try {
    return await created;
  } finally {
    if (pending.get(key) === created) pending.delete(key);
  }
}
