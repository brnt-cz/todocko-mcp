import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startLiveEvolu, type LiveEnv } from '../testing/liveEvolu.js';

/**
 * The commands over two live instances. (TODO-568)
 *
 * The tests next to this one stand in for the tools, and passed while the CLI
 * never opened the shared database, so `todo list` could not show one shared
 * task.
 */
let env: LiveEnv;
let shared: { ownerId: string; projectId: string };
let cmd: Record<'add' | 'list' | 'mv' | 'log' | 'worklogs' | 'show' | 'find', (...args: any[]) => Promise<number>>;

/** Runs a command and returns its exit code and what it printed. */
async function run(command: (...args: any[]) => Promise<number>, ...args: unknown[]) {
  let text = '';
  const spies = [process.stdout, process.stderr].map((stream) =>
    vi.spyOn(stream, 'write').mockImplementation(((chunk: string) => ((text += chunk), true)) as never));
  try {
    return { code: await command(env.evolu.getEvolu(), ...args), text };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

beforeAll(async () => {
  env = await startLiveEvolu();
  await env.call('td_create_project', { name: 'Mine', code: 'MIN' });
  shared = await env.createSharedProject('Shared', 'SHR');
  const [add, list, status, worklog, show, { catchUp }] = await Promise.all([
    import('./commands/add.js'), import('./commands/list.js'), import('./commands/status.js'),
    import('./commands/worklog.js'), import('./commands/show.js'), import('./bootstrap.js'),
  ]);
  cmd = {
    add: add.cmdAdd, list: list.cmdList, mv: status.cmdMv,
    log: worklog.cmdLog, worklogs: worklog.cmdWorklogs, show: show.cmdShow, find: show.cmdFind,
  };
  await catchUp(env.evolu.getEvolu()!, true);
}, 60_000);
afterAll(() => env?.close());

describe.each([{ project: 'min', code: 'MIN-1' }, { project: 'shr', code: 'SHR-1' }])('$code', ({ project, code }) => {
  it('goes through every command', async () => {
    expect(await run(cmd.add, 'Work', { project, deadline: '2026-01-02' }, false)).toMatchObject({ code: 0, text: `✓ vytvořeno ${code}  "Work"\n` });
    expect((await run(cmd.list, { project }, false)).text).toContain(code);
    expect((await run(cmd.mv, code.toLowerCase(), 'review', false)).text).toBe(`✓ ${code}  todo → review\n`);
    expect((await run(cmd.log, code, '90', 'note', false)).text).toBe(`✓ zalogováno 1h 30m k ${code}  (celkem 1h 30m)\n`);
    expect((await run(cmd.worklogs, code, false)).text).toContain('note');
    const shown = (await run(cmd.show, code, false)).text;
    expect(shown).toMatch(/Stav:\s+review/);
    expect(shown).toMatch(/Odpracováno:\s+1h 30m/);
    expect((await run(cmd.find, 'wor', false)).text).toContain(code);
  }, 90_000);
});

it('writes a shared task only to the shared instance', async () => {
  const codes = async (rows: Promise<any[]>) => (await rows).map((t) => t.title);
  expect(await codes(env.sharedRows(shared.ownerId, 'task', ['title']))).toEqual(['SHR-1']);
  expect(await codes(env.personalRows('task', ['title']))).toEqual(['MIN-1']);
});

it('says where a finished recurring task went', async () => {
  const { tasks } = await env.call('td_list_tasks', {});
  await env.call('td_update_task', { id: tasks[0].id, recurrenceType: 'weekly', recurrenceInterval: 1, deadline: '2099-01-01' });
  expect((await run(cmd.mv, 'MIN-1', 'done', false)).text).toBe('✓ MIN-1  splněno, další termín 2099-01-08\n');
}, 60_000);

it('refuses a code two tasks share instead of picking one', async () => {
  await env.call('td_create_project', { name: 'Other', code: 'MIN' });
  const { resolveTask } = await import('./resolve.js');
  const other = (await env.call('td_list_projects', {})).projects.find((p: any) => p.name === 'Other');
  await env.call('td_create_task', { projectId: other.id, name: 'Same code' });
  await expect(resolveTask('MIN-1', env.evolu.getEvolu()!)).rejects.toThrow(/víc úkolů: .*Mine/);
}, 60_000);

it('says so when a change could not leave this machine', async () => {
  env.setOnline(false);
  const { code, text } = await run(cmd.mv, 'SHR-1', 'todo', false);
  expect(code).toBe(0);
  expect(text).toContain('uloženo lokálně');
}, 60_000);
