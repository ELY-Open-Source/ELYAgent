import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Core, headAfter, latestTurn, NO_HEAD, ThreadView } from "./core";
import { FakeCore, SESSION, session, until } from "./core.fake";

const tick = () => new Promise((done) => setTimeout(done, 0));

/** I52: the view is a contiguous run of the thread, equal to it event by event, and complete iff it starts at 1. */
function checkView(view: ThreadView, thread: readonly ThreadEvent[]): void {
  const events = view.events();
  events.forEach((e, i) => {
    if (i > 0) expect(e.seq).toBe(events[i - 1].seq + 1);
    expect(e).toEqual(thread[e.seq - 1]);
  });
  if (events.length) expect(view.complete()).toBe(events[0].seq === 1);
}

/** What the view says of the events before its first and of the latest turn is true of the thread, or unknown. */
function checkHead(view: ThreadView, thread: readonly ThreadEvent[]): void {
  if (view.first() === null) return;
  const real = headAfter(NO_HEAD, thread.slice(0, view.first()! - 1));
  const { turn, called, plan, status } = view.head;
  if (turn !== null) expect(turn).toBe(real.turn);
  if (called) expect(real.called).toBe(true);
  if (plan) expect([plan.last, plan.steps]).toEqual([real.plan?.last, real.plan?.steps]);
  if (status !== null) expect(status).toBe(real.status);
  const latest = latestTurn(thread.slice(0, view.last()!));
  if (view.turn() !== null || latestTurn(view.events()) !== null) expect(view.turn()).toBe(latest);
}

/** The next event of a thread whose turns are numbered: a message or a retry opens one. */
function next(rng: Rng, thread: readonly ThreadEvent[]): ThreadEvent {
  const seq = thread.length + 1;
  const turn = latestTurn(thread) ?? 0;
  const kinds = [
    { type: "text", text: `e${seq}` },
    { type: "user", text: `u${seq}`, turn: turn + 1 },
    { type: "status", status: "running", turn: turn && rng.bool() ? turn : turn + 1 },
    { type: "status", status: "waiting" },
    { type: "tool", id: `t${seq}`, title: "T", status: "completed" },
    { type: "plan", steps: [{ content: `p${seq}`, status: "pending" }] },
    { type: "permission", id: "ask", options: [], ...(rng.bool() ? { outcome: "allow" } : {}) },
  ];
  return { seq, at: 0, ...rng.pick(kinds) } as ThreadEvent;
}

test("I52 property: pushes, batches, pages, older pages and trims keep a view a contiguous run that is complete iff it starts at 1, and what it says of the events before it is true", async () => {
  await forAll(400, (rng, log) => {
    const thread: ThreadEvent[] = [];
    const grow = (k: number) => {
      for (let i = 0; i < k; i++) thread.push(next(rng, thread));
    };
    grow(rng.int(0, 20));
    const view = new ThreadView(SESSION, "main");
    const size = rng.int(1, 8);
    let read = false;
    for (let step = 0; step < 40; step++) {
      const op = rng.int(0, 5);
      if (op === 0) {
        const k = rng.int(1, 5);
        grow(k);
        log.push(`grow ${k}`);
      } else if (op === 1 && thread.length) {
        const seq = rng.int(Math.max(1, thread.length - 3), thread.length);
        const before = view.last();
        const ok = view.push(thread[seq - 1]);
        log.push(`push ${seq}`);
        if (read && before !== null) expect(ok).toBe(seq <= before + 1);
      } else if (op === 2 && thread.length) {
        const hi = rng.int(1, thread.length);
        const lo = rng.int(Math.max(1, hi - 4), hi);
        view.pushMany(thread.slice(lo - 1, hi));
        log.push(`batch ${lo}-${hi}`);
      } else if (op === 3) {
        const after = view.last();
        const page = after === null ? thread.slice(-size) : thread.filter((e) => e.seq > after).slice(0, size);
        const bad = rng.bool() ? spoil(rng, page, after === null ? null : "first") : null;
        const held = [...view.events()];
        const ok = view.page(bad ?? page);
        read = true;
        log.push(`page after ${after}${bad ? ` spoiled to ${bad.map((e) => e.seq).join(",")}` : ""}`);
        if (bad) {
          expect(ok).toBe(false);
          expect(view.events()).toEqual(held);
        }
      } else if (op === 4) {
        const first = view.first();
        if (first === null) continue;
        const page = thread.filter((e) => e.seq < first).slice(-size);
        const bad = rng.bool() ? spoil(rng, page, "last") : null;
        const held = [...view.events()];
        expect(view.prepend(bad ?? page)).toBe(page.length > 0 && !bad);
        if (bad) expect(view.events()).toEqual(held);
        log.push(`older before ${first}${bad ? ` spoiled to ${bad.map((e) => e.seq).join(",")}` : ""}`);
      } else if (op === 5 && view.first() !== null) {
        const seq = rng.int(view.first()!, view.last()! + 1);
        const held = [...view.events()];
        const ok = view.trim(seq);
        log.push(`trim before ${seq}: ${ok}`);
        expect(view.events()).toEqual(ok ? held.filter((e) => e.seq >= seq) : held);
      }
      checkView(view, thread);
      checkHead(view, thread);
    }
  });
});

