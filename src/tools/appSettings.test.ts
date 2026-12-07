import { describe, it, expect } from "vitest";
import { createIdFromString } from "@evolu/common";
import { appSettingRowId } from "../evolu.js";
import { appSettingTools } from "./appSettings.js";
import snapshot from "../appSchemaSnapshot.json" with { type: "json" };
import { findAppDb, appIsPresent, parseSyncedSettingKeys } from "../appSchemaParse.ts";

/**
 * Nastavení účtu v MCP (TODO-415).
 *
 * Nejdůležitější vlastnost není, že se to uloží, ale **kam**: id řádku se
 * odvozuje z klíče, takže dva zápisy téhož nastavení musí trefit jeden řádek.
 * Náhodné id by vyrobilo dvě odpovědi na jednu otázku a účet by neměl pravidlo,
 * kterou vzít.
 */
describe("id řádku se odvozuje z klíče", () => {
  it("je stabilní, takže opakovaný zápis trefí týž řádek", () => {
    expect(appSettingRowId("todocko_locale")).toBe(appSettingRowId("todocko_locale"));
  });

  it("různé klíče mají různé řádky", () => {
    expect(appSettingRowId("todocko_locale")).not.toBe(appSettingRowId("todocko_project_mode"));
  });

  it("počítá se stejně jako v aplikaci", () => {
    // Kdyby aplikace přešla na jiné odvození, tenhle test nespadne. Proto je
    // níž ještě kontrola jejího zdroje: tahle hlídá sám výpočet.
    expect(appSettingRowId("todocko_locale")).toBe(createIdFromString("todocko_locale"));
  });
});

describe("výčet klíčů drží krok s aplikací", () => {
  /*
   * Rozejít se dá tiše: MCP by nabízelo klíč, který nikdo nečte, nebo by
   * chybělo nastavení, které appka přenáší. Obojí se projeví až tím, že MCP
   * počítá nad jinými předpoklady.
   *
   * Dřív se tu četl zdroj aplikace vedle a při jeho nepřítomnosti se dělalo
   * `return`, takže se test v CI vykázal jako prošlý, aniž cokoliv porovnal.
   * Dva klíče od ikon projektů tudy prošly nepovšimnuté. Porovnává se proto
   * proti `appSchemaSnapshot.json`, který je v repu, a zdroj aplikace je jen
   * druhá kontrola tam, kde je po ruce. (TODO-510)
   */
  const mcpKeys = () => {
    const tool = appSettingTools.find((t) => t.name === "td_set_app_setting");
    return ((tool?.inputSchema as { properties?: { key?: { enum?: string[] } } })
      .properties?.key?.enum ?? []).slice().sort();
  };

  it("nabízí přesně ty klíče, které appka synchronizuje", () => {
    expect(snapshot.syncedSettingKeys.length).toBeGreaterThan(5);
    expect(mcpKeys()).toEqual([...snapshot.syncedSettingKeys].sort());
  });

  it.skipIf(!appIsPresent(findAppDb()))("a snapshot pořád sedí na zdroj aplikace", () => {
    expect(parseSyncedSettingKeys(findAppDb()), "spusť npm run schema:snapshot").toEqual(
      [...snapshot.syncedSettingKeys].sort(),
    );
  });
});
