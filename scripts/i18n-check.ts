/**
 * npm run i18n:check -- [--json]
 * Lists the interface texts that have no English yet: every tr("...") of the web app, and the
 * error messages of the server (fail(..., "...")), which the app translates when it shows them.
 * Exits with 1 when some are missing (the CI runs it).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { EN } from "../apps/web/src/i18n/en.ts";

const ROOT = resolve(import.meta.dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );

const keys = new Map<string, string>(); // text -> where
const dynamic: string[] = [];
function scan(file: string, calls: Set<string>, argIndex: (name: string) => number): void {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const name = n.expression.getText(sf).split(".").pop()!;
      if (calls.has(name)) {
        const a = n.arguments[argIndex(name)];
        const where = `${file.slice(ROOT.length + 1)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
        if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) {
          if (!keys.has(a.text)) keys.set(a.text, where);
        } else if (a && name !== "tr" && name !== "trText")
          dynamic.push(`${where}: ${a.getText(sf).slice(0, 100)}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
for (const f of files(join(ROOT, "apps/web/src"))) scan(f, new Set(["tr", "trText"]), () => 0);
const server = new Set<string>();
for (const f of files(join(ROOT, "apps/server/src"))) {
  const before = new Set(keys.keys());
  scan(f, new Set(["fail", "failed"]), () => 1);
  for (const k of keys.keys()) if (!before.has(k)) server.add(k);
}
// Messages the scan cannot see: the default message of auth.ts failed().
for (const k of ["Mot de passe incorrect"]) (server.add(k), keys.set(k, "apps/server/src/auth.ts"));
// Dynamic messages are translated by SERVER_PATTERNS in apps/web/src/i18n/index.ts.
const missing = [...keys].filter(([k]) => EN[k] === undefined);
const unused = Object.keys(EN).filter((k) => !keys.has(k));
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(Object.fromEntries(missing), null, 1));
} else {
  for (const [k, where] of missing) console.log(`missing  ${where}  ${JSON.stringify(k)}`);
  for (const k of unused) console.log(`unused   ${JSON.stringify(k)}`);
  for (const d of dynamic) console.log(`dynamic  ${d}`);
  console.log(
    `${keys.size} texts (${server.size} from the server), ${missing.length} without English, ${unused.length} unused`,
  );
}
process.exit(missing.length ? 1 : 0);
