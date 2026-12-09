/**
 * Co přesun odnese, spočítané bez jediného zápisu. (TODO-525)
 *
 * Druhá půlka k `taskMove.ts`: ten rozhoduje, **jestli** se přesun smí, tohle
 * říká **co** se při něm stane. Odděleně od samotného stěhování, protože
 * rozhodnutí se dá otestovat na datech, zatímco stěhování potřebuje dvě živé
 * instance Evolu.
 */

export interface TaskRow {
  id: string;
  parentTaskId?: string | null;
}

export interface LinkRow {
  id: string;
  sourceTaskId: string;
  targetTaskId: string;
}

/**
 * Úkol a celý jeho podstrom, rodiče napřed.
 *
 * Pořadí je nutné, ne kosmetické: podúkol v cíli ukazuje na nové id rodiče,
 * které musí vzniknout dřív. Cyklus (rodič sám sobě předkem, což CRDT
 * připustí) se nezacyklí, protože každé id se bere jen jednou.
 */
export function subtreeInOrder(tasks: readonly TaskRow[], rootId: string): string[] {
  const childrenOf = new Map<string, string[]>();
  for (const task of tasks) {
    const parent = task.parentTaskId ?? null;
    if (!parent) continue;
    const list = childrenOf.get(parent) ?? [];
    list.push(task.id);
    childrenOf.set(parent, list);
  }

  const order: string[] = [];
  const seen = new Set<string>();
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    queue.push(...(childrenOf.get(id) ?? []));
  }
  return order;
}

export interface LinkPartition {
  /** Odkazy, jejichž oba konce se stěhují: ty se dají přenést. */
  carried: LinkRow[];
  /** Odkazy ven z podstromu: ty přesun nepřežijí. */
  dropped: LinkRow[];
}

/**
 * Odkazy mezi úkoly rozdělené na přenosné a ztracené.
 *
 * Odkaz na úkol, který zůstává ve zdroji, se přenést nedá: v cílové instanci
 * ten úkol není a odkaz by ukazoval na id, které tam nikdy nebude. Zahazuje
 * se proto vědomě a počítá se, aby to volající uměl říct.
 */
export function partitionLinks(links: readonly LinkRow[], movingIds: readonly string[]): LinkPartition {
  const moving = new Set(movingIds);
  const carried: LinkRow[] = [];
  const dropped: LinkRow[] = [];
  for (const link of links) {
    const bothMove = moving.has(link.sourceTaskId) && moving.has(link.targetTaskId);
    const touches = moving.has(link.sourceTaskId) || moving.has(link.targetTaskId);
    if (bothMove) carried.push(link);
    else if (touches) dropped.push(link);
  }
  return { carried, dropped };
}

export interface MoveLosses {
  /** Odkazy ven z podstromu. */
  droppedLinks: number;
  /** Přílohy, jejichž obsah už neexistuje (koš ho po týdnu uvolňuje). */
  droppedEmptyAttachments: number;
  /** Přiřazení, které v cíli nemá protějšek. */
  droppedAssignees: number;
  /** Zmínky se do sdílené instance nepřenášejí vůbec. */
  mentionsNotCarried: boolean;
}

/** Shrnutí do jedné věty, nebo prázdný řetězec, když se nic neztratilo. */
export function describeLosses(losses: MoveLosses): string {
  const parts: string[] = [];
  if (losses.droppedLinks > 0) parts.push(`${losses.droppedLinks} task link(s) pointing outside the moved subtree`);
  if (losses.droppedEmptyAttachments > 0) parts.push(`${losses.droppedEmptyAttachments} attachment(s) whose content was already released`);
  if (losses.droppedAssignees > 0) parts.push(`${losses.droppedAssignees} assignee(s) with no counterpart in the target`);
  if (losses.mentionsNotCarried) parts.push("mentions, which do not exist in a shared project");
  if (parts.length === 0) return "";
  return `Not carried over: ${parts.join("; ")}.`;
}
