import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { tierFeatureRefusal, getTierLimits } from "./pure.js";

/**
 * Tarifní brány na funkce, ne jen na počty. (TODO-524)
 *
 * Nástroje na fáze nasazení, šablony, opakování, štítky a hromadné operace
 * běžely bez jediné kontroly tarifu, takže agent uživateli na free tarifu
 * něco založil, ohlásil úspěch, a v aplikaci to nikdo nenašel ani nesmazal.
 * Platí poučka z appky: tarifní funkce se musí vypnout, ne jen schovat.
 */

const toolsDir = dirname(fileURLToPath(import.meta.url));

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

describe("nástroje placených funkcí se ptají na tarif", () => {
  const GATED = [
    ["tags.ts", "createTag", "hasTags"],
    ["taskTemplates.ts", "createTaskTemplate", "hasTaskTemplates"],
    ["deploymentStages.ts", "createDeploymentStage", "hasDeploymentStages"],
    ["tasks.ts", "bulkUpdateTasks", "hasBulkActions"],
    ["tasks.ts", "bulkDeleteTasks", "hasBulkActions"],
  ] as const;

  for (const [file, fn, feature] of GATED) {
    it(`${fn} žádá ${feature}`, () => {
      const source = readFileSync(join(toolsDir, file), "utf8");
      const start = source.indexOf(`async function ${fn}(`);
      expect(start, `${fn} v ${file} nenalezena`).toBeGreaterThan(-1);
      const body = source.slice(start, source.indexOf("\n}\n", start));
      expect(body).toContain(`assertTierFeature("${feature}")`);
    });
  }

  it("zakládání opakovaného úkolu se ptá taky", () => {
    const source = readFileSync(join(toolsDir, "tasks.ts"), "utf8");
    const start = source.indexOf("async function createTask(");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    expect(body).toContain('assertTierFeature("hasRecurringTasks")');
    // A jen tehdy, když o opakování vážně jde: obyčejný úkol se na relay ptát nemá.
    expect(body).toContain('args.recurrenceType !== "none"');
  });

  it("sdílené uploady příloh kontrolují tarif účtu", () => {
    const shared = readFileSync(join(toolsDir, "shared.ts"), "utf8");
    // Obě cesty: příloha úkolu i příloha poznámky.
    expect(shared.match(/readAccountTier\(\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(shared).toContain("tierAttachmentRefusal");
  });

  it("detektor by poznal chybějící bránu", () => {
    const sample = "async function createThing(evolu) {\n  return 1;\n}\n";
    expect(sample.includes('assertTierFeature("hasTags")')).toBe(false);
  });
});

describe("žádný nástroj placené funkce bránu neobchází", () => {
  it("každý soubor, co volá assertTierFeature, ho má i naimportovaný", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(toolsDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
      const source = readFileSync(join(toolsDir, file), "utf8");
      if (!source.includes("assertTierFeature(")) continue;
      if (file === "tierWarning.ts") continue;
      if (!/import \{[^}]*assertTierFeature[^}]*\} from "\.\/tierWarning\.js"/.test(source)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
