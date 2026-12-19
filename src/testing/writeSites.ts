import { parse, walk, calleeName, lineOf, functionsIn, readSrc, listSrcFiles, type Node, type Parsed, type FunctionSite } from "./guardSource.js";

/**
 * Evolu write sites, found by parsing instead of by a regex over the text.
 * (TODO-534)
 *
 * The guard tests used to look for `projectEvolu.insert(` or
 * `const result = evolu.update(`. So a write through any other variable name,
 * through `getProjectEvolu()!` directly, or with the result bound to another
 * name, was invisible to them, and a comment holding the right words passed.
 */

const WRITE_METHODS = new Set(["insert", "update", "upsert"]);

/** Strip `x as T`, `x!`, `(x)` and `x satisfies T`. */
export function unwrap(n: Node): Node {
  while (
    n &&
    (n.type === "TSAsExpression" ||
      n.type === "TSNonNullExpression" ||
      n.type === "ParenthesizedExpression" ||
      n.type === "TSSatisfiesExpression" ||
      n.type === "TSTypeAssertion")
  ) {
    n = n.expression;
  }
  return n;
}

/**
 * `createHash("sha256").update(...)` and friends share the method name with
 * Evolu. They are the only `.update(` calls in src that are not writes, and
 * they are recognised by what the chain starts from, so anything else still
 * counts as a write: a new kind of receiver is flagged, never skipped.
 */
const NOT_EVOLU_ROOTS = new Set(["createHash", "createHmac"]);

function chainRoot(n: Node): Node {
  n = unwrap(n);
  while (n) {
    if (n.type === "MemberExpression") n = unwrap(n.object);
    else if (n.type === "CallExpression") n = unwrap(n.callee);
    else if (n.type === "ChainExpression") n = unwrap(n.expression);
    else break;
  }
  return n;
}

export interface WriteSite {
  file: string;
  line: number;
  method: "insert" | "update" | "upsert";
  /** First argument when it is a string literal, the table. */
  table: string | undefined;
  call: Node;
  /** The receiver with casts and `!` removed. */
  receiver: Node;
  /** Third argument with casts removed: the options object, if any. */
  options: Node | undefined;
  /** The call is itself an argument of `assertMutation(...)`. */
  inAssertMutation: boolean;
  /** Outermost named function holding the call, if any. */
  enclosing: FunctionSite | undefined;
}

function objectKeys(obj: Node): string[] {
  if (obj?.type !== "ObjectExpression") return [];
  const out: string[] = [];
  for (const p of obj.properties) {
    if (p.type !== "Property" || p.computed) continue;
    if (p.key?.type === "Identifier") out.push(p.key.name);
    else if (p.key?.type === "Literal" && typeof p.key.value === "string") out.push(p.key.value);
  }
  return out;
}

/** The value of a non-computed property of an object literal, or undefined. */
export function propertyValue(obj: Node, key: string): Node | undefined {
  if (obj?.type !== "ObjectExpression") return undefined;
  for (const p of obj.properties) {
    if (p.type !== "Property" || p.computed) continue;
    const name = p.key?.type === "Identifier" ? p.key.name : p.key?.value;
    if (name === key) return p.value;
  }
  return undefined;
}

export function hasKey(obj: Node, key: string): boolean {
  return objectKeys(unwrap(obj)).includes(key);
}

/** Named functions that are not inside another named function. */
export function outermostFunctions(parsed: Parsed): FunctionSite[] {
  const all = functionsIn(parsed);
  return all.filter((f) => !all.some((g) => g !== f && g.start <= f.start && f.end <= g.end));
}

export function enclosingOf(functions: FunctionSite[], node: Node): FunctionSite | undefined {
  return functions.find((f) => f.start <= node.start && node.end <= f.end);
}

/** Every Evolu write in a parsed file. */
export function writeSitesIn(parsed: Parsed, file: string): WriteSite[] {
  const outer = outermostFunctions(parsed);
  const sites: WriteSite[] = [];
  const parents = new Map<Node, Node | null>();
  walk(parsed.program, (n, parent) => {
    parents.set(n, parent);
    if (n.type !== "CallExpression") return;
    const name = calleeName(n);
    if (!name || !WRITE_METHODS.has(name)) return;
    const callee = n.callee.type === "ChainExpression" ? n.callee.expression : n.callee;
    if (callee.type !== "MemberExpression") return;
    const root = chainRoot(callee.object);
    if (root?.type === "Identifier" && NOT_EVOLU_ROOTS.has(root.name)) return;

    // Climb through casts and parentheses to the call that takes this as an
    // argument, if any.
    let child: Node = n;
    let up = parent;
    while (up && unwrap(up) !== up) {
      child = up;
      up = parents.get(up) ?? null;
    }
    const inAssertMutation =
      up?.type === "CallExpression" && calleeName(up) === "assertMutation" && up.arguments.includes(child);

    const first = n.arguments[0];
    sites.push({
      file,
      line: lineOf(parsed.source, n.start),
      method: name as WriteSite["method"],
      table: first?.type === "Literal" && typeof first.value === "string" ? first.value : undefined,
      call: n,
      receiver: unwrap(callee.object),
      options: n.arguments[2] ? unwrap(n.arguments[2]) : undefined,
      inAssertMutation,
      enclosing: enclosingOf(outer, n),
    });
  });
  return sites;
}

/** A call to `getProjectEvolu()`, with casts and `!` removed. */
function isProjectEvoluCall(n: Node): boolean {
  n = unwrap(n);
  return n?.type === "CallExpression" && calleeName(n) === "getProjectEvolu";
}

/**
 * Writes that go to the shared instance: through any name bound to
 * `getProjectEvolu()` within its function, or through the call itself.
 */
export function sharedWriteSitesIn(parsed: Parsed, file: string): WriteSite[] {
  const scopes: { name: string; start: number; end: number }[] = [];
  const allFunctions = functionsIn(parsed);
  walk(parsed.program, (n) => {
    if (n.type !== "VariableDeclarator" || n.id?.type !== "Identifier" || !isProjectEvoluCall(n.init)) return;
    // Innermost function around the binding; the whole file at top level.
    const around = allFunctions
      .filter((f) => f.start <= n.start && n.end <= f.end)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    scopes.push({ name: n.id.name, start: around?.start ?? 0, end: around?.end ?? parsed.source.length });
  });
  return writeSitesIn(parsed, file).filter((s) => {
    if (isProjectEvoluCall(s.receiver)) return true;
    if (s.receiver?.type !== "Identifier") return false;
    return scopes.some((b) => b.name === s.receiver.name && b.start <= s.call.start && s.call.end <= b.end);
  });
}

export interface SourceFile {
  file: string;
  parsed: Parsed;
}

/** Every source file under src/, parsed. Tests and src/testing excluded. */
export function parsedSources(filter: (file: string) => boolean = () => true): SourceFile[] {
  return listSrcFiles()
    .filter(filter)
    .map((file) => ({ file, parsed: parse(readSrc(file), file) }));
}
