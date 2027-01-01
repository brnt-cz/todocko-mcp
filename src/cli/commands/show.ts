import type { EvoluInstance } from '../../evolu.js';
import { handleToolCall } from '../../tools/index.js';
import { findTasks, resolveTask, toolFor } from '../resolve.js';
import { formatDuration } from '../duration.js';
import { htmlToText } from '../html.js';
import { dim, fail, renderTable } from '../format.js';
import { STATUS_LABEL } from '../status.js';

/** `todo show CODE` */
export async function cmdShow(evolu: EvoluInstance, code: string, json: boolean): Promise<number> {
  const task = await resolveTask(code, evolu);
  if (!task) {
    process.stderr.write(fail(`Úkol "${code}" nenalezen.`) + '\n');
    return 1;
  }
  const detail = (await handleToolCall(...toolFor(task, 'td_get_task', 'td_get_shared_task', { id: task.id }), evolu)) as Record<string, any>;
  if (json) {
    process.stdout.write(JSON.stringify(detail) + '\n');
    return 0;
  }
  const rows: [string, unknown][] = [
    ['Projekt', detail.project?.name && detail.project.name + (task.sharedOwnerId ? ' (sdílený)' : '')],
    ['Stav', STATUS_LABEL[detail.status] ?? detail.status],
    ['Priorita', detail.priority],
    ['Termín', detail.deadline?.slice(0, 10)],
    ['Naplánováno', detail.scheduledDate?.slice(0, 10)],
    ['Blokováno', detail.isBlocked ? (detail.blockedReason ?? 'ano') : null],
    ['Odhad', detail.estimate ? formatDuration(detail.estimate) : null],
    ['Odpracováno', detail.totalLoggedMinutes ? formatDuration(detail.totalLoggedMinutes) : null],
  ];
  process.stdout.write(`${task.code}  ${detail.name ?? ''}\n`);
  for (const [label, value] of rows) {
    if (value) process.stdout.write(`${dim((label + ':').padEnd(13))}${String(value)}\n`);
  }
  const text = detail.description ? htmlToText(detail.description) : '';
  if (text) process.stdout.write(`\n${text}\n`);
  return 0;
}

/** `todo find TEXT`: open and closed tasks alike, whoever searches wants the match. */
export async function cmdFind(evolu: EvoluInstance, query: string, json: boolean): Promise<number> {
  const tasks = query.trim() ? await findTasks(query.trim(), evolu) : [];
  if (json) {
    process.stdout.write(JSON.stringify({ count: tasks.length, tasks }) + '\n');
    return 0;
  }
  if (tasks.length === 0) {
    process.stdout.write(dim('Nic nenalezeno.') + '\n');
    return 0;
  }
  process.stdout.write(renderTable(
    ['Kód', 'Stav', 'Projekt', 'Název'],
    tasks.map((t) => [t.code, STATUS_LABEL[t.status] ?? t.status, (t.project?.code ?? '') + (t.sharedOwnerId ? dim('*') : ''), t.name ?? '']),
  ) + '\n');
  if (tasks.some((t) => t.sharedOwnerId)) process.stdout.write(dim('* sdílený projekt') + '\n');
  return 0;
}
