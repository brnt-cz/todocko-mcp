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
  /** Carried along, so a move does not turn a mention into a blocker. */
  linkType: string;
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

/** What one task holds besides its own row. The keys are what gets compared. */
export interface TaskContent {
  worklogs: Record<string, unknown>[];
  comments: Record<string, unknown>[];
  checklist: Record<string, unknown>[];
  attachments: Record<string, unknown>[];
  tags: string[];
}

/**
 * What the original has and the copy does not, in words. (TODO-553)
 *
 * Compared as multisets: two identical worklogs are two worklogs, and one of
 * them missing is lost time. More in the copy than in the original is fine,
 * for example a tag somebody has added meanwhile.
 */
export function missingFromCopy(
  original: TaskContent & { fields: Record<string, unknown> },
  copy: TaskContent & { fields: Record<string, unknown> },
): string[] {
  const missing: string[] = [];
  for (const [field, value] of Object.entries(original.fields)) {
    if (String(copy.fields[field]) !== String(value)) missing.push(field);
  }
  for (const kind of ["worklogs", "comments", "checklist", "attachments", "tags"] as const) {
    const left = copy[kind].map((item) => JSON.stringify(item));
    let count = 0;
    for (const item of original[kind]) {
      const at = left.indexOf(JSON.stringify(item));
      if (at < 0) count++;
      else left.splice(at, 1);
    }
    if (count > 0) missing.push(`${count} of ${original[kind].length} ${kind}`);
  }
  return missing;
}

export interface MoveLosses {
  /** Odkazy ven z podstromu. */
  droppedLinks: number;
  /** Zero-byte attachments. One with content that cannot be read stops the move. */
  droppedEmptyAttachments: number;
  /** Přiřazení, které v cíli nemá protějšek. */
  droppedAssignees: number;
  /** Worklogs and comments that lose their author, as in the app. */
  droppedAuthors: number;
  /** A deployment stage belongs to its project. */
  droppedDeploymentStages: number;
  /** Names of tags the target would not take. */
  droppedTags: string[];
  /** The moved task was a subtask and its parent stays. */
  detachedFromParent: boolean;
  /** Zmínky se do sdílené instance nepřenášejí vůbec. */
  mentionsNotCarried: boolean;
}

/** Shrnutí do jedné věty, nebo prázdný řetězec, když se nic neztratilo. */
export function describeLosses(losses: MoveLosses): string {
  const parts: string[] = [];
  if (losses.droppedLinks > 0) parts.push(`${losses.droppedLinks} task link(s) pointing outside the moved subtree`);
  if (losses.droppedEmptyAttachments > 0) parts.push(`${losses.droppedEmptyAttachments} empty attachment(s)`);
  if (losses.droppedAssignees > 0) parts.push(`${losses.droppedAssignees} assignee(s) with no counterpart in the target`);
  if (losses.droppedAuthors > 0) parts.push(`the author of ${losses.droppedAuthors} worklog(s) and comment(s)`);
  if (losses.droppedDeploymentStages > 0) parts.push(`${losses.droppedDeploymentStages} deployment stage(s), which belong to the source project`);
  if (losses.droppedTags.length > 0) parts.push(`tag(s) the target did not accept: ${[...new Set(losses.droppedTags)].join(", ")}`);
  if (losses.detachedFromParent) parts.push("the parent task, which stays in the source project");
  if (losses.mentionsNotCarried) parts.push("mentions, which do not exist in a shared project");
  if (parts.length === 0) return "";
  return `Not carried over: ${parts.join("; ")}.`;
}
