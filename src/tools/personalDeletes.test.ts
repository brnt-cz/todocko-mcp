import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every personal delete must check the row exists first. (TODO-523)
 *
 * `evolu.update` writes through `on conflict do update`, so an unknown id
 * does not fail: it inserts a new row carrying `isDeleted`. The tool answers
 * `success: true`, a tombstone for something that never existed syncs to
 * every device, and the user meets it in the bin as an item with no name.
 *
 * The shared twins got `assertRowExists` in TODO-434 and a test to hold it,
 * but that test matched `/^deleteShared/`, so the personal half of the same
 * vice went on unguarded. This is that test for the other half.
 */

const toolsDir = dirname(fileURLToPath(import.meta.url));

/**
 * Deletes that guard themselves another way, each with its reason.
 *
 * Checked by name *and* by what the body does, so an exemption cannot outlive
 * the code that earned it.
 */
const EXEMPT: Record<string, { why: string; proof: RegExp }> = {
  "tasks.ts:deleteTask": {
    why: "reads the task to take its code for the message, and returns if absent",
    proof: /Verify the task exists/,
  },
  "tags.ts:removeTagFromTask": {
    why: "reads the taskTag row and answers 'was not assigned' when there is none",
    proof: /Tag was not assigned to this task/,
  },
  "taskMoveTool.ts:deleteInSource": {
    why: "nemaže samo, předává to `td_delete_task` nebo `td_delete_shared_task`, které řádek kontrolují (TODO-525)",
    proof: /handleTaskTool\("td_delete_task"|handleSharedTool\("td_delete_shared_task"/,
  },
  "userMessages.ts:deleteUserMessage": {
    why: "goes to the relay, not to Evolu, so there is no row to conjure",
    proof: /fetch\(|relay/i,
  },
};

function personalDeletes(): { file: string; name: string; body: string }[] {
  const out: { file: string; name: string; body: string }[] = [];
  for (const file of readdirSync(toolsDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const source = readFileSync(join(toolsDir, file), "utf8");
    const re = /^(?:export )?async function ((?:delete|remove)\w*)\(/gm;
    for (let m = re.exec(source); m; m = re.exec(source)) {
      if (m[1]!.includes("Shared")) continue;
      const end = source.indexOf("\n}\n", m.index);
      out.push({ file, name: m[1]!, body: source.slice(m.index, end === -1 ? undefined : end) });
    }
  }
  return out;
}

describe("personal deletes refuse an id that is not there", () => {
  const deletes = personalDeletes();

  it("finds them at all, so an empty sweep cannot pass", () => {
    // 20 when this was written: 17 guarded here, three exempt below.
    expect(deletes.length).toBeGreaterThanOrEqual(20);
  });

  it("every one either checks the row or is a recorded exception", () => {
    const unchecked = deletes
      .filter((d) => !/assertRowExists\(/.test(d.body) && !(`${d.file}:${d.name}` in EXEMPT))
      .map((d) => `${d.file}:${d.name}`);
    expect(unchecked).toEqual([]);
  });

  it("each exception still does what it was excused for", () => {
    const broken: string[] = [];
    for (const [key, { proof }] of Object.entries(EXEMPT)) {
      const found = deletes.find((d) => `${d.file}:${d.name}` === key);
      if (!found) broken.push(`${key} is gone; drop it from EXEMPT`);
      else if (!proof.test(found.body)) broken.push(`${key} no longer guards itself`);
    }
    expect(broken).toEqual([]);
  });

  it("the detector notices a delete that skips the check", () => {
    const bad = 'async function deleteThing(evolu, args) {\n  evolu.update("thing", { id: args.id });\n}';
    expect(/^(?:export )?async function ((?:delete|remove)\w*)\(/m.test(bad)).toBe(true);
    expect(/assertRowExists\(/.test(bad)).toBe(false);
  });
});
