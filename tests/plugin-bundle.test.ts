import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The Paseo daemon (0.20 and later) compiles `index.server.ts` into one script and runs it with `eval`. It refuses a module
 * outside `client/`, `server/` and `shared/`, and the script has no `import.meta`. This walks the same import graph.
 */
const ROOT = join(__dirname, "..");
const ALLOWED = new Set(["client", "server", "shared"]);
const EXTENSIONS = ["", ".ts", ".tsx", ".mjs", ".mts", ".js", "/index.ts", "/index.tsx"];

function resolveImport(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  // A `.mjs` specifier may be answered by a `.d.mts` next to it for types, but the module itself is the `.mjs` file.
  for (const ext of EXTENSIONS) if (existsSync(base + ext) && !base.endsWith(sep)) return base + ext;
  return null;
}

async function walk(entry: string) {
  const seen = new Set<string>();
  const outside: string[] = [];
  const importMeta: string[] = [];
  const packages = new Set<string>();
  const pending = [entry];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = relative(ROOT, file).split(sep);
    if (file !== entry && !ALLOWED.has(rel[0]!)) outside.push(rel.join("/"));
    const text = await readFile(file, "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) importMeta.push(rel.join("/"));
      node.forEachChild(visit);
    };
    visit(source);
    // Type-only imports are erased and need no module in the bundle.
    for (const statement of source.statements) {
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))) continue;
      const specifier = ts.isImportDeclaration(statement) ? statement.moduleSpecifier : statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      if (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) continue;
      if (ts.isExportDeclaration(statement) && statement.isTypeOnly) continue;
      if (!specifier.text.startsWith(".")) {
        if (!specifier.text.startsWith("node:")) packages.add(specifier.text);
        continue;
      }
      const target = resolveImport(file, specifier.text);
      if (target) pending.push(target);
    }
  }
  return { seen, outside, importMeta, packages };
}

describe("the server bundle of the plugin", () => {
  it("imports only modules under client/, server/ and shared/", async () => {
    const { outside, seen } = await walk(join(ROOT, "index.server.ts"));
    expect(seen.size).toBeGreaterThan(20);
    expect(outside).toEqual([]);
  });

  it("imports no package that a Git install, which has no node_modules, would not have", async () => {
    const { packages } = await walk(join(ROOT, "index.server.ts"));
    // The daemon gives these to every plugin.
    expect([...packages].filter((name) => name !== "zod" && !name.startsWith("@getpaseo/plugin"))).toEqual([]);
  });

  it("holds the fflate file as the release has it", async () => {
    const copy = join(ROOT, "server", "third-party", "fflate");
    const file = await readFile(join(copy, "browser.js"));
    const note = await readFile(join(copy, "README.md"), "utf8");
    const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as { devDependencies: Record<string, string> };
    expect(note).toContain(`# fflate ${manifest.devDependencies.fflate}\n`);
    expect(note).toContain(`sha256: \`${createHash("sha256").update(file).digest("hex")}\``);
    expect(file.equals(await readFile(join(ROOT, "node_modules", "fflate", "esm", "browser.js")))).toBe(true);
  });

  it("does not use import.meta, which the daemon's script has not", async () => {
    const { importMeta } = await walk(join(ROOT, "index.server.ts"));
    expect(importMeta).toEqual([]);
  });

  it("declares a Paseo range that holds the fork daemon (0.20) and the older 0.16 line", async () => {
    const manifest = JSON.parse(await readFile(join(ROOT, "paseo-plugin.json"), "utf8")) as { requirements: { paseo: string } };
    expect(manifest.requirements.paseo).toBe(">=0.16.0 <0.21.0");
  });
});
