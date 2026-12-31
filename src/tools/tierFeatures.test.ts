import { describe, it, expect } from "vitest";
import { parse, readSrc, walk, callsIn, calleeName, functionNamed, textWithoutComments, type Node, type Parsed, type FunctionSite } from "../testing/guardSource.js";
import { writeSitesIn, outermostFunctions } from "../testing/writeSites.js";
import { tierFeatureRefusal, getTierLimits } from "./pure.js";

/**
 * Tarifní brány na funkce, ne jen na počty. (TODO-524)
 *
 * Nástroje na fáze nasazení, šablony, opakování, štítky a hromadné operace
 * běžely bez jediné kontroly tarifu, takže agent uživateli na free tarifu
 * něco založil, ohlásil úspěch, a v aplikaci to nikdo nenašel ani nesmazal.
 * Platí poučka z appky: tarifní funkce se musí vypnout, ne jen schovat.
 */

describe("tierFeatureRefusal", () => {
  it("free tarif nedostane štítky, šablony ani opakování", () => {
    for (const feature of ["hasTags", "hasTaskTemplates", "hasRecurringTasks", "hasBulkActions"] as const) {
      expect(tierFeatureRefusal(feature, "free", true)).toBeTruthy();
    }
  });

  it("pro tarif je dostane, fáze nasazení ale ne", () => {
    expect(tierFeatureRefusal("hasTags", "pro", true)).toBeNull();
    expect(tierFeatureRefusal("hasTaskTemplates", "pro", true)).toBeNull();
    expect(tierFeatureRefusal("hasDeploymentStages", "pro", true)).toBeTruthy();
  });

  it("enterprise dostane všechno", () => {
    for (const feature of ["hasTags", "hasDeploymentStages", "hasSprintMode", "hasGantt"] as const) {
      expect(tierFeatureRefusal(feature, "enterprise", true)).toBeNull();
    }
  });

  it("nenačtený tarif neodmítá, protože není downgrade", () => {
    // Stejné pravidlo jako u příloh: výpadek relaye nesmí srazit platícího
    // uživatele na free. (app TODO-193)
    expect(tierFeatureRefusal("hasTags", null, false)).toBeNull();
    expect(tierFeatureRefusal("hasDeploymentStages", "free", false)).toBeNull();
  });

  it("hláška řekne, který tarif to umí", () => {
    expect(tierFeatureRefusal("hasTags", "free", true)).toContain("pro");
    expect(tierFeatureRefusal("hasDeploymentStages", "pro", true)).toContain("enterprise");
  });

  it("limity sedí s appkou i v počtech, ne jen ve funkcích", () => {
    expect(getTierLimits("free").maxProjects).toBe(1);
    expect(getTierLimits("pro").maxAttachments).toBe(5);
    expect(getTierLimits("enterprise").hasGantt).toBe(true);
    // Neznámý tarif je free, stejně jako v appce.
    expect(getTierLimits("neco-jineho").hasTags).toBe(false);
  });
});

/**
 * `await assertTierFeature("<feature>");` as a statement of the function, in
 * code and before its first write. Parsed since TODO-534: a body cut at
 * "\n}\n" ran an arrow function into the next one, and `toContain` was
 * satisfied by a comment.
 */
function tierGates(parsed: Parsed, fn: FunctionSite, feature: string): Node[] {
  const firstWrite = Math.min(
    ...writeSitesIn(parsed, "x.ts")
      .filter((w) => w.call.start >= fn.start && w.call.end <= fn.end)
      .map((w) => w.call.start),
  );
  const out: Node[] = [];
  walk(fn.node, (n) => {
    const call = n.type === "ExpressionStatement" && n.expression?.type === "AwaitExpression" ? n.expression.argument : undefined;
    if (
      call?.type === "CallExpression" &&
      calleeName(call) === "assertTierFeature" &&
      call.arguments[0]?.type === "Literal" &&
      call.arguments[0].value === feature &&
      n.end <= firstWrite
    ) {
      out.push(n);
    }
  });
  return out;
}

const parsedTool = (file: string) => parse(readSrc(`tools/${file}`), file);

