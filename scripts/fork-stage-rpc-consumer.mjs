import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const read = (root) =>
  JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const write = (root, p) =>
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(p, null, 2) + "\n",
  );
const name = "@xzzpig/pi-rpc";
export function stageRpcConsumer(root) {
  const src = read(root),
    out = path.join(root, "dist-pkg");
  if (
    ![
      "@xzzpig/pi-starline",
      "@xzzpig/pi-openspec-x",
      "@xzzpig/pi-goal-x",
    ].includes(src.name) ||
    src.publishConfig?.directory !== "dist-pkg" ||
    !src.bundledDependencies?.includes(name)
  )
    throw new Error("无效 RPC 消费包");
  const rpc = path.resolve(root, "../pi-rpc"),
    lib = read(rpc);
  if (lib.name !== name || !lib.private) throw new Error("无效 RPC 依赖");
  const copy = (a, b) =>
    fs.cpSync(a, b, {
      recursive: true,
      filter: (f) => {
        if (fs.lstatSync(f).isSymbolicLink())
          throw new Error(`拒绝暂存符号链接: ${f}`);
        return true;
      },
    });
  if (src.name === "@xzzpig/pi-starline") {
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out);
    for (const file of [...src.files, "LICENSE", "README.md"])
      copy(path.join(root, file), path.join(out, file));
    delete src.devDependencies;
    delete src.scripts.prepack;
    delete src.publishConfig.directory;
    delete src.publishConfig.linkDirectory;
    write(out, src);
  }
  const p = read(out);
  if (p.name !== src.name) throw new Error("暂存包身份不符");
  const bundle = path.join(out, "node_modules", name);
  copy(path.join(rpc, "dist/src"), path.join(bundle, "dist/src"));
  const exports = {};
  for (const [key, target] of Object.entries(lib.exports)) {
    const entry = "./dist/" + target.slice(2, -3);
    exports[key] = { types: entry + ".d.ts", default: entry + ".js" };
    for (const file of Object.values(exports[key]))
      fs.accessSync(path.join(bundle, file));
  }
  write(bundle, {
    name,
    version: lib.version,
    type: "module",
    private: true,
    exports,
  });
  p.dependencies[name] = lib.version;
  write(out, p);
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  stageRpcConsumer(process.cwd());