/** A page made malformed one way: a gap inside, a repeated event, or its `edge` event dropped so it no longer adjoins the view; null when none applies. */
function spoil<T>(rng: Rng, page: readonly T[], edge: "first" | "last" | null): T[] | null {
  const kinds = [page.length >= 3 && "gap", page.length >= 1 && "repeat", edge && page.length >= 2 && "edge"].filter((k): k is string => Boolean(k));
  if (!kinds.length) return null;
  const out = [...page];
  const kind = rng.pick(kinds);
  if (kind === "gap") out.splice(rng.int(1, out.length - 2), 1);
  else if (kind === "repeat") {
    const i = rng.int(0, out.length - 1);
    out.splice(i, 0, out[i]);
  } else if (edge === "first") out.shift();
  else out.pop();
  return out;
}

/** A malformed answer to the read it replaces, built by `spoil` from the page Core would send with wrong texts. */
function malformed(rng: Rng) {
  return (id: number, p: { after?: number | null; before?: number | null }) => {
    const at = (seq: number): ThreadEvent => ({ seq, at: 0, type: "text", text: `bad${seq}` });
    const base = p.after != null ? [1, 2, 3].map((k) => p.after! + k) : p.before != null ? [3, 2, 1].map((k) => p.before! - k).filter((seq) => seq >= 1) : [];
    const bad = spoil(rng, base, p.after != null ? "first" : "last");
    return bad ? { type: "reply", id, reply: { method: "thread.read", result: bad.map(at) } } : null;
  };
}

test("I52 property: through watches, leaves, older pages, malformed pages and reconnects views stay contiguous runs and the watched one reads to the thread's start", async () => {
  await forAll(200, async (rng, log) => {
    const fake = new FakeCore();
    fake.pageSize = rng.int(2, 6);
    fake.append(rng.int(0, 10), "main");
    fake.append(rng.int(0, 10), "w");
    const core = new Core(fake.dial, async (ms) => {
      fake.now += ms;
    });
    void core.run();
    await until(() => core.state() === "open");
    const views = new Set<ThreadView>();
    let watched: ThreadView | null = null;
    const frozen = new Map<ThreadView, number | null>();
    const freeze = () => {
      if (watched) frozen.set(watched, watched.last());
    };
    for (let step = 0; step < 14; step++) {
      const op = rng.int(0, 5);
      if (op === 0) {
        const t = rng.pick(["main", "w"]);
        const k = rng.int(1, 8);
        fake.append(k, t);
        log.push(`append ${k} ${t}`);
      } else if (op === 1) {
        const t = rng.pick(["main", "w"]);
        freeze();
        watched = core.watch(SESSION, t);
        frozen.delete(watched);
        views.add(watched);
        log.push(`watch ${t}`);
      } else if (op === 2) {
        freeze();
        watched = null;
        core.leave();
        log.push("leave");
      } else if (op === 3 && watched) {
        const older = core.older(watched);
        if (rng.bool()) await older;
        log.push("older");
      } else if (op === 4) {
        fake.cut(0);
        log.push("reconnect");
      } else if (op === 5 && watched?.last() != null) {
        fake.faults.push(malformed(rng));
        log.push("malformed next read");
      }
      for (let i = rng.int(0, 3); i > 0; i--) await tick();
      for (const [view, last] of frozen) expect(view.last()).toBe(last);
      for (const view of views) checkView(view, fake.thread(view.thread));
    }
    fake.faults = [];
    if (watched) {
      const view = watched;
      const thread = fake.thread(view.thread);
      await until(() => core.state() === "open" && view.last() === (thread.length || null));
      for (let i = 0; i < 100 && !view.complete(); i++) await core.older(view);
      expect(view.events().length).toBe(thread.length);
      if (thread.length) expect(view.complete()).toBe(true);
    }
    for (const view of views) checkView(view, fake.thread(view.thread));
    core.close();
  });
}, 120_000);

