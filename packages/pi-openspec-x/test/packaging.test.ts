import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

/** Include type edges: users run the published TypeScript entry, not a bundle. */
function localImports(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(path.join(root, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const imports: string[] = [];
  function visit(node: ts.Node) {
    let value: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      value = node.moduleSpecifier;
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    )
      value = node.arguments[0];
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      value = node.argument.literal;
    if (value && ts.isStringLiteralLike(value) && value.text.startsWith("."))
      imports.push(
        path.posix.normalize(
          path.posix.join(path.posix.dirname(file), value.text),
        ),
      );
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

test("published entry's source closure excludes retired flows and test adapters", () => {
  const pkg = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  ) as { pi: { extensions: string[] }; files: string[] };
  expect(pkg.pi.extensions).toEqual(["./index.ts"]);
  const seen = new Set<string>();
  const queue = pkg.pi.extensions.map((file) => path.posix.normalize(file));
  for (const file of queue) {
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...localImports(file));
  }
  const publishedSource = pkg.files.filter(
    (file) => file === "index.ts" || file.startsWith("src"),
  );
  const sourceOnDisk = readdirSync(path.join(root, "src"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `src/${file.split(path.sep).join("/")}`);
  expect([...seen].sort()).toEqual(["index.ts", ...sourceOnDisk].sort());
  expect(publishedSource.sort()).toEqual([...seen].sort());
  expect(publishedSource).not.toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /historical|child-report|human-|task-evidence|worker-verification|flow-store/,
      ),
    ]),
  );
});
