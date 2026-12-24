import { expect, test } from "nsh/test";
import { Core, type Link } from "./core";
import { until } from "./core.fake";

const Native = globalThis.Promise;

/** Promises made while a test runs: those that rejected, with whether anything took the rejection. */
class Watched<T> extends Native<T> {
  static rejected: { taken: () => boolean; why: string }[] = [];
  private taken = false;

  constructor(run: (resolve: (value: T | PromiseLike<T>) => void, reject: (why?: unknown) => void) => void) {
    let self: Watched<T> | undefined;
    super((resolve, reject) =>
      run(resolve, (why) => {
        Watched.rejected.push({ taken: () => self!.taken, why: String(why) });
        reject(why);
      }),
    );
    self = this;
  }

  then<A = T, B = never>(ok?: ((value: T) => A | PromiseLike<A>) | null, no?: ((why: unknown) => B | PromiseLike<B>) | null): Promise<A | B> {
    this.taken = true;
    return super.then(ok, no);
  }
}

type Sent = "goes out" | "fails" | "fails later" | "throws" | "hangs";
type End = "answer" | "close" | "close before the write ends";
const CLOSED = "Error: core: connection closed";

/** Every way a write goes with what can follow it, and what the caller is told. */
const CELLS: [Sent, End, string][] = [
  ["goes out", "answer", "answered"],
  ["goes out", "close", CLOSED],
  ["hangs", "answer", "answered"],
  ["hangs", "close", CLOSED],
  ["fails", "close", "Error: write failed"],
  ["fails later", "close", "Error: write failed"],
  ["fails later", "close before the write ends", CLOSED],
  ["throws", "close", "Error: write threw"],
];

/** A link whose first requests are the resync's and whose `session.stop` meets `sent`. */
class Line implements Link {
  frames: (string | null)[] = [JSON.stringify({ type: "hello", version: 4 })];
  wake: (() => void) | null = null;
  asked: number | null = null;
  fail: (() => void) | null = null;
  constructor(private sent: Sent) {}

  push(frame: unknown): void {
    this.frames.push(frame === null ? null : JSON.stringify(frame));
    this.wake?.();
  }

  write(data: string): Promise<void> {
    const { id, method } = JSON.parse(data) as { id: number; method: string };
    if (method !== "session.stop") {
      this.push({ type: "reply", id, reply: { method, result: method === "sessions.list" ? { sessions: [], more: false } : [] } });
      return Native.resolve();
    }
    this.asked = id;
    if (this.sent === "throws") throw new Error("write threw");
    if (this.sent === "goes out") return Native.resolve();
    return new Promise<void>((_, reject) => {
      this.fail = () => reject(new Error("write failed"));
      if (this.sent === "fails") this.fail();
    });
  }

  async read(): Promise<string | null> {
    while (!this.frames.length) await new Native<void>((done) => (this.wake = done));
    return this.frames.shift()!;
  }

  close(): void {
    this.push(null);
  }
}

const tick = () => new Native<void>((done) => setTimeout(done, 1));

test("I53 (B192): when a request's write fails or hangs around the close of its link, the caller is told what happened and no rejection is left without a handler", async () => {
  const told: string[] = [];
  const rejected = new Set<string>();
  globalThis.Promise = Watched as unknown as PromiseConstructor;
  try {
    void Promise.reject(new Error("left alone"));
    expect(Watched.rejected.map((r) => [r.why, r.taken()])).toEqual([["Error: left alone", false]]);
    for (const [sent, end, want] of CELLS) {
      Watched.rejected = [];
      const line = new Line(sent);
      let dialled = false;
      const core = new Core(
        () => (dialled ? new Native<Link>(() => {}) : ((dialled = true), Native.resolve<Link>(line))),
        () => new Native<void>(() => {}),
      );
      void core.run();
      await until(() => core.listed());
      let how = "";
      void core.call("session.stop", { session: "s1" }).then(
        () => (how = "answered"),
        (e: unknown) => (how = String(e)),
      );
      if (sent === "fails later" && end !== "close before the write ends") line.fail!();
      if (end === "answer") line.push({ type: "reply", id: line.asked!, reply: { method: "session.stop" } });
      else line.push(null);
      await tick();
      if (sent === "fails later" && end === "close before the write ends") line.fail!();
      await until(() => how !== "");
      await tick();
      const left = Watched.rejected.filter((r) => !r.taken()).map((r) => r.why);
      expect({ sent, end, left }).toEqual({ sent, end, left: [] });
      expect({ sent, end, how }).toEqual({ sent, end, how: want });
      told.push(how);
      for (const r of Watched.rejected) rejected.add(r.why);
      core.close();
    }
  } finally {
    globalThis.Promise = Native;
  }
  expect(told.length).toBe(CELLS.length);
  for (const why of ["Error: write failed", "Error: write threw", CLOSED]) expect(rejected.has(why)).toBe(true);
});
