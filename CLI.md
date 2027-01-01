# `todo` – Todocko CLI

Linuxové CLI pro rychlé osobní ovládání Todocko z terminálu – přidat úkol,
změnit stav, zalogovat čas – bez otevírání webové appky kvůli drobnostem.

Je součástí balíčku `todocko-mcp` a bere stejný `TODOCKO_MNEMONIC` jako MCP
server, žádná další konfigurace není potřeba. Data má ve vlastní místní kopii,
takže může běžet vedle MCP serveru.

**První spuštění** stáhne data z relay. Trvá déle a potřebuje připojení.

## Instalace

```bash
npm install -g todocko-mcp
```

Tím je `todo` v `PATH`. Ze zdrojových kódů to jde pořád taky:

```bash
cd todocko-mcp
npm install        # jednou
npm run build      # zkompiluje dist/
npm link           # globální příkaz todo (symlink na dist/cli.js)
```

Mnemonic se bere z prostředí (stejná 24slovná fráze jako MCP):

```bash
export TODOCKO_MNEMONIC="slovo slovo … (24 slov)"
```

Tip: přidej `export TODOCKO_MNEMONIC=…` do `~/.bashrc`/`~/.zshrc` (soubor jen pro
tebe, `chmod 600`), ať ho nemusíš zadávat pokaždé.

Bez `npm link` lze volat přímo: `node dist/cli.js <příkaz>`.

## Příkazy

### `todo list [volby]`

Výpis úkolů. Bez voleb skryje hotové a opakované, protože to není práce, která
tě čeká.

```bash
todo list
todo list -p TODO                 # jen jeden projekt
todo list --status review
todo list --all --limit 20        # včetně hotových
todo list --no-shared             # vynechat sdílené projekty (rychlejší)
```

Řadí se podle termínu, pak podle priority, pak podle kódu. Úkol bez termínu jde
až za ty s termínem: datum je závazek, priorita názor. Termín v minulosti je
červeně, sdílený projekt má u kódu hvězdičku.

### `todo today`

Co je na dnešek. Spojuje čtyři věci a u každého úkolu říká, proč tam je:

| důvod | znamená |
| --- | --- |
| `po termínu` | termín už uplynul a úkol není hotový |
| `termín dnes` | termín je dnes |
| `naplánováno` | `scheduledDate` je dnes nebo dřív |
| `dělá se` | stav `in_progress`, bez ohledu na data |

```bash
todo today
todo today -p TODO
```

Po termínu je vždycky nahoře, protože je to jediná skupina, kde čekání už něco
stálo. Hotový úkol se neobjeví, ať je jeho termín jakkoliv starý.

### `todo show <kód>` a `todo find <text>`

```bash
todo show TODO-184      # projekt, stav, termíny, odpracovaný čas a popis
todo find login         # hledá v kódech, názvech a popisech, i v hotových
```

### `todo add <název> [volby]`
Přidá úkol. Bez `-p` použije první projekt.

| Volba | Popis |
|-------|-------|
| `-p, --project <kód>` | projekt podle kódu (např. `TODO`) |
| `--priority <p>` | `low` \| `medium` \| `high` \| `urgent` |
| `--deadline <datum>` | `YYYY-MM-DD` |
| `--scheduled <datum>` | `today` \| `tomorrow` \| `YYYY-MM-DD` |

```bash
todo add "Opravit login"
todo add "Opravit login" -p TODO --priority high
todo add "Zavolat účetní" --scheduled tomorrow
#  → ✓ vytvořeno TODO-184  "Opravit login"
```

### Změna stavu
```bash
todo done TODO-184      # → status=done
todo start TODO-184     # → status=in_progress
todo mv TODO-184 review # backlog | todo | in_progress | review | done | recurring
#  → ✓ TODO-184  todo → done
```
Úkol se identifikuje **kódem** (`TODO-184`), na velikosti písmen nezáleží.
Všechny příkazy fungují i pro sdílené projekty, pokud v nich máš právo zápisu.
Když stejný kód mají dva úkoly, příkaz skončí chybou a nezmění žádný.
Opakovaný úkol se po `done` přesune na další termín a CLI ho vypíše.
`mv` bere i přátelské aliasy: `in-progress`, `inprogress`, `wip` → `in_progress`.

### Worklog
```bash
todo log TODO-184 1h30m "ladění OAuth"
todo log TODO-184 45m
todo log TODO-184 90            # bez jednotky = minuty
#  → ✓ zalogováno 1h 30m k TODO-184  (celkem 4h 0m)

todo worklogs TODO-184          # zarovnaná tabulka worklogů
```

### Globální volby
- `--json` – strojový JSON výstup (na všech příkazech).
- `--version`, `--help` (a `todo help <příkaz>`).

```bash
todo add "X" -p TODO --json
todo worklogs TODO-184 --json
```

## Chování

**Sync.** Každý příkaz nejdřív dožene změny z relay a po zápisu počká, až změna
odejde. Když je relay nedostupný (offline), pracuje s naposledy staženými daty
a u změny vypíše `⚠ uloženo lokálně, sync na relay se nepovedl (offline?)`.
Změna se odešle při příštím spuštění s připojením.

**Exit kódy.**
| Kód | Význam |
|-----|--------|
| `0` | úspěch |
| `1` | uživatelská/business chyba (neznámý kód úkolu, špatný stav, neplatný čas) |
| `2` | CLI nemůže začít (chybí `TODOCKO_MNEMONIC`, nepovedlo se první stažení dat, běží jiný `todo`) |

Chyby jdou na `stderr`, data na `stdout` – lze bezpečně pipovat (`todo … --json | jq`).

**Barvy.** Jen v interaktivním terminálu (TTY) a při nenastaveném `NO_COLOR`.

## Omezení (v1)

- Najednou může běžet jen jeden příkaz `todo`, druhý skončí s hláškou.
- Mimo rozsah: editace popisu úkolu, zakládání projektů, štítky, checklist,
  komentáře, přílohy, dokumentace a daemon režim.
- Parita s MCP (přes 160 nástrojů) se nechystá. Většina z nich dává smysl jen jako
  nástroj pro AI a tolik příkazů v terminálu nikdo nechce.

## Architektura

`src/cli.ts` (commander) → mapuje argumenty na **existující MCP tool handlery**
(`handleToolCall`), žádná duplicitní business logika. Generování kódu úkolu i
podpora sdílených úkolů tak fungují stejně jako přes MCP.

```
src/
  cli.ts                  entrypoint (commander)
  cli/
    env.ts                vlastní databáze a tichý start (TODOCKO_DEBUG=1 ho vypíše)
    bootstrap.ts          otevření databází a čekání na sync
    projects.ts           sdílené projekty
    resolve.ts            kód úkolu → úkol, osobní i sdílený
    html.ts               popis úkolu jako prostý text
    duration.ts           "1h30m" → minuty
    dates.ts              today/tomorrow/YYYY-MM-DD → YYYY-MM-DD
    status.ts             validace/normalizace stavu
    format.ts             tabulky / barvy / ✓⚠✗
    select.ts             co se vypíše a v jakém pořadí (bez Evolu, testovatelné)
    commands/
      add.ts  status.ts  worklog.ts  list.ts  show.ts
```

Testy: `npm test` (vitest). Čisté helpery (duration, datum, stav, tabulka,
výběr úkolů) se testují přímo, `list.ts` proti zamockovanému `handleToolCall`,
protože ten skutečný by při načtení modulu nastartoval databázi. Celé příkazy
nad živou osobní i sdílenou databází zkouší `commands.live.test.ts`.