test("V69: an empty Worker thread opened again after it grew reads back to its start", async () => {
  const fake = new FakeCore();
  fake.sessions = [session(SESSION, "t")];
  fake.pageSize = 100;
  const core = new Core(fake.dial, async () => {});
  void core.run();
  await until(() => core.state() === "open");
  const w = core.watch(SESSION, "w");
  expect(await core.arrived(w)).toBe(true);
  expect(w.complete()).toBe(true);
  core.leave();
  await until(() => [...fake.links].every((link) => link.watch === null));
  fake.append(300, "w");
  core.watch(SESSION, "w");
  await until(() => w.last() === 300);
  expect(w.first()).toBe(201);
  expect(w.complete()).toBe(false);
  await core.older(w);
  await core.older(w);
  expect(w.first()).toBe(1);
  expect(w.complete()).toBe(true);
  core.close();
});

test("I53 property: per connection a session's confirmed rev only rises, lists never drop live sessions or resurrect deleted ones, and pending calls reject when their link ends", async () => {
  await forAll(150, async (rng, log) => {
    const fake = new FakeCore();
    fake.holdList = true;
    const core = new Core(fake.dial, async (ms) => {
      fake.now += ms;
    });
    void core.run();
    await until(() => fake.listed.length === 1);
    let confirmed = new Map<string, Session>();
    let deleted = new Set<string>();
    let synced = false;
    let link = fake.listed[0].link;
    const pending: Promise<unknown>[] = [];
    const snapshot = () => session(rng.pick(["a", "b", "c", "d"]), `t${rng.int(0, 9)}`, rng.int(1, 5));
    const accept = (s: Session) => {
      const prev = confirmed.get(s.id);
      if (!deleted.has(s.id) && (!prev || s.rev > prev.rev)) confirmed.set(s.id, s);
    };
    const shown = (list: readonly Session[]) => list.map((s) => `${s.id}:${s.rev}:${s.title}`).sort();
    for (let step = 0; step < 25; step++) {
      const op = rng.int(0, 4);
      if (op === 0) {
        const s = snapshot();
        link.push({ type: "session", id: s.id, session: s });
        accept(s);
        log.push(`push ${s.id}@${s.rev}`);
      } else if (op === 1) {
        const id = rng.pick(["a", "b", "c", "d"]);
        link.push({ type: "session", id, session: null });
        deleted.add(id);
        confirmed.delete(id);
        log.push(`delete ${id}`);
      } else if (op === 2 && core.state() === "open") {
        const method = rng.pick(["session.config", "session.goal", "session.swarm"] as const);
        const calls = method === "session.config" ? fake.configs : method === "session.goal" ? fake.goals : fake.swarms;
        const before = calls.length;
        const call = core.call(method, { session: "a" } as never);
        await until(() => calls.length > before);
        if (rng.bool()) {
          const s = snapshot();
          link.push({ type: "reply", id: calls[calls.length - 1].id, reply: { method, result: s } });
          await call;
          accept(s);
          log.push(`${method} reply ${s.id}@${s.rev}`);
        } else {
          pending.push(call);
          log.push(`${method} unanswered`);
        }
      } else if (op === 3) {
        const held = fake.listed.filter((l) => l.link === link);
        const last = held[held.length - 1];
        if (!last || synced) continue;
        const page = Array.from({ length: rng.int(0, 4) }, snapshot);
        link.push({ type: "reply", id: last.id, reply: { method: "sessions.list", result: { sessions: page, more: false } } });
        await until(() => core.listed());
        for (const s of page) accept(s);
        synced = true;
        log.push(`list ${page.map((s) => `${s.id}@${s.rev}`).join(" ")}`);
      } else if (op === 4) {
        const ended = [...pending];
        pending.length = 0;
        const lists = fake.listed.length;
        fake.cut(0);
        for (const call of ended) {
          let rejected = false;
          await call.catch(() => (rejected = true));
          expect(rejected).toBe(true);
        }
        await until(() => fake.listed.length > lists);
        link = fake.listed[fake.listed.length - 1].link;
        confirmed = new Map();
        deleted = new Set();
        synced = false;
        log.push("reconnect");
      }
      await tick();
      if (synced) await until(() => shown(core.sessions()).join() === shown([...confirmed.values()]).join());
    }
    core.close();
    for (const call of pending) {
      let rejected = false;
      await call.catch(() => (rejected = true));
      expect(rejected).toBe(true);
    }
  });
}, 120_000);

