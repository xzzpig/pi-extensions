import { test, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { prepareSchema, deriveSchema } from "../src/requirements-schema.ts";
test("隔离用户目录：原生 CLI 解析派生依赖，不改现有变更", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-schema-"));
  const env = {
    ...process.env,
    OPENSPEC_TELEMETRY: "0",
    XDG_DATA_HOME: path.join(cwd, "data"),
    PI_CODING_AGENT_DIR: path.join(cwd, "pi"),
  };
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync("openspec", [...args, "--json"], {
        cwd,
        env,
        encoding: "utf8",
      }),
    );
  try {
    fs.mkdirSync(path.join(cwd, "openspec/changes"), { recursive: true });
    const config = path.join(cwd, "openspec/config.yaml");
    fs.writeFileSync(config, "schema: alternative\n");
    expect(await prepareSchema(cwd, undefined, env)).toBeUndefined();
    fs.writeFileSync(config, "schema: spec-driven\n");
    cli("new", "change", "old");
    const name = (await prepareSchema(cwd, undefined, env))!;
    expect(name).toBe("opsx-spec-driven");
    expect(await prepareSchema(cwd, undefined, env)).toBe(name);
    cli("new", "change", "demo", "--schema", name);
    const status = () => cli("status", "--change", "demo");
    expect(status().artifacts).toMatchObject([
      { id: "requirements", status: "ready" },
      { id: "proposal", status: "blocked", requires: ["requirements"] },
      { id: "specs", requires: ["proposal"] },
      { id: "design", requires: ["proposal"] },
      { id: "tasks", requires: ["specs", "design"] },
    ]);
    expect(
      cli("instructions", "requirements", "--change", "demo").outputPath,
    ).toBe("requirements.md");
    fs.writeFileSync(
      path.join(cwd, "openspec/changes/demo/requirements.md"),
      "ok",
    );
    expect(status().artifacts[1].status).toBe("ready");
    expect(status().applyRequires).toEqual(["tasks"]);
    expect(cli("status", "--change", "old").schemaName).toBe("spec-driven");
    const link = path.join(env.XDG_DATA_HOME, "openspec/schemas", name);
    const current = fs.readlinkSync(link);
    const previous = current.replace(/\/[a-f0-9]{64}\//, `/${"0".repeat(64)}/`);
    fs.unlinkSync(link);
    fs.symlinkSync(previous, link);
    await prepareSchema(cwd, undefined, env);
    expect(fs.readlinkSync(link)).toBe(current);
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    await expect(prepareSchema(cwd, undefined, env)).rejects.toThrow(/同名/);
    expect(fs.readFileSync(config, "utf8")).toBe("schema: spec-driven\n");
    expect(() => deriveSchema("name: wrong")).toThrow();
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}, 90000);
