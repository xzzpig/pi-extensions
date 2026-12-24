import { assertLoopback } from "./sandbox-runtime-trace.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  workspace,
  capabilities,
  groups,
  runGroups,
  withCopy,
  summary,
} from "./sandbox-runtime-test.mjs";
import { runPackageChecks } from "./release.mjs";
import { checkArchive } from "./release-core.mjs";
const source = fileURLToPath(
  new URL("../packages/sandbox-runtime", import.meta.url),
);

test("copy preserves test discovery and removes private HOME even after exception", () => {
  let dir;
  assert.throws(
    () =>
      withCopy(
        source,
        () => ({}),
        (cwd, env) => {
          dir = path.dirname(cwd);
          assert.notEqual(env.HOME, process.env.HOME);
          assert.ok(fs.readFileSync(path.join(env.HOME, ".bashrc")).length);
          assert.ok(fs.existsSync(path.join(cwd, "node_modules")));
          const [first, rest] = groups(cwd);
          assert.deepEqual(first, ["./test/control-fd.test.ts"]);
          assert.ok(rest.length > 0);
          assert.ok(!rest.includes(first[0]));
          throw Error("deliberate");
        },
      ),
    /deliberate/,
  );
  assert.equal(fs.existsSync(dir), false);
});

test("both groups run; crashes, nonzero exits and later gates take precedence over gaps", () => {
  workspace(source, (root, env) => {
    checkArchive(root);
    const report = path.join(root, "report");
    fs.writeFileSync(report, "");
    const count = () => runGroups(source, env, report, () => ({ status: 0 }));
    assert.deepEqual(count(), { policy: 0, environment: 0, total: 0 });
    const row = (kind) =>
      JSON.stringify({ kind, id: "mixed", part: "step", reason: "fixture" }) +
      "\n";
    fs.writeFileSync(report, row("policy").repeat(2));
    assert.deepEqual(count(), { policy: 1, environment: 0, total: 1 });
    assert.match(summary(count()), /部分验证.*公网策略 1.*环境缺口 0/);
    fs.appendFileSync(report, row("environment"));
    assert.deepEqual(count(), { policy: 1, environment: 1, total: 1 });
    for (const failure of [
      { status: 1 },
      { status: null, signal: "SIGTERM" },
      { error: Error("spawn") },
    ]) {
      let calls = 0;
      assert.throws(
        () =>
          runGroups(source, env, report, () =>
            calls++ === 0 ? failure : { status: 0 },
          ),
        /failed/,
      );
      assert.equal(calls, 2);
    }
    let result, final;
    assert.throws(() => {
      runPackageChecks(
        {
          dir: "sandbox-runtime",
          name: "@xzzpig/sandbox-runtime",
          scripts: { test: "test", prepublishOnly: "build" },
        },
        undefined,
        () => {
          result = 1;
        },
        () => {
          throw Error("later gate");
        },
      );
      final = summary(result);
    }, /later gate/);
    assert.equal(result, 1);
    assert.equal(final, undefined);
  });
});

function runBun(cwd, env, args) {
  const r = spawnSync("bun", args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.error?.message ?? r.stderr);
}

