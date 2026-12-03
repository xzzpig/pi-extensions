import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readPlanRevision } from "../../../../packages/pi-openspec-x/src/plan-revision.ts";

const fixture = path.resolve(process.argv[2]!);
const project = path.join(fixture, "project");
const read = (name: string) => fs.readFileSync(path.join(fixture, name));
const hash = (name: string) =>
  createHash("sha256").update(read(name)).digest("hex");
const object = (file: string) => JSON.parse(String(read(file)));
const jsonl = (file: string) =>
  String(read(file))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
const records = fs
  .readdirSync(path.join(fixture, "sessions"))
  .filter((name) => name.endsWith(".jsonl"));
assert.equal(records.length, 1);
const sessionFile = `sessions/${records[0]}`;
const session = jsonl(sessionFile);
const explore = session.findIndex(
  (row) => row.customType === "pi-openspec-x/explore-input",
);
const formal = session.findIndex(
  (row) => row.customType === "pi-openspec-x/plan-create-start",
);
assert(explore >= 0 && formal > explore);
assert.match(
  session[explore].content,
  /^A fixture needs a new root status\.txt;/,
);
assert.equal(
  session.filter((row) => row.customType === "pi-openspec-x/plan-create-start")
    .length,
  1,
);
assert.equal(String(read("record/after-explore.git")), "");
assert.equal(
  String(read("record/after-explore.openspec")).trim(),
  `${project}/openspec/config.yaml`,
);
const resultFor = (name: string) =>
  session
    .map((row, index) => ({ row, index }))
    .filter(
      ({ row }) => row.message?.toolName === name && !row.message.isError,
    );
const created = resultFor("opsx_create_plan_change");
assert.equal(created.length, 1);
assert(created[0]!.index > formal);
const changeId = created[0]!.row.message.details.changeId;
assert.deepEqual(
  fs.readdirSync(path.join(project, "openspec", "changes")).sort(),
  [changeId, "archive"].sort(),
);
const approved = resultFor("opsx_review_spec").filter(
  ({ row }) => row.message.details?.result?.verdict === "OKAY",
);
assert.equal(approved.length, 1);
assert(approved[0]!.index > created[0]!.index);
assert(
  !session
    .slice(formal, approved[0]!.index)
    .some(
      (row) =>
        row.message?.role === "user" ||
        row.customType === "pi-openspec-x/plan-start",
    ),
);
const { revisionHash } = readPlanRevision(project, changeId);
const reviewFile = `project/.pi/opsx/reviews/${changeId}-${revisionHash}.json`;
const review = object(reviewFile);
assert.equal(approved[0]!.row.message.details.revisionHash, revisionHash);
assert.equal(
  review.data.source.runId,
  approved[0]!.row.message.details.result.runId,
);
assert.equal(review.data.verdict, "OKAY");
assert.equal(review.projectRoot, project);
const toolResults = session.filter((row) => row.message?.role === "toolResult");
assert(!toolResults.some((row) => row.message.toolName === "create_goal"));
assert(!fs.existsSync(path.join(project, "status.txt")));
assert.equal(
  execFileSync("git", ["diff", "--name-only"], {
    cwd: project,
    encoding: "utf8",
  }),
  "",
);
const untracked = execFileSync(
  "git",
  ["ls-files", "--others", "--exclude-standard"],
  { cwd: project, encoding: "utf8" },
)
  .trim()
  .split("\n");
assert(
  untracked.every((file) => file.startsWith(`openspec/changes/${changeId}/`)),
);
for (const name of ["auth.json", "models.json"])
  assert(!fs.existsSync(path.join(fixture, "agent", name)));
for (const name of ["pi-exit", "recorder-exit", "replay-exit"])
  assert.equal(String(read(`record/${name}`)).trim(), "0");
const cast = jsonl("record/session.cast");
assert.equal(cast[0].version, 2);
assert(cast.some((row) => row[1] === "o"));
assert.match(
  String(read("record/replay-2.txt")),
  /Created and bound via opsx_create_plan_change/,
);
assert.match(
  String(read("record/replay-2.txt")),
  /Independent final review returned OKAY/,
);
console.log(
  JSON.stringify(
    {
      fixture,
      changeId,
      revisionHash,
      reviewSource: review.data.source,
      entries: {
        explore: session[explore].id,
        formal: session[formal].id,
        create: created[0]!.row.id,
        review: approved[0]!.row.id,
      },
      visualMarkers: object("record/visual-markers.json"),
      originals: Object.fromEntries(
        [
          sessionFile,
          reviewFile,
          "launch.sh",
          "record/session.cast",
          "record/replay-2.txt",
          "record/10-explore.txt",
          "record/20-reviewed.txt",
        ].map((file) => [file, hash(file)]),
      ),
    },
    null,
    2,
  ),
);
