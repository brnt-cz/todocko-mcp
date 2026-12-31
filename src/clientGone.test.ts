import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { exitWhenClientIsGone, trackCall } from "./clientGone.js";

/** The process itself, lock included, is checked by `npm run probe`. (TODO-563) */
describe("exitWhenClientIsGone", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("leaves when stdin ends, and not before", async () => {
    const stdin = new PassThrough();
    const exit = vi.fn();
    exitWhenClientIsGone(stdin, exit);
    stdin.resume();
    await wait(150);
    expect(exit).not.toHaveBeenCalled();
    stdin.end();
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
  });

  it("lets a running call finish, one that hangs only for a while", async () => {
    let finish!: () => void;
    const call = trackCall(() => new Promise<void>((resolve) => (finish = resolve)));
    const stdin = new PassThrough();
    const exit = vi.fn();
    exitWhenClientIsGone(stdin, exit, 60_000);
    stdin.destroy();
    await wait(250);
    expect(exit).not.toHaveBeenCalled();
    finish();
    await call;
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());

    void trackCall(() => new Promise(() => {}));
    const impatient = vi.fn();
    const other = new PassThrough();
    exitWhenClientIsGone(other, impatient, 300);
    other.destroy();
    await vi.waitFor(() => expect(impatient).toHaveBeenCalled());
  });
});