describe("nástroje placených funkcí se ptají na tarif", () => {
  const GATED = [
    ["tags.ts", "createTag", "hasTags"],
    ["taskTemplates.ts", "createTaskTemplate", "hasTaskTemplates"],
    ["deploymentStages.ts", "createDeploymentStage", "hasDeploymentStages"],
    // Shared writes and updates had none. (TODO-563)
    ["tags.ts", "updateTag", "hasTags"],
    ["taskTemplates.ts", "updateTaskTemplate", "hasTaskTemplates"],
    ["deploymentStages.ts", "updateDeploymentStage", "hasDeploymentStages"],
    ["shared.ts", "createSharedTag", "hasTags"],
    ["shared.ts", "updateSharedTag", "hasTags"],
    ["shared.ts", "createSharedDeploymentStage", "hasDeploymentStages"],
    ["shared.ts", "updateSharedDeploymentStage", "hasDeploymentStages"],
    ["shared.ts", "bulkUpdateSharedTasks", "hasBulkActions"],
    ["tasks.ts", "bulkUpdateTasks", "hasBulkActions"],
    ["tasks.ts", "bulkDeleteTasks", "hasBulkActions"],
  ] as const;

  for (const [file, fn, feature] of GATED) {
    it(`${fn} žádá ${feature}`, () => {
      const parsed = parsedTool(file);
      expect(tierGates(parsed, functionNamed(parsed, fn), feature)).not.toHaveLength(0);
    });
  }

  it.each([
    ["tasks.ts", "createTask"],
    ["tasks.ts", "updateTask"],
    ["shared.ts", "createSharedTask"],
    ["shared.ts", "updateSharedTask"],
  ])("opakování se ptá taky: %s %s", (file, fn) => {
    const parsed = parsedTool(file);
    const [gate] = tierGates(parsed, functionNamed(parsed, fn), "hasRecurringTasks");
    expect(gate, `${fn} žádá hasRecurringTasks`).toBeDefined();
    // A jen tehdy, když o opakování vážně jde: obyčejný úkol se na relay ptát
    // nemá. Brána musí ležet v tom `if`, ne jen vedle něj. (TODO-534)
    let guarded = false;
    walk(parsed.program, (n) => {
      if (n.type !== "IfStatement" || !(n.consequent.start <= gate!.start && gate!.end <= n.consequent.end)) return;
      if (textWithoutComments(parsed, n.test.start, n.test.end).includes('args.recurrenceType !== "none"')) guarded = true;
    });
    expect(guarded).toBe(true);
  });

  it("sdílené uploady příloh kontrolují tarif účtu", () => {
    // Obě cesty: příloha úkolu i příloha poznámky. Volání v kódu, ne slovo
    // v komentáři, a každé ve funkci, která si tarif i sama přečte. (TODO-534)
    const parsed = parsedTool("shared.ts");
    const gated = outermostFunctions(parsed).filter((fn) => {
      const names = callsIn(fn.node).map(calleeName);
      return names.includes("tierAttachmentRefusal") && names.includes("readAccountTier");
    });
    expect(gated.map((fn) => fn.name)).toHaveLength(2);
    const refusals = callsIn(parsed.program).filter((c) => calleeName(c) === "tierAttachmentRefusal");
    expect(refusals.length).toBeGreaterThanOrEqual(2);
  });

  it("detektor by poznal chybějící bránu, bránu v komentáři i bránu až po zápisu", () => {
    const gates = (src: string) => {
      const p = parse(src, "probe.ts");
      return tierGates(p, outermostFunctions(p)[0]!, "hasTags").length;
    };
    expect(gates("const createThing = async (evolu) => {\n  return 1;\n};\nasync function next() {\n  await assertTierFeature(\"hasTags\");\n}")).toBe(0);
    expect(gates('async function createThing() {\n  // await assertTierFeature("hasTags");\n}')).toBe(0);
    expect(gates('async function createThing(e) {\n  e.insert("tag", {});\n  await assertTierFeature("hasTags");\n}')).toBe(0);
    expect(gates('async function createThing(e) {\n  await assertTierFeature("hasTags");\n  e.insert("tag", {});\n}')).toBe(1);
  });
});
