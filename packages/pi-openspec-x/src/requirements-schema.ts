import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { parse, stringify } from "yaml";
import { resolveAgentDir } from "./agent-dir.ts";
import { probeOpenspecVersion, runOpenspecJson, whichSchema } from "./cli.ts";

const name = "opsx-spec-driven";
const requirement = {
  id: "requirements",
  generates: "requirements.md",
  description: "用户已确认的需求",
  template: "requirements.md",
  instruction:
    "只使用用户批准的正文。已有文件不得重新生成；在 OPSX 中修改须通过 opsx_update_requirements 展示差异并取得用户批准。",
  requires: [],
};
export function deriveSchema(source: string) {
  const schema = parse(source);
  const artifacts = schema?.artifacts;
  if (
    schema?.name !== "spec-driven" ||
    !Array.isArray(artifacts) ||
    !["proposal", "specs", "design", "tasks"].every((id) =>
      artifacts.some((a) => a.id === id),
    ) ||
    !Array.isArray(schema.apply?.requires) ||
    artifacts.some(
      (a) =>
        a.id === "requirements" ||
        a.generates === requirement.generates ||
        !Array.isArray(a.requires) ||
        a.requires.includes("requirements"),
    )
  )
    throw new Error("内置 spec-driven 结构不兼容");
  artifacts.find((a) => a.id === "proposal").requires.push("requirements");
  schema.name = name;
  artifacts.unshift(requirement);
  return stringify(schema);
}

function linkTargetStatus(link: string) {
  try {
    fs.statSync(link);
    return "目标存在";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? "目标不存在"
      : `无法判断目标状态（${code ?? "未知错误"}）`;
  }
}

export async function prepareSchema(
  cwd: string,
  signal?: AbortSignal,
  env = process.env,
) {
  const options = { cwd, signal, env };
  const config = path.join(
    cwd,
    fs.existsSync(path.join(cwd, "openspec/config.yaml"))
      ? "openspec/config.yaml"
      : "openspec/config.yml",
  );
  if (
    fs.existsSync(config) &&
    (parse(fs.readFileSync(config, "utf8"))?.schema ?? "spec-driven") !==
      "spec-driven"
  )
    return;
  const base = await whichSchema("spec-driven", options);
  if (base.source !== "package") return;
  const home = path.join(
    env.XDG_DATA_HOME || path.join(homedir(), ".local/share"),
    "openspec/schemas",
  );
  const link = path.join(home, name);
  if (
    fs.lstatSync(path.join(cwd, "openspec/schemas", name), {
      throwIfNoEntry: false,
    })
  )
    throw new Error("项目中已有同名 Schema");
  const cache = path.resolve(
    resolveAgentDir(env),
    "cache/pi-openspec-x/schemas",
  );
  const existing = fs.lstatSync(link, { throwIfNoEntry: false });
  const old = existing?.isSymbolicLink() ? fs.readlinkSync(link) : undefined;
  if (
    existing &&
    (!old ||
      !/^\d[^/]*\/[a-f0-9]{64}\/opsx-spec-driven$/.test(
        path.relative(cache, old),
      ))
  ) {
    const kind = existing.isDirectory()
      ? "目录"
      : existing.isFile()
        ? "普通文件"
        : "其他对象";
    const detail =
      old === undefined
        ? kind
        : `符号链接（${linkTargetStatus(link)}）\n链接目标：${JSON.stringify(old)}`;
    throw new Error(
      `用户目录中已有非 OPSX 管理的同名 Schema\n入口：${JSON.stringify(path.resolve(link))}\n类型：${detail}`,
    );
  }
  const files = new Map<string, string>([
    [
      "schema.yaml",
      deriveSchema(
        fs.readFileSync(path.join(base.path, "schema.yaml"), "utf8"),
      ),
    ],
  ]);
  const templates = path.join(base.path, "templates");
  for (const relative of fs
    .readdirSync(templates, { recursive: true, encoding: "utf8" })
    .sort()) {
    const source = path.join(templates, relative);
    if (fs.lstatSync(source).isFile())
      files.set(`templates/${relative}`, fs.readFileSync(source, "utf8"));
  }
  if (files.has("templates/requirements.md"))
    throw new Error("基础模板已有 requirements.md");
  files.set("templates/requirements.md", "# 用户确认的需求\n");
  const hash = createHash("sha256")
    .update(JSON.stringify([...files]))
    .digest("hex");
  const target = path.join(
    cache,
    await probeOpenspecVersion(options),
    hash,
    name,
  );
  for (const [relative, content] of files) {
    const dest = path.join(target, relative);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest)) fs.writeFileSync(dest, content, { flag: "wx" });
    else if (fs.readFileSync(dest, "utf8") !== content)
      throw new Error("派生缓存内容不匹配");
  }
  fs.mkdirSync(home, { recursive: true });
  function switchTo(next: string) {
    const temp = `${link}.${randomUUID()}`;
    fs.symlinkSync(next, temp);
    try {
      fs.renameSync(temp, link);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  signal?.throwIfAborted();
  if (!old) fs.symlinkSync(target, link);
  else if (old !== target) {
    if (fs.readlinkSync(link) !== old) throw new Error("入口已改变");
    switchTo(target);
  }
  try {
    const actual = await whichSchema(name, options);
    if (
      fs.realpathSync(actual.path) !== fs.realpathSync(target) ||
      !(
        await runOpenspecJson<{ valid: boolean }>(
          ["schema", "validate", name, "--json"],
          options,
        )
      ).valid
    )
      throw new Error("派生 Schema 未通过 CLI 验证");
    return name;
  } catch (error) {
    if (
      old !== target &&
      fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() &&
      fs.readlinkSync(link) === target
    ) {
      if (old) switchTo(old);
      else fs.unlinkSync(link);
    }
    throw error;
  }
}