test(
  "mixed registrations retain independent cases, omit dependent hooks only",
  { skip: process.platform !== "linux" },
  () => {
    for (const key of ["proc", "socat", "bwrap"])
      withCopy(
        source,
        () => ({ [key]: "fixture" }),
        (cwd, env, report) => {
          runBun(cwd, env, [
            "test",
            "--reporter=junit",
            "--reporter-outfile=results.xml",
            "./test/sandbox/credential-deny.test.ts",
            "./test/sandbox/mux-proxy-e2e.test.ts",
            "./test/sandbox/proxy-env-vars.test.ts",
            "./test/sandbox/linux-dependency-error.test.ts",
            "./test/sandbox/update-config.test.ts",
          ]);
          const xml = fs.readFileSync(path.join(cwd, "results.xml"), "utf8");
          // Check execution, not just registration or absence from the gap report.
          const darwin = xml
            .split("\n")
            .filter(
              (line) =>
                line.includes("<testcase ") &&
                line.includes('classname="macOS wrapped command'),
            );
          assert.equal(darwin.length, 2);
          for (const entry of darwin) assert.match(entry, /assertions="[1-9]/);
          const gaps = fs.readFileSync(report, "utf8");
          assert.doesNotMatch(
            gaps,
            /credential-deny.test.ts: macOS wrapped command/,
          );
          assert.match(
            gaps,
            /credential-deny.test.ts: credential deny on Linux/,
          );
          const mockGaps = gaps
            .split("\n")
            .filter((line) => line.includes("linux-dependency-error.test.ts:"))
            .map((line) => JSON.parse(line).part);
          assert.deepEqual(mockGaps, key === "proc" ? ["proc"] : []);
          assert.match(gaps, /mux-proxy-e2e/);
          assert.match(gaps, /proxy-env-vars/);
        },
      );
  },
);

test("local fixture validates denial evidence and preserves independent partial assertions", () => {
  withCopy(
    source,
    () => ({ ssh: "fixture" }),
    (cwd, env, report) => {
      runBun(cwd, env, [
        "-e",
        `import assert from 'node:assert/strict';import {gap,checkDenied,assertRejection,maskedOutput,hasZsh,skipSSH,checkSuccess,checkDnsIsolation} from './test/fork-local-checks.ts';
 for(const [status,stdout] of [[7,''],[0,''],[0,'Bad Gateway502'],[0,'403']])assert.throws(()=>checkDenied({status,stdout}));
 checkDenied({status:0,stdout:'Connection blocked by network allowlist\\nSRT_STATUS=403'});
 for (const status of [7,56]) {
  assertRejection({status,stdout:'\\nSRT_STATUS=403',stderr:'diagnostic '+status},'connect');
  for(const stdout of ['', 'failed 403','\\nSRT_STATUS=502']) assert.throws(()=>assertRejection({status,stdout},'connect'));
 }
 assert.throws(()=>assertRejection({status:28,stdout:'\\nSRT_STATUS=403'},'connect'));
 for(const status of [1,null])assert.throws(()=>maskedOutput({status,stdout:'sentinel'}));
 assert.throws(()=>maskedOutput({status:0,stdout:''}));
 for (const body of ['Example Domain','wildcard fixture','local proxy fixture','ok']) {
  checkSuccess({status:0,stdout:body+'200'},body);
  assert.throws(()=>checkSuccess({status:0,stdout:'200'},body));
  for(const [status,suffix] of [[0,'502'],[18,'200'],[0,'301']]) assert.throws(()=>checkSuccess({status,stdout:body+suffix},body));
 }
 for (const [status,stdout,code,size,match] of [[0,'ok502','502',2,true],[0,'200','200',0,false],[0,'PRIVATE200','200',7,false],[52,'000','000',0,false],[7,'','unknown',0,false],[18,'ok200','200',2,true]]) {
  assert.throws(()=>checkSuccess({status,stdout},'ok'),err=>err.message.endsWith('curl exit='+status+', HTTP='+code+', body bytes='+size+', body matched='+match)&&!err.message.includes('PRIVATE'));
 }
 await assert.rejects(checkDnsIsolation(async()=> 'exit 7'),/DNS fixture failed/);
 await assert.rejects(checkDnsIsolation(async cmd=> cmd),/DNS fixture failed/);
 assert.equal(gap('mixed','ssh'),true);assert.equal(gap('mixed','curl'),false);
 await assert.rejects(skipSSH('/dev/null',async()=> 'echo broken'),/unexpected sandbox SSH configuration/);
 // Registration already found zsh. A second lookup via external which must not suppress the body.
 process.env.PATH='';assert.equal(await hasZsh(),true);`,
      ]);
      assert.equal(
        fs.existsSync(path.join(path.dirname(report), "dns-verified")),
        false,
      );
      assert.equal(
        fs.readFileSync(report, "utf8").trim().split("\n").length,
        1,
      );
    },
  );
});

test(
  "missing curl leaves no CA bundles; independent TLS proxy serves its CRL",
  { skip: process.platform !== "linux" },
  () => {
    withCopy(
      source,
      () => ({ curl: "absent" }),
      (cwd, env, report) => {
        const tmp = fs.mkdtempSync(path.join(path.dirname(report), "tls-"));
        runBun(cwd, { ...env, TMPDIR: tmp }, [
          "test",
          "./test/sandbox/tls-terminate-proxy.test.ts",
          "./test/sandbox/request-filter.test.ts",
        ]);
        assert.deepEqual(
          fs.readdirSync(tmp).filter((name) => name.startsWith("srt-ca-")),
          [],
        );
        const rows = fs
          .readFileSync(report, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.ok(
          rows.some((row) => row.id.includes("tls-terminate-proxy.test.ts")),
        );
        assert.ok(
          rows.every(
            (row) => row.kind === "environment" && row.part === "curl",
          ),
        );
      },
    );
  },
);

test(
  "missing combinations use native registrations and do not count disabled Docker cases",
  { skip: process.platform !== "linux" },
  () => {
    for (const key of ["socat", "proc", "bwrap"])
      withCopy(
        source,
        () => ({ [key]: "fixture", bwrap: "fixture", curl: "fixture" }),
        (cwd, env, report) => {
          env.SRT_E2E_DOCKER = "0";
          fs.writeFileSync(
            path.join(cwd, "no-listen.ts"),
            `import {createServer} from 'node:http';const fail=()=>{throw Error('unexpected listener')};Object.getPrototypeOf(createServer()).listen=fail;if(createServer().listen!==fail)throw Error('listener guard not active')`,
          );
          runBun(cwd, env, [
            "test",
            "--preload",
            "./no-listen.ts",
            "./test/sandbox/update-config.test.ts",
            "./test/docker-weak-sandbox.test.ts",
            "./test/sandbox/credential-mask.test.ts",
            "./test/configurable-proxy-ports.test.ts",
            "./test/sandbox/integration.test.ts",
          ]);
          const gaps = fs.readFileSync(report, "utf8");
          assert.doesNotMatch(gaps, /docker-weak/);
          assert.match(gaps, /configurable-proxy-ports/);
          const rows = gaps
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          assert.ok(
            rows.some(
              (row) =>
                row.id.includes("credential-mask.test.ts") &&
                row.part === "curl",
            ),
          );
          assert.ok(rows.some((row) => row.part.split(", ").includes(key)));
        },
      );
  },
);

test(
  "Linux probe matrix treats combined failure as diagnostic and unknown failures as fatal",
  { skip: process.platform !== "linux" },
  () => {
    workspace(source, (root, env) => {
      const binary = path.join(
        root,
        "vendor/seccomp",
        process.arch,
        "apply-seccomp",
      );
      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.writeFileSync(binary, "", { mode: 0o700 });
      const run = (single, listener) =>
        capabilities(root, root, env, (cmd, args) => {
          if (cmd === "bwrap")
            return args.includes("--unshare-net")
              ? { status: 1, stderr: "network namespace unavailable" }
              : single;
          if (cmd === path.join(root, "listener")) return listener;
          assert.equal(cmd, "sh");
          assert.match(args[1], /^command -v [\w-]+$/);
          return { status: 0 };
        });
      const ok = { status: 0 };
      assert.deepEqual(run(ok, ok), {});
      assert.deepEqual(run(ok, { status: 2 }), { listener: "EBUSY" });
      const stderr =
        "Can't mount proc on /newroot/proc: Operation not permitted";
      assert.deepEqual(run({ status: 1, stderr }, ok), { proc: stderr });
      assert.throws(() => run({ status: 1, stderr: "unknown" }, ok), /unknown/);
      assert.throws(
        () => run(ok, { status: 1, stderr: "bad syscall" }),
        /bad syscall/,
      );
    });
  },
);

test("release CLI reports coverage only after all later gates succeed", () =>
  workspace(source, (root, env) => {
    const write = (file, body, mode = 0o600) => {
      const dest = path.join(root, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body, { mode });
    };
    for (const name of ["release", "release-core", "release-publications"])
      write(
        `scripts/${name}.mjs`,
        fs.readFileSync(new URL(`./${name}.mjs`, import.meta.url)),
      );
    write("scripts/release-upstreams.sh", "exit 0");
    write(
      "scripts/fork-changelogs.mjs",
      "export function checkForkChangelogs(){} export function checkForkPackage(){} export function checkPackedForkLog(){}",
    );
    write(
      "scripts/package-startup-e2e.mjs",
      `export const OPSX_HOST_SDK_PACKAGES=[];export function runPackageStartupE2E(){console.log('startup');if(process.env.FAIL_LATE)throw Error('startup failed')}`,
    );
    write(
      "scripts/sandbox-runtime-test.mjs",
      `export function runLocalChecks(){console.log('local step');return {policy:1,environment:Number(process.env.GAPS),total:1+Number(process.env.GAPS)}};export {summary} from ${JSON.stringify(new URL("./sandbox-runtime-test.mjs", import.meta.url).href)}`,
    );
    write("registry.mjs", `globalThis.fetch=async()=>({status:404})`);
    write("versions.json", '{"pi-fixture":"1.0.0"}');
    write(
      "packages/sandbox-runtime/package.json",
      JSON.stringify({
        name: "@xzzpig/sandbox-runtime",
        version: "1.0.0",
        scripts: { test: "bun test" },
      }),
    );
    write(
      "packages/pi-fixture/package.json",
      JSON.stringify({
        name: "@xzzpig/pi-fixture",
        repository: "https://github.com/xzzpig/pi-extensions.git",
        version: "1.0.0",
        dependencies: { "@xzzpig/sandbox-runtime": "1.0.0" },
      }),
    );
    write(
      "bin/pnpm",
      `#!/bin/sh
 case "$1" in
 run) test "$2" = audit:fork-divergence;;
 pack) mkdir package && cp package.json package/ && tar czf "$3/fixture.tgz" package/package.json;;
 *) exit 1;;
 esac\n`,
      0o755,
    );
    for (const [count, fail] of [
      [1, true],
      [1, false],
      [0, false],
    ]) {
      fs.rmSync(path.join(root, "packages/pi-fixture/package"), {
        force: true,
        recursive: true,
      });
      const r = spawnSync(
        process.execPath,
        [
          "--import",
          "./registry.mjs",
          "scripts/release.mjs",
          "--pack",
          "--check-all",
          "--local-sandbox-checks",
        ],
        {
          cwd: root,
          env: {
            ...env,
            CI: "",
            GITHUB_ACTIONS: "",
            GITHUB_STEP_SUMMARY: "",
            PATH: `${root}/bin:${env.PATH}`,
            GAPS: String(count),
            FAIL_LATE: fail ? "1" : "",
          },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      assert.equal(r.status, fail ? 1 : 0, r.stderr);
      assert.match(r.stdout, /local step[\s\S]*startup/, r.stderr);
      if (fail) assert.doesNotMatch(r.stdout, /部分验证|环境跳过/);
      else
        assert.match(
          r.stdout,
          count
            ? /startup\s+sandbox-runtime 部分验证.*公网策略 1.*环境缺口 [1-9]/
            : /startup\s+sandbox-runtime 部分验证.*公网策略 1.*环境缺口 0/,
        );
    }
  }));

test("single-proxy fixtures isolate and restore inherited routes without skipping", () => {
  withCopy(
    source,
    () => ({}),
    (cwd, env, report) => {
      for (const key of [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
      ])
        env[key] = "http://127.0.0.1:1";
      runBun(cwd, env, [
        "-e",
        `import assert from 'node:assert/strict'; import {fixtureProxy} from './test/fork-local-checks.ts';
    const before={...process.env};
    assert.equal(fixtureProxy({http:'http://only:1'}).httpsUrl.hostname,'only');
    assert.equal(fixtureProxy({https:'http://only:1'}).httpUrl,undefined);
    assert.deepEqual({...process.env},before);`,
      ]);
      assert.equal(fs.readFileSync(report, "utf8"), "");
    },
  );
});

test("local copy strips inherited proxy and client settings without changing the host", () => {
  const keys = [
    "http_proxy",
    "HTTPS_PROXY",
    "all_proxy",
    "NO_PROXY",
    "CURL_HOME",
    "XDG_CONFIG_HOME",
    "WGETRC",
  ];
  const previous = { ...process.env };
  try {
    for (const key of keys) process.env[key] = "fixture";
    withCopy(
      source,
      () => ({}),
      (_cwd, env) => {
        for (const key of keys) {
          assert.equal(env[key], undefined);
          assert.equal(process.env[key], "fixture");
        }
      },
    );
  } finally {
    for (const key of keys)
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
  }
});
test("discovery partitions supported suffixes without dependencies", () =>
  workspace(source, (root) => {
    for (const f of [
      "test/control-fd.test.ts",
      "test/nested/a.spec.ts",
      "b_test.mjs",
      "c_spec.jsx",
      "node_modules/d.test.js",
      "other.ts",
    ]) {
      const file = path.join(root, f);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
    }
    assert.deepEqual(groups(root), [
      ["./test/control-fd.test.ts"],
      ["./b_test.mjs", "./c_spec.jsx", "./test/nested/a.spec.ts"],
    ]);
  }));

test("trace rejects external destinations, even alongside loopback", () => {
  const local = 'sa_family=AF_INET, sin_addr=inet_addr("127.0.0.1")';
  assertLoopback(local);
  for (const bad of [
    "",
    local + " htons(53)",
    // Keep rejecting wildcard destinations, including on the sandbox proxy ports.
    '3469  connect(5, {sa_family=AF_INET6, sin6_port=htons(1080), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "::", &sin6_addr), sin6_scope_id=0}, 28 <unfinished ...>',
    'connect(5, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("0.0.0.0")}, 16) = 0',
    local + ' inet_addr("192.0.2.1")',
    'sa_family=AF_INET6, inet_pton(AF_INET6, "2001:db8::1")',
  ])
    assert.throws(() => assertLoopback(bad));
});

test("Bun fixture preserves suite identities, parameters, native skips, hook isolation and asynchronous gaps", () => {
  withCopy(
    source,
    () => ({ curl: "absent", proc: "absent" }),
    (cwd, env, report) => {
      fs.writeFileSync(
        path.join(cwd, "fixture.test.ts"),
        `import {describe as suite,it,beforeAll,afterAll} from 'bun:test'
 import {cases,namedSuites,stepGap,maskedOutput} from './test/fork-local-checks.ts'
 import assert from 'node:assert/strict'
 const describe=namedSuites(suite),file=import.meta.path
 const fail=()=>assert.fail('unavailable body or hook ran')
 const proxy=cases(file,it,'curl');proxy.hook(beforeAll)(fail);proxy.hook(afterAll)(fail)
 describe.if(false)('disabled',()=>describe('nested',()=>proxy.check('native',fail)))
 let ran=0
 describe('outer',()=>{
 for(const label of ['A','B'])describe(label,()=>proxy.check('same',fail))
 for(const param of [1,2])cases(file,it,'proc').check('parameter '+param,fail)
 cases(file,it).steps('mixed',async()=>{await Promise.resolve();assert.equal(maskedOutput({status:0,stdout:'sentinel'}),'sentinel');ran++;assert.ok(stepGap('curl'));assert.ok(stepGap('curl'))})
 cases(file,it).publicOnly()('web',fail)
 cases(file,it).mixed('disabled').if(false)('native skip',fail)
 cases(file,it).mixed('Git SSH handshake')('ssh',()=>{ran++})
 cases(file,it).check('DNS',()=>{ran++})
 });afterAll(()=>assert.equal(ran,3))`,
      );
      runBun(cwd, env, ["test", "./fixture.test.ts"]);
      const rows = fs
        .readFileSync(report, "utf8")
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x));
      assert.deepEqual(
        rows
          .filter((r) => r.kind === "policy")
          .map((r) => r.part)
          .sort(),
        ["Git SSH handshake", "整例：公网访问"],
      );
      assert.deepEqual(
        rows.map((r) => r.id).sort(),
        [
          "A > same",
          "B > same",
          "parameter 1",
          "parameter 2",
          "mixed",
          "mixed",
          "ssh",
          "web",
        ]
          .map((x) => "fixture.test.ts: outer > " + x)
          .sort(),
      );
      assert.deepEqual(
        runGroups(cwd, env, report, () => ({ status: 0 })),
        { environment: 5, policy: 2, total: 7 },
      );
    },
  );
});
