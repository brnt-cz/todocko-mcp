import { existsSync, writeFileSync } from 'node:fs';
import {
  getAppOwnerId,
  getAppSyncState,
  getDatabasePath,
  getEvolu,
  getProjectSyncState,
  getSyncHealth,
  initEvolu,
  initProjectEvolu,
  refreshSharedWriteKeys,
  testWebSocketConnectivity,
  useSharedOwner,
  waitForEvolu,
  type EvoluInstance,
} from '../evolu.js';
import { waitForOwnerSynced } from '../attachmentShards.js';
import { resolveSharedOwner } from '../tools/sharedAccess.js';
import { fail, warn, dim } from './format.js';
import { sharedProjects } from './projects.js';

const SYNC_TIMEOUT_MS = 10_000;
/** The first run downloads the whole account. */
const FIRST_SYNC_TIMEOUT_MS = 180_000;

const say = (line: string) => process.stderr.write(line + '\n');

const isOnline = () => [...Object.values(getSyncHealth().wsConnectivity)].some((state) => state === 'ok');

/**
 * Open the databases and catch up with the relay. Exits with code 2 when the
 * CLI cannot work at all. (TODO-160)
 */
export async function bootstrap(options: { shared: boolean }): Promise<EvoluInstance> {
  const mnemonic = process.env.TODOCKO_MNEMONIC;
  if (!mnemonic) {
    say(
      fail('TODOCKO_MNEMONIC není nastaven.\n') +
        '  Nastav 24slovnou Evolu zálohovací frázi:\n' +
        '  export TODOCKO_MNEMONIC="slovo slovo …"',
    );
    process.exit(2);
  }
  try {
    // A refused start returns null and keeps the reason in the ready promise.
    if (!(await initEvolu(mnemonic))) await waitForEvolu();
    await initProjectEvolu();
  } catch (e) {
    const message = (e as Error).message;
    // The lock speaks about the server; over the CLI's own copy the other
    // process is another `todo`.
    say(fail(/už nad touto databází běží/.test(message) && process.env.TODOCKO_INSTANCE === 'cli'
      ? 'Právě běží jiný příkaz todo. Zkus to znovu, až doběhne.'
      : `Inicializace Evolu selhala: ${message}`));
    process.exit(2);
  }
  const evolu = getEvolu();
  if (!evolu) {
    say(fail('Evolu se nepodařilo inicializovat.'));
    process.exit(2);
  }
  try {
    await catchUp(evolu, options.shared);
  } catch (e) {
    say(fail((e as Error).message));
    process.exit(2);
  }
  return evolu;
}

/**
 * Waits until this copy holds what the relay has.
 *
 * A copy that was never complete must not be used: it lists too few tasks, and
 * a new one would get a code that is already taken. A file next to the database
 * says it has been complete once; after that an old copy is still worth
 * showing, with a warning. (TODO-568)
 */
export async function catchUp(evolu: EvoluInstance, shared: boolean): Promise<void> {
  const marker = `${getDatabasePath()}.synced`;
  const first = !existsSync(marker);
  const timeout = first ? FIRST_SYNC_TIMEOUT_MS : SYNC_TIMEOUT_MS;
  if (first && isOnline()) say(dim('První spuštění: stahuji data z relay, chvíli to potrvá…'));

  const synced = isOnline() && (await waitForOwnerSynced(getAppOwnerId()!, timeout, getAppSyncState()));
  if (!synced && first) {
    throw new Error('První spuštění potřebuje stáhnout data z relay a to se nepovedlo. Zkontroluj připojení a zkus to znovu.');
  }
  if (!synced) say(warn('relay neodpovídá, pracuji s naposledy staženými daty'));

  if (shared) {
    await refreshSharedWriteKeys();
    const { active } = await sharedProjects(evolu);
    await Promise.all(active.map(async (project) => {
      try {
        // Registered until the process ends, so a write has time to leave.
        useSharedOwner(await resolveSharedOwner({ sharedOwnerId: project.sharedOwnerId }, 'read'));
      } catch (e) {
        say(warn(`sdílený projekt ${project.code ?? project.name} nejde otevřít: ${(e as Error).message}`));
        return;
      }
      if (synced && !(await waitForOwnerSynced(project.sharedOwnerId, timeout, getProjectSyncState()))) {
        say(warn(`sdílený projekt ${project.code ?? project.name} se nestihl synchronizovat, může být neúplný`));
      }
    }));
  }
  if (synced && first) writeFileSync(marker, '');
}

/**
 * Wait until the relay has the change just made. False means it is saved only
 * on this machine and the caller says so.
 */
export async function waitForSync(sharedOwnerId?: string): Promise<boolean> {
  await testWebSocketConnectivity();
  if (!isOnline()) return false;
  return sharedOwnerId
    ? waitForOwnerSynced(sharedOwnerId, SYNC_TIMEOUT_MS, getProjectSyncState())
    : waitForOwnerSynced(getAppOwnerId()!, SYNC_TIMEOUT_MS, getAppSyncState());
}
