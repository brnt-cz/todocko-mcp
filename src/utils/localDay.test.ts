import { afterEach, describe, expect, it } from "vitest";
import { resolveDate } from "../cli/dates.js";
import { parse, readSrc, walk } from "../testing/guardSource.js";
import { parsedSources } from "../testing/writeSites.js";
import { localDay } from "./localDay.js";

/** "Today" is the user's day, not the one in UTC. (TODO-564) */
describe("localDay", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("is today right after midnight in Prague, when UTC still has yesterday", () => {
    process.env.TZ = "Europe/Prague";
    const justAfterMidnight = new Date("2026-12-30T23:30:00Z");
    expect(justAfterMidnight.toISOString().slice(0, 10)).toBe("2026-12-30");
    expect(localDay(justAfterMidnight)).toBe("2026-12-31");
    expect(resolveDate("today", justAfterMidnight)).toBe("2026-12-31");
    expect(resolveDate("tomorrow", justAfterMidnight)).toBe("2027-01-01");
  });

  it("nobody cuts the day out of toISOString()", () => {
    const cuts: string[] = [];
    for (const { file, parsed } of parsedSources()) {
      walk(parsed.program, (n) => {
        if (n.type !== "CallExpression" || n.callee?.type !== "MemberExpression") return;
        if (!["split", "slice", "substring"].includes(n.callee.property?.name)) return;
        const inner = n.callee.object;
        if (inner?.type === "CallExpression" && inner.callee?.property?.name === "toISOString") cuts.push(file);
      });
    }
    expect(cuts).toEqual([]);
  });
});

describe("requests to the relay", () => {
  it("every fetch gives up after a while", () => {
    const endless: string[] = [];
    let seen = 0;
    for (const { file, parsed } of parsedSources()) {
      walk(parsed.program, (n) => {
        if (n.type !== "CallExpression" || n.callee?.type !== "Identifier" || n.callee.name !== "fetch") return;
        seen++;
        const options = n.arguments[1];
        const has = options?.type === "ObjectExpression" && options.properties.some((p: any) => p.key?.name === "signal");
        if (!has) endless.push(file);
      });
    }
    expect(seen).toBeGreaterThanOrEqual(8);
    expect(endless).toEqual([]);
  });

  it("the guard reads real sources", () => {
    expect(parse(readSrc("tools/gitEvents.ts"), "gitEvents.ts").program).toBeDefined();
  });
});
