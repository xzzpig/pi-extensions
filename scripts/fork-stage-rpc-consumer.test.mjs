import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { stageRpcConsumer } from "./fork-stage-rpc-consumer.mjs";
for (const dir of ["pi-starline", "pi-goal-x", "pi-openspec-x"])
  test(dir, (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const root = path.join(temp, dir),
      out = path.join(root, "dist-pkg"),
      name = "@xzzpig/pi-rpc";
    const put = (file, value = "") => {
      const dest = path.join(temp, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, value);
    };
    const pkg = JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dirname, "../packages", dir, "package.json"),
      ),
    );
    pkg.files = ["extensions"];
    put(dir + "/package.json", JSON.stringify(pkg));
    const base = dir + (dir === "pi-starline" ? "" : "/dist-pkg");
    put(base + "/extensions/index.ts", "entry");
    if (dir === "pi-starline") {
      put(base + "/LICENSE");
      put(base + "/README.md");
    } else {
      put(base + "/package.json", JSON.stringify(pkg));
      put(base + "/node_modules/@xzzpig/pi-components/dist/src/diff.js");
    }
    put(
      "pi-rpc/package.json",
      JSON.stringify({
        name,
        version: "1.0.0",
        private: true,
        exports: { ".": "./src/index.ts" },
      }),
    );
    put("pi-rpc/dist/src/index.js");
    put("pi-rpc/dist/src/index.d.ts");
    stageRpcConsumer(root);
    const bundle = path.join(out, "node_modules", name);
    assert(!fs.lstatSync(bundle).isSymbolicLink());
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(bundle, "package.json"))).exports[
        "."
      ].default,
      "./dist/src/index.js",
    );
    assert.equal(
      fs.readFileSync(path.join(out, "extensions/index.ts"), "utf8"),
      "entry",
    );
    assert.equal(
      fs.existsSync(
        path.join(out, "node_modules/@xzzpig/pi-components/dist/src/diff.js"),
      ),
      dir !== "pi-starline",
    );
  });
