/**
 * Regenerates `src/appSchemaSnapshot.json` from the app's own source.
 *
 * The app is a private repository and this one is public, so its CI cannot
 * check the app out: a token with read access to private source does not
 * belong in a public workflow. The snapshot is how the parity check runs
 * anywhere. (TODO-510)
 *
 * Run it from a machine that has both checkouts:
 *   npm run schema:snapshot
 */
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  findAppDb,
  appIsPresent,
  parseBothSchemas,
  parseSyncedSettingKeys,
} from "../src/appSchemaParse.ts";

const appDb = findAppDb();
if (!appIsPresent(appDb)) {
  console.error(`App schema not found at ${appDb}. Set TODOCKO_APP_DIR to the app checkout.`);
  process.exit(1);
}

const appRoot = resolve(appDb, "../..");
let appCommit = "unknown";
try {
  appCommit = execFileSync("git", ["-C", appRoot, "rev-parse", "--short", "HEAD"], {
    encoding: "utf-8",
  }).trim();
} catch {
  // A checkout without git history still produces a usable snapshot.
}

const { AppOwner, Project } = parseBothSchemas(appDb);
const snapshot = {
  _comment:
    "Generated from the app's schema by scripts/update-schema-snapshot.ts. Do not edit by hand; run npm run schema:snapshot.",
  generatedAt: new Date().toISOString().slice(0, 10),
  appCommit,
  AppOwner,
  Project,
  syncedSettingKeys: parseSyncedSettingKeys(appDb),
};

const out = resolve(import.meta.dirname, "../src/appSchemaSnapshot.json");
writeFileSync(out, JSON.stringify(snapshot, null, 2) + "\n", "utf-8");
console.log(
  `Wrote ${out}: ${Object.keys(AppOwner).length} AppOwner tables, ${Object.keys(Project).length} Project tables, ` +
    `${snapshot.syncedSettingKeys.length} synced setting keys, app at ${appCommit}.`,
);
