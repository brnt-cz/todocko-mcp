/**
 * Has to be the first import of `cli.ts`: `src/evolu.ts` reads both of these
 * while it loads. (TODO-568)
 *
 * The CLI keeps a copy of the data of its own. One database belongs to one
 * process, so over the server's file it refused to start whenever the server
 * was running, which for most users is always; and a server starting during a
 * CLI command would have been refused in turn. The copies meet on the relay.
 */
process.env.TODOCKO_INSTANCE ??= 'cli';

// The server logs its start-up to stderr, where its client expects it. In a
// terminal the same lines bury the answer.
if (!process.env.TODOCKO_DEBUG) {
  console.error = () => {};
  console.warn = () => {};
}
