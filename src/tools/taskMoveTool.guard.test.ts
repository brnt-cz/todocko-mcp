import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { tools } from "./index.js";

/**
 * Jak je přesun poskládaný. (TODO-525)
 *
 * Přenos řádků mezi dvěma instancemi se tu nedá spustit: test nemá ani jednu
 * živou instanci Evolu, natož dvě se sdíleným ownerem. Co se ověřit dá, je
 * to, co by se nejspíš pokazilo při příští úpravě — pořadí kroků a to, že si
 * přesun nezakládá úkoly po svém.
 */

const toolsDir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(toolsDir, "taskMoveTool.ts"), "utf8");

describe("td_move_task je zaregistrovaný", () => {
  it("je ve výčtu nástrojů i se svými povinnými argumenty", () => {
    const tool = tools.find((t) => t.name === "td_move_task");
    expect(tool).toBeDefined();
    expect((tool!.inputSchema as { required?: string[] }).required).toEqual(["taskId", "targetProjectId"]);
  });
});

describe("přesun nic nezakládá po svém", () => {
  it("úkoly v cíli vznikají přes existující nástroje, ne přímým insertem", () => {
    // Zakládání úkolu nese odvození kódu pod zámkem, kontrolu tarifu, zápis
    // do historie a u sdílené instance povinné `{ owner }`. Tři ze čtyř věcí
    // se dají zapomenout tiše.
    expect(source).toContain('handleSharedTool(\n          "td_create_shared_task"');
    expect(source).toContain('handleTaskTool("td_create_task"');
  });

  it("nikde nevolá projectEvolu.insert ani evolu.insert", () => {
    expect(/\.insert\(/.test(source)).toBe(false);
  });
});

describe("pořadí kroků", () => {
  it("zdroj se maže až po kopii", () => {
    const copy = source.indexOf("const moved = await copyRelated(");
    const remove = source.indexOf("for (const id of movingIds) await deleteInSource(");
    expect(copy).toBeGreaterThan(-1);
    expect(remove).toBeGreaterThan(-1);
    // Polovina úkolu v cizím projektu je horší než neúspěšný přesun.
    expect(remove).toBeGreaterThan(copy);
  });

  it("nepovedená kopie uklidí cíl a zdroj nechá být", () => {
    const fn = source.slice(source.indexOf("} catch (error) {"), source.indexOf("// --- 2."));
    expect(fn).toContain("rollback(");
    expect(fn).toContain("nothing was deleted");
  });

  it("rodiče se zakládají dřív než děti", () => {
    // `subtreeInOrder` to zaručuje a má vlastní testy; tady jde o to, že se
    // opravdu použije a že se rodičovo nové id dohledává v mapě.
    expect(source).toContain("subtreeInOrder(");
    expect(source).toContain("parentTaskId: parentId ? idMap.get(parentId) ?? null : null");
  });
});

describe("co se neztratí potichu", () => {
  it("prázdná příloha se počítá jako ztráta, ne jako přenesená", () => {
    expect(source).toContain("losses.droppedEmptyAttachments++");
  });

  it("zahozené přiřazení se počítá taky", () => {
    expect(source).toContain("losses.droppedAssignees++");
  });

  it("ztráty se vracejí volajícímu, ne jen do logu", () => {
    expect(source).toContain("describeLosses(losses)");
    expect(source).toContain("...(note ? { note } : {})");
  });
});

describe("sdílená instance se filtruje ownerem", () => {
  it("čtení sdílených řádků filtruje podle ownerId", () => {
    const reader = source.slice(source.indexOf("function sharedReader"), source.indexOf("export async function handleTaskMoveTool"));
    // Bez toho by se stěhovaly řádky cizích sdílených projektů, které leží
    // v téže instanci vedle sebe.
    expect(reader).toContain('(r.ownerId as string) === ownerId');
  });
});
