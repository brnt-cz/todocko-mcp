import type { EvoluInstance } from '../../evolu.js';
import { handleToolCall } from '../../tools/index.js';
import { waitForSync } from '../bootstrap.js';
import { resolveTask, toolFor } from '../resolve.js';
import { ok, warn, fail } from '../format.js';
import { normalizeStatus, type TaskStatus, TASK_STATUSES } from '../status.js';

/** Set a task's status (used by `done`, `start`, and `mv`). */
export async function cmdSetStatus(
  evolu: EvoluInstance,
  code: string,
  status: TaskStatus,
  json: boolean,
): Promise<number> {
  const task = await resolveTask(code, evolu);
  if (!task) {
    process.stderr.write(fail(`Úkol "${code}" nenalezen.`) + '\n');
    return 1;
  }

  const res = (await handleToolCall(
    ...toolFor(task, 'td_update_task', 'td_update_shared_task', { id: task.id, status }),
    evolu,
  )) as { recurrence?: string };
  const synced = await waitForSync(task.sharedOwnerId);

  if (json) {
    process.stdout.write(JSON.stringify(res) + '\n');
    return 0;
  }
  // A recurring task does not stay done, it moves to its next round. (TODO-568)
  const next = res.recurrence?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  process.stdout.write(
    ok(next ? `${task.code}  splněno, další termín ${next}` : `${task.code}  ${task.status} → ${status}`) + '\n',
  );
  if (!synced) process.stdout.write(warn('uloženo lokálně, sync na relay se nepovedl (offline?)') + '\n');
  return 0;
}

/** `td mv CODE <status>` — validates the free-form status argument. */
export async function cmdMv(evolu: EvoluInstance, code: string, statusArg: string, json: boolean): Promise<number> {
  const status = normalizeStatus(statusArg);
  if (!status) {
    process.stderr.write(fail(`Neplatný stav "${statusArg}" (${TASK_STATUSES.join('|')}).`) + '\n');
    return 1;
  }
  return cmdSetStatus(evolu, code, status, json);
}
