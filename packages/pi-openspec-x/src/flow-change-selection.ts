import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  readProjectDirectory,
  resolveChangePaths,
  UnsafeChangePathError,
  validateChangeId,
  type ChangeReadPaths,
} from "./change-paths.ts";
import { OpenspecQueryScope } from "./cli-query.ts";
import { runOpenspecJson } from "./cli.ts";
import { describeError } from "./dependencies.ts";
import {
  readSessionPosition,
  type createCurrentChangeReader,
} from "./project-flow-status.ts";

const CANCEL = "Cancel";
const NEW_CHANGE = "Create a new change";
const RETRY = "OpenSpec change selection is stale; retry the command.";
const LIST = ["list", "--json"] as const;

type Selection = ({ kind: "existing"; changeId: string } | { kind: "new" }) & {
  assertCurrent(): void;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function activeDirectory(project: string, id: string) {
  if (id === "archive") return;
  const paths = resolveChangePaths(project, validateChangeId(id));
  if (paths.exists) return paths;
}

function parseCandidates(project: string, list: unknown) {
  if (!record(list) || !record(list.root) || list.root.path !== project)
    throw new Error(
      "OpenSpec CLI did not resolve the current project as its planning root.",
    );
  if (!Array.isArray(list.changes))
    throw new Error("OpenSpec CLI returned an invalid change list.");
  const wrappers = new Set<string>();
  if (list.warnings !== undefined) {
    if (!Array.isArray(list.warnings))
      throw new Error("OpenSpec CLI returned invalid change-list warnings.");
    for (const warning of list.warnings) {
      if (!record(warning) || typeof warning.code !== "string")
        throw new Error(
          "OpenSpec CLI returned an invalid change-list warning.",
        );
      if (warning.code === "nested_change_directory") {
        if (typeof warning.name !== "string")
          throw new Error(
            "OpenSpec CLI returned an invalid nested directory warning.",
          );
        wrappers.add(warning.name);
      }
    }
  }
  const candidates = new Map<string, ChangeReadPaths>();
  for (const item of list.changes) {
    if (!record(item) || typeof item.name !== "string")
      throw new Error("OpenSpec CLI returned an invalid change-list entry.");
    if (
      item.archived === true ||
      item.nested !== undefined ||
      wrappers.has(item.name) ||
      candidates.has(item.name)
    )
      continue;
    try {
      const candidate = activeDirectory(project, item.name);
      if (candidate) candidates.set(item.name, candidate);
    } catch (error) {
      if (!(error instanceof UnsafeChangePathError)) throw error;
    }
  }
  return candidates;
}

export function registerFlowChangeSelection(
  pi: Pick<ExtensionAPI, "on">,
  readCurrent: ReturnType<typeof createCurrentChangeReader>,
  query = runOpenspecJson<unknown>,
) {
  const scope = new OpenspecQueryScope();
  const invalidate = () => scope.invalidate();
  pi.on("session_start", invalidate);
  pi.on("session_shutdown", invalidate);
  pi.on("session_tree", invalidate);

  return async function selectChange(
    ctx: ExtensionContext,
    allowNew: boolean,
  ): Promise<Selection | undefined> {
    const before = readSessionPosition(ctx);
    const projectIdentity = readProject();
    const project = projectIdentity.root;
    const signal = scope.signal;
    function readProject() {
      try {
        return readProjectDirectory(ctx.cwd);
      } catch (error) {
        throw new Error(`${RETRY} ${describeError(error)}`, { cause: error });
      }
    }
    function assertContext() {
      if (
        signal.aborted ||
        !isDeepStrictEqual(before, readSessionPosition(ctx)) ||
        !isDeepStrictEqual(readProject(), projectIdentity)
      )
        throw new Error(RETRY);
    }
    const readAssociation = await readCurrent(ctx);
    assertContext();
    const current = readAssociation();
    function recheckAssociation() {
      assertContext();
      if (!isDeepStrictEqual(current, readAssociation()))
        throw new Error(RETRY);
    }
    function existing(candidate: ChangeReadPaths): Selection {
      const assertCurrent = () => {
        recheckAssociation();
        try {
          candidate.assertCurrent();
        } catch (error) {
          throw new Error(
            `OpenSpec change ${candidate.changeId} is no longer the selected directory; retry the command.`,
            { cause: error },
          );
        }
      };
      assertCurrent();
      return { kind: "existing", changeId: candidate.changeId, assertCurrent };
    }
    if (current.kind !== "none") {
      const candidate = activeDirectory(project, current.changeId);
      if (!candidate)
        throw new Error(
          `Current OpenSpec change ${current.changeId} is no longer available. Use an explicit change ID or retry.`,
        );
      return existing(candidate);
    }
    if (!ctx.hasUI || typeof ctx.ui.select !== "function")
      throw new Error(
        "No current OpenSpec change and no interactive selector. Pass an explicit change ID.",
      );

    async function readCandidates() {
      try {
        const list = await query(LIST, { cwd: project, scope });
        assertContext();
        return parseCandidates(project, list);
      } catch (error) {
        throw new Error(
          `Cannot list OpenSpec changes: ${describeError(error)} Retry the command or pass an explicit change ID.`,
          { cause: error },
        );
      }
    }
    const candidates = await readCandidates();
    recheckAssociation();
    if (!allowNew && !candidates.size)
      throw new Error(
        "No unarchived OpenSpec changes are available in this project.",
      );
    const choice = await ctx.ui.select("Select an OpenSpec change", [
      CANCEL,
      ...(allowNew ? [NEW_CHANGE] : []),
      ...[...candidates.keys()].sort(),
    ]);
    if (!choice || choice === CANCEL) return;
    if (allowNew && choice === NEW_CHANGE) {
      recheckAssociation();
      return { kind: "new", assertCurrent: recheckAssociation };
    }
    const candidate = candidates.get(choice);
    if (!candidate)
      throw new Error("OpenSpec change selection returned an unknown option.");
    return existing(candidate);
  };
}
