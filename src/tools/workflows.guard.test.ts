import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** What every workflow has to keep, whichever is added next. (TODO-562) */

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const workflows = readdirSync(DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((file) => ({
    file,
    lines: readFileSync(join(DIR, file), "utf8").split("\n").filter((l) => !l.trim().startsWith("#")),
  }));

it("finds the workflows at all", () => {
  expect(workflows.map((w) => w.file)).toEqual(expect.arrayContaining(["ci.yml", "release.yml"]));
});

describe.each(workflows)("$file", ({ lines }) => {
  it("pins every action to a commit and says which version it is", () => {
    const uses = lines.filter((l) => /\buses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.filter((l) => !/uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(l))).toEqual([]);
  });

  it("limits the token and parallel runs for the whole workflow", () => {
    expect(lines).toContain("permissions:");
    expect(lines).toContain("concurrency:");
  });

  it("installs from the lockfile", () => {
    expect(lines.filter((l) => /npm (install|i)\b(?! -g )/.test(l))).toEqual([]);
    expect(lines.some((l) => /npm ci\b/.test(l))).toBe(true);
  });
});
