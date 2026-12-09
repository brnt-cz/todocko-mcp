/**
 * Reading the app's schema out of its own source. (TODO-112, TODO-510)
 *
 * Shared by `schemaParity.test.ts` and `scripts/update-schema-snapshot.mjs`,
 * so the snapshot is produced by the same parser that checks it.
 */
import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Where the app's checkout is, as a sibling of this repository.
 *
 * In a git worktree the sibling of the *worktree* is somewhere under
 * /var/tmp, so the lookup follows `.git` back to the main checkout first.
 * `TODOCKO_APP_DIR` overrides both.
 */
export function findAppDb(): string {
  const fromEnv = process.env.TODOCKO_APP_DIR;
  if (fromEnv) return resolve(fromEnv, "src/db");
  const repo = resolve(import.meta.dirname, "..");
  const dotGit = resolve(repo, ".git");
  let main = repo;
  if (existsSync(dotGit) && statSync(dotGit).isFile()) {
    const gitdir = readFileSync(dotGit, "utf-8").replace(/^gitdir:\s*/, "").trim();
    const marker = gitdir.lastIndexOf("/.git/");
    if (marker > 0) main = gitdir.slice(0, marker);
  }
  return resolve(main, "../todocko/src/db");
}

export function appIsPresent(appDb: string): boolean {
  return existsSync(resolve(appDb, "appSchema.ts"));
}

/** The body of the first `{...}` block after `marker`, comments stripped. */
function objectBody(src: string, marker: string): string {
  const open = src.indexOf("{", src.indexOf(marker));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) {
      return src
        .slice(open + 1, i)
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "");
    }
  }
  throw new Error(`Unbalanced braces after ${marker}`);
}

/**
 * Sloupce i s jejich typem, jak jsou napsané ve zdroji. (TODO-515)
 *
 * `parseAppSchema` vrací jen jména, takže `title: String` proti
 * `title: NonEmptyTrimmedString100` projde jako shoda — a právě tahle
 * dvojice je ten případ, kdy MCP zapíše hodnotu, kterou appka odmítne.
 * Porovnávat běhové typy nejde: Evolu v `name` nese nejvnitřnější brand
 * (`MaxLength100`), ne alias ze zdroje. Obě strany se proto čtou ze zdroje
 * stejným parserem.
 */
export function parseSchemaTypes(
  dir: string,
  file: string,
  exportName: string,
): Record<string, Record<string, string>> {
  const source = readFileSync(resolve(dir, file), "utf-8");
  // Aliasy z importů se překládají zpět: appka má `String as EString`,
  // takže bez tohohle by každý textový sloupec vypadal jako rozdíl.
  const aliases = new Map<string, string>();
  for (const imp of source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}/g)) {
    for (const part of imp[1]!.split(",")) {
      const m = /^\s*(\w+)\s+as\s+(\w+)\s*$/.exec(part);
      if (m) aliases.set(m[2]!, m[1]!);
    }
  }
  const canonical = (type: string): string =>
    type.replace(/\b\w+\b/g, (word) => aliases.get(word) ?? word);
  const body = objectBody(source, exportName);
  const tables: Record<string, Record<string, string>> = {};
  for (const match of body.matchAll(/(\w+)\s*:\s*\{/g)) {
    const start = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;
    for (let i = start; i < body.length; i++) {
      if (body[i] === "{") depth++;
      else if (body[i] === "}" && --depth === 0) {
        const inner = body.slice(start + 1, i);
        const columns: Record<string, string> = {};
        // `name: Type,` nebo `name: nullOr(Type),`; závorky se berou celé.
        for (const col of inner.matchAll(/(\w+)\s*:\s*([^,\n]+?)\s*,?\s*(?:\n|$)/g)) {
          const type = col[2]!.trim();
          if (!type || type.endsWith("{")) continue;
          columns[col[1]!] = canonical(type);
        }
        tables[match[1]!] = columns;
        break;
      }
    }
  }
  return tables;
}

/** Column names of every table in one of the app's schema objects. */
export function parseAppSchema(
  appDb: string,
  file: string,
  exportName: string,
): Record<string, string[]> {
  const body = objectBody(readFileSync(resolve(appDb, file), "utf-8"), exportName);
  const tables: Record<string, string[]> = {};
  for (const match of body.matchAll(/(\w+)\s*:\s*\{/g)) {
    const start = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;
    for (let i = start; i < body.length; i++) {
      if (body[i] === "{") depth++;
      else if (body[i] === "}" && --depth === 0) {
        // Only top-level tables: a nested block is inside one already counted.
        if (!(match[1] in tables) || start > 0) {
          tables[match[1]] = [...body.slice(start + 1, i).matchAll(/(\w+)\s*:/g)]
            .map((m) => m[1])
            .sort();
        }
        break;
      }
    }
  }
  return tables;
}

/** Both of the app's schemas, in the shape the snapshot stores. */
export function parseBothSchemas(appDb: string): {
  AppOwner: Record<string, string[]>;
  Project: Record<string, string[]>;
} {
  return {
    AppOwner: parseAppSchema(appDb, "appSchema.ts", "export const AppOwnerSchema"),
    Project: parseAppSchema(appDb, "projectSchema.ts", "export const ProjectSchema"),
  };
}

/**
 * The account settings the app syncs, from `src/db/appSettings.ts`.
 *
 * In the snapshot for the same reason as the schema: the test that compares
 * them used to read the app's source and `return` when it was absent, which
 * reported as a pass. (TODO-510)
 */
export function parseSyncedSettingKeys(appDb: string): string[] {
  const source = readFileSync(resolve(appDb, "appSettings.ts"), "utf-8");
  const block = /SYNCED_SETTING_KEYS = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? "";
  return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}
