import type { Readable } from "node:stream";

/**
 * Ends the server once its client is gone. (TODO-563)
 *
 * The client is the other end of stdin. When it crashes, nobody sends a
 * signal: stdin just ends, and the timers and sockets kept this process alive
 * for good, holding the database lock, so every new server refused to start.
 *
 * Calls already running get to finish first. A client may also close stdin
 * having sent all it wanted (`echo ... | todocko-mcp`), and a write cut short
 * would stay on this machine unsent. Bounded, because a call can hang.
 */
const FINISH_TIMEOUT_MS = 30_000;

let running = 0;
let onIdle: (() => void) | null = null;

/** Counts a tool call for as long as it runs. */
export async function trackCall<T>(call: () => Promise<T>): Promise<T> {
  running++;
  try {
    return await call();
  } finally {
    running--;
    if (running === 0) onIdle?.();
  }
}

export function exitWhenClientIsGone(
  stdin: Readable,
  exit: () => void = () => process.exit(0),
  finishTimeoutMs = FINISH_TIMEOUT_MS,
): void {
  let leaving = false;
  const leave = () => {
    if (leaving) return;
    leaving = true;
    // Requests that arrived together with the end are dispatched in later
    // ticks, and an answer is written after its call has been counted out.
    const settle = () => {
      setTimeout(() => {
        if (running === 0) exit();
      }, 100);
    };
    onIdle = settle;
    settle();
    setTimeout(exit, finishTimeoutMs);
  };
  stdin.once("end", leave);
  stdin.once("close", leave);
}
