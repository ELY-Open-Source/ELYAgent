import { effect, signal, untracked } from "nsh";
import { expect, test } from "nsh/test";
import type { Workflow } from "../protocol/Workflow";
import { machineCatalogs } from "./catalog";
import type { Core } from "./core";

const DEPTH = 6;
type Read = { id: number; sent: number; done: (ok: boolean) => void };

/** How many orders of up to `left` more steps there are, by the rules alone, with `reads` and `changes` out: a read joins the one out that no change, cut or leaving came after (`live`), and each one out ends in two ways. */
function orders(left: number, reads: number, changes: number, live: boolean): number {
  if (left === 0) return 1;
  const then = (r: number, c: number, l: boolean) => orders(left - 1, r, c, l);
  const late = reads - (live ? 1 : 0);
  return 1 + (live ? then(reads, changes, true) + 2 * then(reads - 1, changes, false) : then(reads + 1, changes, true)) + then(reads, changes + 1, false) + 2 * then(reads, changes, false) + (late && 2 * late * then(reads - 1, changes, live)) + (changes && 2 * changes * then(reads, changes - 1, false));
}

test("I54 exhaustive: over every order of up to 6 reads of a machine's workflows, their answers and failures, changes begun, done and refused, its connection ending and coming back, and the machine leaving, only the newest read lands and none from an ended connection, one read is shared until a change comes between, and the list from before a change goes once a read sent after it fails or the connection it was read on ends", async () => {
  let cases = 0;
  /** Each order's catalogs are made in one effect, which ends the ones before with what they watch. */
  const order = signal(0);
  let make = () => {};
  effect(() => {
    order();
    untracked(() => make());
  });
  /** Replays `ops`; gives how many reads and changes wait after them. */
  const run = async (ops: readonly string[]): Promise<{ reads: number; changes: number }> => {
    let clock = 0;
    let made = 0;
    let reads: Read[] = [];
    let changes: { sent: number; done: (ok: boolean) => void }[] = [];
    /** What the machine is known to have, by when each thing was sent: the newest read still out, the list that landed, whether the last to land failed, and the last moment a change was sent or settled. */
    let [newest, list, failed, changed] = [null as Read | null, null as { name: string; sent: number } | null, false, 0];
    /** When the connection last ended. */
    let ended = 0;
    const up = signal(true);
    const core = {
      listed: () => up(),
      call: () => new Promise((resolve, reject) => reads.push({ id: ++made, sent: clock, done: (ok) => (ok ? resolve([{ name: `w${clock}` }] as Workflow[]) : reject(new Error("no"))) })),
    } as unknown as Core;
    let cat!: ReturnType<typeof machineCatalogs>;
    make = () => (cat = machineCatalogs((id) => (id === "m" ? core : null), () => null));
    order.set(cases + 1);
    for (let k = 0; k < 10 && !cat; k++) await Promise.resolve();
    for (const op of ops) {
      clock++;
      const [what, i] = op.split(" ");
      if (what === "read") {
        const shares = newest !== null && newest.sent > changed;
        const before = made;
        void cat.fetchWorkflows("m").catch(() => {});
        expect([ops.join(", "), made - before]).toEqual([ops.join(", "), shares ? 0 : 1]);
        if (!shares) newest = reads[reads.length - 1];
      } else if (what === "change") {
        void cat.changeWorkflows("m", () => new Promise<void>((done, fail) => changes.push({ sent: clock, done: (ok) => (ok ? done() : fail(new Error("refused"))) }))).catch(() => {});
        changed = clock;
      } else if (what === "cut") {
        up.set(false);
        for (let k = 0; k < 10; k++) await Promise.resolve();
        up.set(true);
        if (list && list.sent <= changed) list = null;
        [newest, ended] = [null, clock];
      } else if (what === "leave") {
        cat.drop("m");
        [newest, list, failed, changed] = [null, null, false, 0];
      } else if (what === "done" || what === "refused") {
        const [change] = changes.splice(Number(i), 1);
        change.done(what === "done");
        changed = clock;
        // No read of the connection it was sent on can tell what it came to.
        if (change.sent < ended && list && list.sent < ended) list = null;
      } else {
        const [read] = reads.splice(Number(i), 1);
        read.done(what === "ok");
        if (read === newest) {
          newest = null;
          failed = what === "no";
          if (what === "ok") list = { name: `w${clock}`, sent: read.sent };
          else if (list && list.sent <= changed && read.sent > changed) list = null;
        }
      }
      for (let k = 0; k < 10; k++) await Promise.resolve();
      const at = ops.join(", ");
      expect([at, cat.cachedWorkflows("m").map((w) => w.name), cat.workflowsFailed("m")]).toEqual([at, list ? [list.name] : [], newest === null && failed]);
    }
    cases++;
    return { reads: reads.length, changes: changes.length };
  };
  const [error, warn] = [console.error, console.warn];
  console.error = console.warn = () => {};
  try {
    const walk = async (ops: readonly string[]): Promise<void> => {
      if (ops.length < 4) await new Promise((done) => setTimeout(done, 0));
      const out = await run(ops);
      if (ops.length === DEPTH) return;
      for (const op of ["read", "change", "cut", "leave"]) await walk([...ops, op]);
      for (let i = 0; i < out.reads; i++) for (const how of ["ok", "no"]) await walk([...ops, `${how} ${i}`]);
      for (let i = 0; i < out.changes; i++) for (const how of ["done", "refused"]) await walk([...ops, `${how} ${i}`]);
    };
    await walk([]);
  } finally {
    [console.error, console.warn] = [error, warn];
  }
  expect([cases, orders(DEPTH, 0, 0, false)]).toEqual([33_247, 33_247]);
}, 120_000);
