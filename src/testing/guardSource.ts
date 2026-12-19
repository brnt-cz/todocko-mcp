import { readFileSync, readdirSync, statSync } from "fs";
import { join, dirname, relative } from "path";
import { fileURLToPath } from "url";
import { parseSync } from "rolldown/experimental";

/**
 * Helpers for the guard tests that read source. (TODO-534)
 *
 * The TODO-530 review found the same blind spots over and over:
 * - a `toContain` or regex satisfied by a comment;
 * - a function body cut at `\n}\n`, so an arrow function ending in `};`
 *   swallowed the next function, gate and all;
 * - a check that knew only one shape of a call.
 *
 * TypeScript 7 no longer ships a JavaScript compiler API. So the parser here
 * is oxc, through `rolldown/experimental`. rolldown is already installed as
 * the bundler under vitest, and package.json lists it as a devDependency.
 *
 * Lives in `src/testing/` and is excluded from the build in tsconfig.json.
 */

export const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT_DIR = join(SRC_DIR, "..");

export function readSrc(rel: string): string {
  return readFileSync(join(SRC_DIR, rel), "utf8");
}

export function readRoot(rel: string): string {
  return readFileSync(join(ROOT_DIR, rel), "utf8");
}

/** Every .ts file under src/, relative to src/, tests and this folder excluded. */
export function listSrcFiles({ includeTests = false } = {}): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        if (name === "testing") continue;
        walk(full);
        continue;
      }
      if (!name.endsWith(".ts") || name.endsWith(".d.ts")) continue;
      if (!includeTests && name.endsWith(".test.ts")) continue;
      out.push(relative(SRC_DIR, full));
    }
  };
  walk(SRC_DIR);
  return out.sort();
}

// ESTree node from oxc. Loosely typed on purpose: the tests walk it generically.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Node = any;

export interface Parsed {
  source: string;
  program: Node;
  comments: { start: number; end: number }[];
}

const cache = new Map<string, Parsed>();

/** Parse TypeScript. Throws on a syntax error so a test never reads half a file. */
export function parse(source: string, fileName = "guard.ts"): Parsed {
  const key = fileName + "\0" + source;
  const hit = cache.get(key);
  if (hit) return hit;
  const r = parseSync(fileName, source, { lang: "ts" });
  if (r.errors.length > 0) {
    throw new Error(`${fileName}: ${r.errors[0]!.message}`);
  }
  const parsed = { source, program: r.program, comments: r.comments };
  cache.set(key, parsed);
  return parsed;
}

/**
 * Text of a range with every comment blanked out. Newlines inside comments are
 * kept, so the line numbers in failure messages stay right.
 */
export function textWithoutComments(parsed: Parsed, start = 0, end = parsed.source.length): string {
  let out = "";
  let at = start;
  for (const c of parsed.comments) {
    if (c.end <= start || c.start >= end) continue;
    const from = Math.max(c.start, start);
    const to = Math.min(c.end, end);
    out += parsed.source.slice(at, from) + parsed.source.slice(from, to).replace(/[^\n]/g, "");
    at = to;
  }
  return out + parsed.source.slice(at, end);
}

/** The whole source without comments. */
export function stripComments(source: string, fileName?: string): string {
  return textWithoutComments(parse(source, fileName));
}

/** Depth-first walk over every node. Return false from `visit` to skip children. */
export function walk(node: Node, visit: (n: Node, parent: Node | null) => void | false, parent: Node | null = null): void {
  if (!node || typeof node.type !== "string") return;
  if (visit(node, parent) === false) return;
  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const child of v) if (child && typeof child.type === "string") walk(child, visit, node);
    } else if (v && typeof v.type === "string") {
      walk(v, visit, node);
    }
  }
}

const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function keyName(key: Node): string | undefined {
  if (!key) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

export interface FunctionSite {
  name: string;
  node: Node;
  /** Start and end of the whole function, header included. */
  start: number;
  end: number;
}

/**
 * Every named function: declarations, `const x = () => …`, `const x = function …`,
 * object properties and methods, class methods. Nested ones too.
 */
export function functionsIn(parsed: Parsed): FunctionSite[] {
  const out: FunctionSite[] = [];
  walk(parsed.program, (n) => {
    if (n.type === "FunctionDeclaration" && n.id) {
      out.push({ name: n.id.name, node: n, start: n.start, end: n.end });
    } else if (n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.init && FUNCTION_TYPES.has(n.init.type)) {
      out.push({ name: n.id.name, node: n.init, start: n.start, end: n.end });
    } else if ((n.type === "Property" || n.type === "MethodDefinition") && n.value && FUNCTION_TYPES.has(n.value.type)) {
      const name = keyName(n.key);
      if (name) out.push({ name, node: n.value, start: n.start, end: n.end });
    }
  });
  return out;
}

/** The one function of that name, or a thrown error if there is none or several. */
export function functionNamed(parsed: Parsed, name: string): FunctionSite {
  const found = functionsIn(parsed).filter((f) => f.name === name);
  if (found.length !== 1) {
    throw new Error(`function ${name}: found ${found.length}, expected exactly one`);
  }
  return found[0]!;
}

/** Body text of the one function of that name, comments removed. */
export function functionBody(source: string, name: string, fileName?: string): string {
  const parsed = parse(source, fileName);
  const fn = functionNamed(parsed, name);
  const body = fn.node.body;
  return textWithoutComments(parsed, body.start, body.end);
}

/** `fn(` → fn, `a.fn(` → fn, `a.b.fn(` → fn, `a?.fn(` → fn. */
export function calleeName(call: Node): string | undefined {
  let e = call.callee;
  if (e?.type === "ChainExpression") e = e.expression;
  if (e?.type === "Identifier") return e.name;
  if (e?.type === "MemberExpression" && !e.computed && e.property?.type === "Identifier") return e.property.name;
  return undefined;
}

/** Every call expression under a node. */
export function callsIn(node: Node): Node[] {
  const out: Node[] = [];
  walk(node, (n) => {
    if (n.type === "CallExpression") out.push(n);
  });
  return out;
}

/** 1-based line of an offset, for failure messages. */
export function lineOf(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length;
}
