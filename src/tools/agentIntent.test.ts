import { describe, it, expect, beforeEach } from "vitest";
import { normalizeIntent, applyIntent, MAX_INTENT_LENGTH } from "../agentStatus.js";
import { setAgentIntent, getAgentIntent } from "../statusReporting.js";
import { handleAgentIntentTool } from "./agentIntent.js";
import { tools } from "./index.js";
import { assertRequiredArgs } from "./pure.js";

/**
 * Záměr v pilulce. (TODO-535)
 *
 * Stav odvozený z názvu nástroje říká „volá update_task TODO-512", což je
 * pravda a nic to neřekne. Záměr stojí napřed a mechanický popis zůstává za
 * ním, takže je pořád vidět, že se něco hýbe.
 */

beforeEach(() => {
  setAgentIntent(null);
});

describe("normalizeIntent", () => {
  it("ořeže bílé znaky a zalomení, pilulka je jeden řádek", () => {
    expect(normalizeIntent("  přepisuju\n  čtení audit logu \t")).toBe("přepisuju čtení audit logu");
  });

  it("prázdný řetězec znamená zrušení, ne prázdný záměr", () => {
    expect(normalizeIntent("")).toBeNull();
    expect(normalizeIntent("   ")).toBeNull();
  });

  it("co není řetězec, není záměr", () => {
    expect(normalizeIntent(42)).toBeNull();
    expect(normalizeIntent(null)).toBeNull();
    expect(normalizeIntent({ intent: "x" })).toBeNull();
  });

  it("dlouhý záměr zkrátí, místo aby ho odmítl", () => {
    const long = "a".repeat(MAX_INTENT_LENGTH + 50);
    expect(normalizeIntent(long)!.length).toBe(MAX_INTENT_LENGTH);
  });
});

describe("applyIntent", () => {
  const line = { tool: "td_update_task", verb: "upravuje", detail: "TODO-512" };

  it("záměr stojí v pilulce napřed, mechanický popis zůstává za ním", () => {
    // Appka skládá text jako `verb + detail`, takže tohle dá
    // "přepisuju čtení audit logu TODO-512" bez jediné změny v appce.
    expect(applyIntent(line, "přepisuju čtení audit logu")).toEqual({
      tool: "td_update_task",
      verb: "přepisuju čtení audit logu",
      detail: "TODO-512",
    });
  });

  it("bez záměru se řádka nemění", () => {
    expect(applyIntent(line, null)).toEqual(line);
  });

  it("detail smí chybět a záměr z toho neudělá prázdný text", () => {
    expect(applyIntent({ tool: "t", verb: "volá", detail: null }, "uklízím")).toEqual({
      tool: "t",
      verb: "uklízím",
      detail: null,
    });
  });
});

describe("td_set_intent", () => {
  it("je zaregistrovaný a nabízí argument záměru", () => {
    const tool = tools.find((t) => t.name === "td_set_intent");
    expect(tool).toBeDefined();
    const schema = tool!.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties ?? {})).toEqual(["intent"]);
    // Povinný být nesmí: prázdný záměr ho ruší (viz test zrušení níže).
    expect(schema.required ?? []).not.toContain("intent");
  });

  it("uloží záměr a řekne, co se bude ukazovat", async () => {
    const result = (await handleAgentIntentTool("td_set_intent", { intent: "přepisuju čtení audit logu" })) as any;

    expect(result.intent).toBe("přepisuju čtení audit logu");
    expect(getAgentIntent()).toBe("přepisuju čtení audit logu");
    expect(result.note).toContain("přepisuju čtení audit logu");
  });

  it("prázdný záměr ho zruší", async () => {
    await handleAgentIntentTool("td_set_intent", { intent: "něco" });
    const result = (await handleAgentIntentTool("td_set_intent", { intent: "" })) as any;

    expect(result.intent).toBeNull();
    expect(getAgentIntent()).toBeNull();
    expect(result.note).toContain("cleared");
  });

  /**
   * Prázdný záměr musí projít i společnou kontrolou argumentů, kterou server
   * pouští před každým nástrojem. Ta bere "" jako chybějící povinný argument,
   * takže zrušení záměru server odmítl dřív, než se dostalo sem. Test výše
   * volá handler napřímo a tohle neviděl; přišlo se na to až během přes
   * skutečný server. (TODO-535)
   */
  it("zrušení projde kontrolou argumentů serveru", () => {
    const schema = tools.find((t) => t.name === "td_set_intent")!.inputSchema as any;

    expect(() => assertRequiredArgs("td_set_intent", { intent: "" }, schema)).not.toThrow();
    expect(() => assertRequiredArgs("td_set_intent", {}, schema)).not.toThrow();
  });

  it("zkrácení se řekne, nestane se potichu", async () => {
    const result = (await handleAgentIntentTool("td_set_intent", { intent: "x".repeat(MAX_INTENT_LENGTH + 10) })) as any;

    expect(result.truncated).toBeTruthy();
    expect(result.intent.length).toBe(MAX_INTENT_LENGTH);
  });

  it("cizí jméno nástroje nechává jiným handlerům", async () => {
    expect(await handleAgentIntentTool("td_list_tasks", {})).toBeUndefined();
  });
});
