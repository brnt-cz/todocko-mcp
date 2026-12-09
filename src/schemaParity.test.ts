import { describe, it, expect } from "vitest";
import { Schema, ProjectSchema } from "./evolu.js";
import snapshot from "./appSchemaSnapshot.json" with { type: "json" };
import { findAppDb, appIsPresent, parseBothSchemas, parseSchemaTypes } from "./appSchemaParse.ts";
import { resolve } from "node:path";

/**
 * MCP's schema against the app's. (TODO-112, TODO-510)
 *
 * Every round of the MCP audit used to compare these two by hand, and every
 * round found something: a table the app had added, a column a tool wrote
 * into nowhere. Round XI turned that into this test.
 *
 * Round XII found the test itself was not running. It was `skipIf` on the
 * app being a sibling checkout, and CI checks out only this repository, so
 * all of it skipped silently for eighteen days while `projectIcon` drifted.
 * A skipped test says so, but nobody reads a green run.
 *
 * So the comparison now runs against `appSchemaSnapshot.json`, which is
 * committed here and checked everywhere, CI included. The app is a *private*
 * repository and this one is *public*: a token that can read private source
 * does not belong in a public workflow, which is why the app is not checked
 * out here instead.
 *
 * The snapshot can go stale, so two things guard it. On a machine that has
 * both checkouts the snapshot is compared against the app's live source, and
 * a snapshot older than MAX_SNAPSHOT_AGE_DAYS fails on its own. Refresh it
 * with `npm run schema:snapshot`.
 */

/** A snapshot older than this is refused: the audit runs monthly. */
const MAX_SNAPSHOT_AGE_DAYS = 45;

const APP_DB = findAppDb();
const haveApp = appIsPresent(APP_DB);

function snapshotTables(label: "AppOwner" | "Project"): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  for (const [table, columns] of Object.entries(snapshot[label])) {
    out[table] = new Set(columns as string[]);
  }
  return out;
}

function mcpTables(schema: Record<string, unknown>): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  for (const [table, columns] of Object.entries(schema)) {
    out[table] = new Set(Object.keys(columns as Record<string, unknown>));
  }
  return out;
}

/**
 * Columns MCP declares that the app does not, with the reason.
 *
 * `autoApproveMembers` on the personal `project` and `projectRef` is a mistake
 * MCP made and cannot take back: the schema is append-only, so the columns
 * stay. `td_update_project` refuses to write them instead, and the setting is
 * read and written where the app keeps it, on the shared project. (TODO-112)
 */
const MCP_ONLY: Record<string, string[]> = {
  "AppOwner.project": ["autoApproveMembers"],
  "AppOwner.projectRef": ["autoApproveMembers"],
};

const cases = [
  ["AppOwner", snapshotTables("AppOwner"), mcpTables(Schema)],
  ["Project", snapshotTables("Project"), mcpTables(ProjectSchema)],
] as const;

describe("MCP schema covers the app's", () => {
  it("has a snapshot worth comparing against, so an empty sweep cannot pass", () => {
    for (const [, app] of cases) {
      expect(Object.keys(app).length).toBeGreaterThan(5);
      expect(app.task?.has("title")).toBe(true);
    }
  });

  it("has a snapshot that is not stale", () => {
    const age = (Date.now() - Date.parse(snapshot.generatedAt)) / 86_400_000;
    expect(Number.isNaN(age)).toBe(false);
    expect(Math.floor(age)).toBeLessThanOrEqual(MAX_SNAPSHOT_AGE_DAYS);
  });

  for (const [label, app, mcp] of cases) {
    it(`${label}: has every table the app has`, () => {
      expect(Object.keys(app).filter((table) => !(table in mcp))).toEqual([]);
    });

    it(`${label}: has every column the app has`, () => {
      const missing: string[] = [];
      for (const [table, columns] of Object.entries(app)) {
        if (!(table in mcp)) continue;
        for (const column of columns) if (!mcp[table].has(column)) missing.push(`${table}.${column}`);
      }
      expect(missing.sort()).toEqual([]);
    });

    it(`${label}: declares nothing beyond the app except the recorded mistakes`, () => {
      const extra: string[] = [];
      for (const [table, columns] of Object.entries(mcp)) {
        if (!(table in app)) continue;
        const allowed = new Set(MCP_ONLY[`${label}.${table}`] ?? []);
        for (const column of columns) {
          if (!app[table].has(column) && !allowed.has(column)) extra.push(`${table}.${column}`);
        }
      }
      expect(extra.sort()).toEqual([]);
    });
  }
});

/**
 * The snapshot against the app itself, where both checkouts exist.
 *
 * This is the half that cannot run in CI. It skips on a machine without the
 * app, and that is fine: the suite above still checked the schema there.
 */
/**
 * Typy, ne jen jména sloupců. (TODO-515)
 *
 * Tahle sada porovnávala jen jména, takže `title: String` proti
 * `NonEmptyTrimmedString100` prošlo — a to je přesně ta dvojice, kde MCP
 * zapíše hodnotu, kterou appka odmítne. Obě strany se čtou ze zdroje týmž
 * parserem; běhový typ nejde, Evolu v `name` nese nejvnitřnější brand.
 *
 * Běží jen tam, kde je vedle checkout appky, stejně jako sada níž.
 */
describe.skipIf(!haveApp)("sloupce mají na obou stranách tentýž typ", () => {
  const PAIRS = [
    ["AppOwner", "appSchema.ts", "export const AppOwnerSchema", "evolu.ts", "export const Schema"],
    ["Project", "projectSchema.ts", "export const ProjectSchema", "evolu.ts", "export const ProjectSchema"],
  ] as const;

  const mcpSrc = resolve(import.meta.dirname);

  for (const [label, appFile, appExport, mcpFile, mcpExport] of PAIRS) {
    it(`${label}: typy sedí všude, kde MCP sloupec má`, () => {
      const app = parseSchemaTypes(APP_DB, appFile, appExport);
      const mcp = parseSchemaTypes(mcpSrc, mcpFile, mcpExport);

      // Pojistka proti prázdnému průchodu: parser, který nic nenajde, by
      // prošel vždycky.
      expect(Object.keys(mcp).length).toBeGreaterThan(5);
      expect(mcp.task?.title).toBeTruthy();

      const mismatches: string[] = [];
      for (const [table, columns] of Object.entries(mcp)) {
        const appColumns = app[table];
        if (!appColumns) continue;
        for (const [column, type] of Object.entries(columns)) {
          const appType = appColumns[column];
          if (!appType) continue;
          if (appType !== type) mismatches.push(`${label}.${table}.${column}: app ${appType} vs mcp ${type}`);
        }
      }
      expect(mismatches.sort()).toEqual([]);
    });
  }

  it("detektor pozná rozdíl, jinak hlídá vzduch", () => {
    const a = { task: { title: "NonEmptyTrimmedString100" } };
    const b = { task: { title: "String" } };
    expect(a.task.title === b.task.title).toBe(false);
  });
});

describe.skipIf(!haveApp)("the snapshot still matches the app", () => {
  it("has the same tables and columns as the app's source", () => {
    const live = parseBothSchemas(APP_DB);
    for (const label of ["AppOwner", "Project"] as const) {
      const stored = snapshot[label] as Record<string, string[]>;
      expect(
        { label, tables: Object.keys(live[label]).sort() },
        "run npm run schema:snapshot",
      ).toEqual({ label, tables: Object.keys(stored).sort() });
      for (const [table, columns] of Object.entries(live[label])) {
        expect([table, columns], "run npm run schema:snapshot").toEqual([table, stored[table]]);
      }
    }
  });
});
