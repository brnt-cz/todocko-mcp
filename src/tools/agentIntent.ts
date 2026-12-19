import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { setAgentIntent, getAgentIntent, reportIntent } from "../statusReporting.js";
import { MAX_INTENT_LENGTH } from "../agentStatus.js";

/**
 * Čím agent řekne, na čem pracuje. (TODO-535)
 *
 * Pilulka v aplikaci ukazuje stav odvozený z názvu nástroje a argumentů
 * (TODO-451), takže uživatel čte „volá update_task TODO-512". To je pravda a
 * neřekne nic: z deseti takových řádek se nepozná, jestli agent opravuje
 * překlep, nebo přepisuje půlku databázové vrstvy.
 *
 * Záměr se proto říká jednou a drží do další změny. V pilulce stojí napřed a
 * mechanický popis zůstává za ním, takže je pořád vidět, že se něco hýbe.
 *
 * Žije v paměti procesu, ne v datech: patří k běžícímu sezení, ne k účtu.
 * Když má uživatel hlášení stavů vypnuté, záměr se prostě nikam nepošle;
 * nástroj kvůli tomu nespadne, protože to není chyba volajícího.
 */

export const agentIntentTools: Tool[] = [
  {
    name: "td_set_intent",
    description:
      "Say what you are working on. The app shows it in the agent status pill instead of the mechanical " +
      "'calls update_task' line, until you change it. Pass an empty intent (or none) to clear it. " +
      "In-memory for this session only; nothing is written to the user's data.",
    inputSchema: {
      type: "object",
      properties: {
        intent: {
          type: "string",
          description: `What you are doing, in a few words, max ${MAX_INTENT_LENGTH} characters. Empty or omitted clears it.`,
        },
      },
      // Not `required`: the shared argument check treats "" as missing, so the
      // documented way to clear the intent was refused before it reached the
      // handler. The unit tests called the handler directly and never saw it;
      // a run through the real server did. (TODO-535)
    },
  },
];

export async function handleAgentIntentTool(
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (name !== "td_set_intent") return undefined;

  const stored = setAgentIntent(args.intent);
  // Poslat hned, ne čekat na další volání nástroje: agent, který se nejdřív
  // rozmýšlí, by jinak nechal pilulku na starém záměru.
  if (stored) reportIntent();

  return {
    success: true,
    intent: stored,
    ...(stored
      ? { note: `The status pill will show "${stored}" until you change it.` }
      : { note: "Intent cleared; the pill is back to the mechanical line." }),
    ...(typeof args.intent === "string" && args.intent.length > MAX_INTENT_LENGTH
      ? { truncated: `Shortened to ${MAX_INTENT_LENGTH} characters.` }
      : {}),
  };
}