test("I53 property: after every failed attempt the dial waits 0.5-8 s, doubling, and the wait resets only after a full resync of the list and the watched thread; no call goes out before hello", async () => {
  const BACKOFF = [500, 1000, 2000, 4000, 8000];
  const DIALS = 15;
  await forAll(60, async (rng, log) => {
    const fake = new FakeCore();
    fake.append(3);
    const outcomes: string[] = [];
    const pauses: { ms: number; dials: number }[] = [];
    const silent = { writes: 0, end: (): void => {} };
    const core: Core = new Core(async () => {
      const outcome = rng.pick(["refuse", "early", "silent", "hello", "unfilled", "full"]);
      outcomes.push(outcome);
      log.push(outcome);
      if (outcome === "refuse") throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      if (outcome === "early") return { write: async () => {}, read: async () => null, close: () => {} };
      if (outcome === "silent") {
        const ended = new Promise<null>((done) => (silent.end = () => done(null)));
        return { write: async () => void silent.writes++, read: () => ended, close: () => silent.end() };
      }
      if (outcome === "hello") {
        const frames = [JSON.stringify({ type: "hello", version: 4 })];
        return { write: async () => {}, read: async () => frames.shift() ?? null, close: () => {} };
      }
      if (outcome === "unfilled") fake.faults.push((id) => ({ type: "fail", id, error: { kind: "store", message: "disk busy" } }));
      return fake.dial();
    }, async (ms) => {
      pauses.push({ ms, dials: outcomes.length });
      if (outcomes.length === DIALS) await new Promise(() => {});
    });
    const view = core.watch(SESSION, "main");
    const running = core.run();
    for (;;) {
      const n = outcomes.length;
      const synced = () => core.listed() && view.last() === 3;
      if (outcomes[n - 1] === "silent") {
        let refused = false;
        await core.call("sessions.list", {}).catch(() => (refused = true));
        expect([refused, silent.writes, core.state() === "open"]).toEqual([true, 0, false]);
        silent.end();
      }
      if (n === DIALS) {
        await until(() => (outcomes[n - 1] === "full" ? synced() : pauses.some((p) => p.dials === n)));
        break;
      }
      if (outcomes[n - 1] === "full") {
        await until(synced);
        fake.cut(0);
      }
      await until(() => outcomes.length > n);
    }
    core.close();
    await running;
    expect(outcomes.length).toBe(DIALS);
    for (let i = 0; i < DIALS; i++) {
      const pause = pauses.filter((p) => p.dials === i + 1);
      if (outcomes[i] === "full") {
        expect(pause.length).toBe(0);
        continue;
      }
      let since = 0;
      for (let j = i; j >= 0 && outcomes[j] !== "full"; j--) since++;
      expect(pause.map((p) => p.ms)).toEqual([BACKOFF[Math.min(since - 1, BACKOFF.length - 1)]]);
    }
  });
}, 120_000);
