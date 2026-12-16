import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { Core, type Link } from "./core";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";

const SESSION = "s1";
const OUTAGE = 60_000;

/** A Core stand-in: threads whose events keep growing, each link pushed the thread it read last, as the real Core does. */
class FakeCore {
  threads = new Map<string, ThreadEvent[]>();
  links = new Set<FakeLink>();
  now = 0;
  down = false;
  downUntil = 0;
  /** While true, `sessions.list` waits for `answer`. */
  holdList = false;
  listed: { link: FakeLink; id: number }[] = [];
  created: { link: FakeLink; id: number; params: unknown }[] = [];
  configs: { link: FakeLink; id: number; params: unknown }[] = [];
  goals: { link: FakeLink; id: number; params: unknown }[] = [];
  swarms: { link: FakeLink; id: number; params: unknown }[] = [];
  /** Answers for the next thread.reads in order: null answers normally, a function gives the frame to send instead, or undefined to send nothing. */
  faults: (((id: number) => unknown) | null)[] = [];
  /** The thread.read requests in order. */
  reads: { after: number | null; before: number | null }[] = [];
  /** Most events in one page, as Core caps pages by bytes too. */
  pageSize = 200;

  get events(): ThreadEvent[] {
    return this.thread("main");
  }

  thread(name: string): ThreadEvent[] {
    if (!this.threads.has(name)) this.threads.set(name, []);
    return this.threads.get(name)!;
  }

  append(count: number, name = "main"): void {
    const events = this.thread(name);
    for (let i = 0; i < count; i++) {
      const event: ThreadEvent = { seq: events.length + 1, at: this.now, type: "text", text: `e${events.length + 1}` };
      events.push(event);
      for (const link of this.links) if (link.watch === name) link.push({ type: "event", session: SESSION, thread: name, event });
    }
  }

  dial = async (): Promise<Link> => {
    if (this.down && this.now < this.downUntil) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    this.down = false;
    const link = new FakeLink(this);
    this.links.add(link);
    link.push({ type: "hello", version: 2 });
    return link;
  };

  /** Drops every link; dials fail until `ms` of the injected clock pass. */
  cut(ms: number): void {
    this.down = true;
    this.downUntil = this.now + ms;
    for (const link of this.links) link.end();
    this.links.clear();
  }
}

class FakeLink implements Link {
  queue: (string | null)[] = [];
  wake: (() => void) | null = null;
  watch: string | null = null;
  closed = false;
  constructor(private core: FakeCore) {}

  push(frame: unknown): void {
    this.queue.push(JSON.stringify(frame));
    this.wake?.();
  }

  end(): void {
    this.queue.push(null);
    this.wake?.();
  }

  async write(data: string): Promise<void> {
    const request = JSON.parse(data) as {
      id: number;
      method: string;
      params?: { thread: string; after?: number | null; before?: number | null; unwatch?: boolean | null };
    };
    if (request.method === "sessions.list") {
      if (this.core.holdList) this.core.listed.push({ link: this, id: request.id });
      else this.push({ type: "reply", id: request.id, reply: { method: "sessions.list", result: [] } });
      return;
    }
    if (request.method === "session.create") {
      this.core.created.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.method === "session.config") {
      this.core.configs.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.method === "session.goal") {
      this.core.goals.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.method === "session.swarm") {
      this.core.swarms.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.params?.unwatch) {
      this.watch = null;
      this.push({ type: "reply", id: request.id, reply: { method: "thread.read", result: [] } });
      return;
    }
    const { thread, after, before } = request.params!;
    this.core.reads.push({ after: after ?? null, before: before ?? null });
    const fault = this.core.faults.shift();
    if (fault) {
      const frame = fault(request.id);
      if (frame !== undefined) this.push(frame);
      return;
    }
    const events = this.core.thread(thread);
    const size = this.core.pageSize;
    const page = after != null ? events.filter((e) => e.seq > after).slice(0, size) : events.filter((e) => before == null || e.seq < before).slice(-size);
    this.watch = thread;
    this.push({ type: "reply", id: request.id, reply: { method: "thread.read", result: page } });
  }

  async read(): Promise<string | null> {
    while (!this.queue.length) await new Promise<void>((done) => (this.wake = done));
    return this.queue.shift()!;
  }

  close(): void {
    this.closed = true;
    this.end();
  }
}

function session(id: string, title: string, rev = 1): Session {
  return { id, dir: "/w", agent: "stub", title, status: "done", goal: false, created: 0, active: 0, rev };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !check(); i++) await new Promise((done) => setTimeout(done, 1));
  expect(check()).toBe(true);
}

test("acceptance 21: after 60 s offline the client reconnects and the thread has every event once", async () => {
  const fake = new FakeCore();
  fake.append(250);
  const pauses: number[] = [];
  const core = new Core(fake.dial, async (ms) => {
    pauses.push(ms);
    fake.now += ms;
  });
  const states: string[] = [];
  effect(() => {
    states.push(core.state());
  });
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 250);
  fake.append(10);
  await until(() => view.last() === 260);

  fake.cut(OUTAGE);
  fake.append(450);
  await until(() => view.last() === fake.events.length);
  core.close();

  const seqs = view.events().map((e) => e.seq);
  const first = seqs[0];
  expect(first).toBe(51);
  expect(states).toEqual(["connecting", "open", "reconnecting", "unreachable", "open"]);
  expect(seqs).toEqual(Array.from({ length: fake.events.length - first + 1 }, (_, i) => first + i));
  expect(pauses.reduce((a, b) => a + b, 0) >= OUTAGE).toBe(true);
  expect(Math.max(...pauses)).toBe(8000);
});

test("a pushed event past a gap makes the client read the missing ones", async () => {
  const fake = new FakeCore();
  fake.append(5);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5);
  const link = [...fake.links][0];
  link.watch = null;
  fake.append(2);
  link.watch = "main";
  link.push({ type: "event", session: SESSION, thread: "main", event: fake.events[6] });
  await until(() => view.last() === 7);
  core.close();
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test("an event pushed before the first read does not cut the history before it", async () => {
  const fake = new FakeCore();
  fake.append(3);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const link = [...fake.links][0];
  link.watch = "main";
  const view = core.watch(SESSION, "main");
  fake.append(1);
  await until(() => view.last() === 4);
  core.close();
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
});

test("a Core that closes before hello is dialled again only after a wait", async () => {
  let dials = 0;
  const pauses: number[] = [];
  const core = new Core(async () => {
    dials += 1;
    const link: Link = { write: async () => {}, read: async () => null, close: () => {} };
    return link;
  }, async (ms) => {
    pauses.push(ms);
    if (pauses.length === 3) core.close();
  });
  await core.run();
  expect(dials).toBe(3);
  expect(pauses).toEqual([500, 1000, 2000]);
});

test("opening a thread again makes it live again, and a reconnect keeps the open one live", async () => {
  const fake = new FakeCore();
  fake.append(2, "a");
  fake.append(2, "b");
  const core = new Core(fake.dial, async (ms) => {
    fake.now += ms;
  });
  core.run();
  await until(() => core.state() === "open");
  const a = core.watch(SESSION, "a");
  await until(() => a.last() === 2);
  const b = core.watch(SESSION, "b");
  await until(() => b.last() === 2);
  fake.append(1, "a");
  expect(core.watch(SESSION, "a")).toBe(a);
  await until(() => a.last() === 3);
  fake.append(1, "a");
  await until(() => a.last() === 4);

  core.watch(SESSION, "b");
  await until(() => [...fake.links][0].watch === "b");
  fake.cut(0);
  await until(() => [...fake.links].some((link) => link.watch === "b"));
  fake.append(2, "b");
  await until(() => b.last() === 4);
  core.close();
  expect(a.events().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  expect(b.events().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
});

test("a left thread takes no pushes and is not read again after a reconnect", async () => {
  const fake = new FakeCore();
  fake.append(2, "a");
  const core = new Core(fake.dial, async (ms) => {
    fake.now += ms;
  });
  core.run();
  await until(() => core.state() === "open");
  const a = core.watch(SESSION, "a");
  await until(() => a.last() === 2);
  core.leave();
  await until(() => [...fake.links].every((link) => link.watch === null));
  fake.append(1, "a");
  fake.cut(0);
  await until(() => fake.links.size === 1 && core.listed());
  fake.append(1, "a");
  await core.call("sessions.list");
  core.close();
  expect(a.last()).toBe(2);
  expect([...fake.links].some((link) => link.watch === "a")).toBe(false);
});

test("a link that goes silent is probed, then dropped and dialled again", async () => {
  const silent: string[] = [];
  let dials = 0;
  const core = new Core(async () => {
    dials += 1;
    if (dials > 1) return new FakeCore().dial();
    let hello = true;
    return {
      write: async (data: string) => {
        silent.push(JSON.parse(data).method);
      },
      read: () => (hello ? ((hello = false), Promise.resolve(JSON.stringify({ type: "hello", version: 2 }))) : new Promise<null>(() => {})),
      close: () => {},
    };
  }, async () => {}, 20);
  core.run();
  await until(() => dials === 2 && core.state() === "open");
  core.close();
  expect(silent).toEqual(["sessions.list", "sessions.list"]);
});

test("a request whose send fails rejects at once", async () => {
  let link: FakeLink | null = null;
  const fake = new FakeCore();
  const core = new Core(async () => (link = (await fake.dial()) as FakeLink), async () => {});
  core.run();
  await until(() => core.state() === "open");
  link!.write = async () => {
    throw new Error("ERR_NSH_QUOTA_EXCEEDED");
  };
  let error = "";
  await core.call("workflows.list").catch((e) => (error = String(e)));
  core.close();
  expect(error).toBe("Error: ERR_NSH_QUOTA_EXCEEDED");
});

test("a JSON null frame drops the connection, a rejected close is logged, and the client dials again", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const first = [...fake.links][0];
  first.close = () => {
    first.closed = true;
    first.end();
    return Promise.reject(new Error("ERR_SOCKET_CLOSED"));
  };
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => warned.push(args.join(" "));
  try {
    first.queue.push("null");
    first.wake?.();
    await until(() => first.closed && fake.links.size === 2 && core.state() === "open");
    await until(() => warned.includes("core: closing the connection failed: Error: ERR_SOCKET_CLOSED"));
  } finally {
    console.warn = warn;
  }
  core.close();
});

test("a failed thread.read drops the connection, the next one reads again, and the waits grow until a resync succeeds", async () => {
  const fake = new FakeCore();
  fake.append(3);
  fake.faults = [
    (id) => ({ type: "reply", id, reply: { method: "thread.read" } }),
    (id) => ({ type: "fail", id, error: { kind: "store", message: "disk busy" } }),
  ];
  const pauses: number[] = [];
  const core = new Core(fake.dial, async (ms) => {
    pauses.push(ms);
  });
  const view = core.watch(SESSION, "main");
  core.run();
  await until(() => view.last() === 3);
  const links = [...fake.links];
  core.close();
  expect(links.map((link) => link.closed)).toEqual([true, true, false]);
  expect(pauses).toEqual([500, 1000]);
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3]);
});

test("a thread Core no longer has is left without dropping the connection", async () => {
  const fake = new FakeCore();
  fake.append(3);
  fake.faults = [(id) => ({ type: "fail", id, error: { kind: "thread_not_found", message: "gone" } })];
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => !fake.faults.length);
  core.watch(SESSION, "main");
  await until(() => view.last() === 3);
  const link = [...fake.links][0];
  expect(fake.links.size).toBe(1);
  expect(link.closed).toBe(false);
  core.close();
});

test("pages cut short by Core's byte cap are read on until an empty page", async () => {
  const fake = new FakeCore();
  fake.append(3);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 3);
  const link = [...fake.links][0];
  link.watch = null;
  fake.append(5);
  fake.pageSize = 2;
  link.watch = "main";
  link.push({ type: "event", session: SESSION, thread: "main", event: fake.events[7] });
  await until(() => view.last() === 8);
  core.close();
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

test("a page that does not continue the thread drops the connection", async () => {
  const fake = new FakeCore();
  fake.append(3);
  fake.faults = [null, (id) => ({ type: "reply", id, reply: { method: "thread.read", result: fake.events.slice(0, 1) } })];
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => fake.links.size === 2 && core.state() === "open" && !fake.faults.length);
  const first = [...fake.links][0];
  await until(() => [...fake.links][1].watch === "main");
  core.close();
  expect(first.closed).toBe(true);
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3]);
});

for (const [answer, frame] of [
  ["an error", (id: number) => ({ type: "fail", id, error: { kind: "store", message: "disk busy" } })],
  ["a page that does not continue", (id: number, fake: FakeCore) => ({ type: "reply", id, reply: { method: "thread.read", result: fake.events.slice(0, 1) } })],
] as const) for (const again of [false, true]) {
  test(`${answer} for a thread read before it was left${again ? " and opened again" : ""} keeps the connection`, async () => {
    const fake = new FakeCore();
    fake.append(3);
    const core = new Core(fake.dial, async () => {});
    core.run();
    await until(() => core.state() === "open");
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 3);
    const link = [...fake.links][0];
    let held: number | null = null;
    fake.faults = [(id) => void (held = id)];
    link.watch = null;
    fake.append(2);
    link.watch = "main";
    link.push({ type: "event", session: SESSION, thread: "main", event: fake.events[4] });
    await until(() => held !== null);
    core.leave();
    if (again) core.watch(SESSION, "main");
    link.push(frame(held!, fake));
    if (again) await until(() => view.last() === 5);
    await core.call("sessions.list");
    const kept = !link.closed && fake.links.size === 1;
    core.close();
    expect(kept).toBe(true);
    expect(view.last()).toBe(again ? 5 : 3);
  });
}

test("older pages are read before the first event until the thread's start, then no more", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
  expect(view.complete()).toBe(false);
  await core.older(view);
  await core.older(view);
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(view.complete()).toBe(true);
  await core.older(view);
  core.close();
  expect(fake.reads.filter((r) => r.before !== null)).toEqual([
    { after: null, before: 4 },
    { after: null, before: 2 },
  ]);
});

test("an older page that does not end right before the first event drops the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  fake.faults = [(id) => ({ type: "reply", id, reply: { method: "thread.read", result: fake.events.slice(0, 1) } })];
  await core.older(view);
  const closed = link.closed;
  core.close();
  expect(closed).toBe(true);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
});

test("an older page answered after the thread was left changes nothing and keeps the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  let held: number | null = null;
  fake.faults = [(id) => void (held = id)];
  const reading = core.older(view);
  await until(() => held !== null);
  core.leave();
  link.push({ type: "fail", id: held!, error: { kind: "store", message: "disk busy" } });
  await reading;
  const closed = link.closed;
  core.close();
  expect(closed).toBe(false);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
});

test("an older page answered after the watch moved to another thread still lands in its view", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.append(1, "w");
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  let held: number | null = null;
  fake.faults = [(id) => void (held = id)];
  const reading = core.older(view);
  await until(() => held !== null);
  const worker = core.watch(SESSION, "w");
  await until(() => worker.last() === 1);
  link.push({ type: "reply", id: held!, reply: { method: "thread.read", result: fake.events.slice(1, 3) } });
  await reading;
  const closed = link.closed;
  core.close();
  expect(closed).toBe(false);
  expect(view.events().map((e) => e.seq)).toEqual([2, 3, 4, 5]);
});

test("the same page asked for again after the watch left and came back is read once and keeps the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.append(1, "w");
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  let held: number | null = null;
  fake.faults = [(id) => void (held = id)];
  const reading = core.older(view);
  await until(() => held !== null);
  core.watch(SESSION, "w");
  core.watch(SESSION, "main");
  await core.older(view);
  link.push({ type: "reply", id: held!, reply: { method: "thread.read", result: fake.events.slice(1, 3) } });
  await reading;
  const closed = link.closed;
  const before = fake.reads.filter((r) => r.before !== null);
  core.close();
  expect(closed).toBe(false);
  expect(before).toEqual([{ after: null, before: 4 }]);
  expect(view.events().map((e) => e.seq)).toEqual([2, 3, 4, 5]);
});

test("an older page reply without a result drops the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  fake.faults = [(id) => ({ type: "reply", id, reply: { method: "thread.read" } })];
  await core.older(view);
  const closed = link.closed;
  core.close();
  expect(closed).toBe(true);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
});

test("a read asked for while a page lands is not dropped", async () => {
  const fake = new FakeCore();
  fake.append(7);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 7 && fake.reads.length === 2);
  effect(() => {
    if (view.events().length > 2 && !view.complete()) void core.older(view);
  });
  await core.older(view);
  await until(() => view.complete());
  core.close();
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test("a session pushed while sessions.list is answered is not undone by the reply", async () => {
  const fake = new FakeCore();
  fake.holdList = true;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => fake.listed.length === 1);
  const { link, id } = fake.listed[0];
  link.push({ type: "session", id: "gone", session: null });
  link.push({ type: "session", id: "new", session: session("new", "fresh", 2) });
  link.push({ type: "reply", id, reply: { method: "sessions.list", result: [session("gone", "old", 1), session("kept", "kept", 1), session("new", "stale", 1)] } });
  await until(() => core.sessions().length === 2);
  core.close();
  expect(core.sessions().map((s) => `${s.id}:${s.title}`)).toEqual(["new:fresh", "kept:kept"]);
});

test("closing while a dial is pending closes the link it returns", async () => {
  const fake = new FakeCore();
  let finish: (() => void) | null = null;
  const core = new Core(async () => {
    await new Promise<void>((done) => (finish = done));
    return fake.dial();
  }, async () => {});
  const running = core.run();
  await until(() => finish !== null);
  core.close();
  finish!();
  await running;
  expect([...fake.links][0].closed).toBe(true);
  expect(core.state()).toBe("connecting");
});

test("a dial Core refuses, such as a stale token, is not shown as Core not running", async () => {
  const states: string[] = [];
  let dials = 0;
  const core = new Core(async () => {
    dials += 1;
    throw Object.assign(new Error(dials === 1 ? "connection refused" : "handshake rejected: 401"), { code: dials === 1 ? "ECONNREFUSED" : "EPROTO" });
  }, async () => {
    states.push(core.state());
    if (dials === 3) core.close();
  });
  await core.run();
  expect(states).toEqual(["unreachable", "reconnecting", "reconnecting"]);
});

test("after a reconnect the session list counts as listed only once the new Core answers sessions.list", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  fake.holdList = true;
  fake.cut(0);
  await until(() => fake.listed.length === 1);
  expect(core.state()).toBe("open");
  expect(core.listed()).toBe(false);
  const { link, id } = fake.listed[0];
  link.push({ type: "reply", id, reply: { method: "sessions.list", result: [] } });
  await until(() => core.listed());
  core.close();
});

test("create does not re-insert a session deleted by push before the session.create reply arrives", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());

  // Case 1: create push then delete push arrive before the session.create reply.
  const first = core.create({ dir: "/w", agent: "stub", model: null, text: "hi", goal: false });
  await until(() => fake.created.length === 1);
  const c1 = fake.created[0];
  const s1 = session("s-del", "hi");
  c1.link.push({ type: "session", id: s1.id, session: s1 });
  await until(() => core.sessions().some((s) => s.id === s1.id));
  c1.link.push({ type: "session", id: s1.id, session: null });
  await until(() => !core.sessions().some((s) => s.id === s1.id));
  c1.link.push({ type: "reply", id: c1.id, reply: { method: "session.create", result: s1 } });
  const r1 = await first;
  expect(r1.live).toBe(false);
  expect(core.sessions().some((s) => s.id === s1.id)).toBe(false);

  // Case 2: reply arrives before any push -> inserted immediately and marked live.
  const second = core.create({ dir: "/w", agent: "stub", model: null, text: "go", goal: false });
  await until(() => fake.created.length === 2);
  const c2 = fake.created[1];
  const s2 = session("s-live", "go");
  c2.link.push({ type: "reply", id: c2.id, reply: { method: "session.create", result: s2 } });
  const r2 = await second;
  expect(r2.live).toBe(true);
  expect(core.sessions().map((s) => s.id)).toEqual(["s-live"]);
  core.close();
});

test("coalesced events frames append contiguously and fill on sequence gaps", async () => {
  const fake = new FakeCore();
  fake.append(2);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());

  const view = core.watch(SESSION, "main");
  await until(() => view.events().length === 2);

  // Contiguous coalesced batch appends without re-reading.
  const link = [...fake.links][0];
  const readsBefore = fake.reads.length;
  const ev3: ThreadEvent = { seq: 3, at: 10, type: "text", text: "e3" };
  const ev4: ThreadEvent = { seq: 4, at: 11, type: "text", text: "e4" };
  fake.events.push(ev3, ev4);
  link.push({ type: "events", session: SESSION, thread: "main", events: [ev3, ev4] });
  await until(() => view.events().length === 4);
  expect(view.events().map((e: ThreadEvent) => e.seq)).toEqual([1, 2, 3, 4]);
  expect(fake.reads.length).toBe(readsBefore);

  // Batch with a missing seq triggers fill() and restores full continuity.
  const ev5: ThreadEvent = { seq: 5, at: 12, type: "text", text: "e5" };
  const ev6: ThreadEvent = { seq: 6, at: 13, type: "text", text: "e6" };
  fake.events.push(ev5, ev6);
  link.push({ type: "events", session: SESSION, thread: "main", events: [ev6] });
  await until(() => view.events().length === 6);
  expect(view.events().map((e: ThreadEvent) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(fake.reads.length).toBeGreaterThan(readsBefore);
  core.close();
});

test("leave drops the connection when unwatch fails while still left, and keeps it when another thread was watched", async () => {
  const fake = new FakeCore();
  fake.append(2, "a");
  fake.append(2, "b");
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const a = core.watch(SESSION, "a");
  await until(() => a.last() === 2);

  // Case 1: unwatch write fails while still left -> drops connection so Core stops pushing, and reconnects unwatched.
  const first = [...fake.links][0];
  const origWrite1 = first.write.bind(first);
  first.write = async (data: string) => {
    const req = JSON.parse(data) as { params?: { unwatch?: boolean } };
    if (req.params?.unwatch) throw new Error("ERR_NSH_QUOTA_EXCEEDED");
    return origWrite1(data);
  };
  core.leave();
  await until(() => first.closed && fake.links.size === 2 && core.state() === "open");
  const second = [...fake.links][1];
  expect(second.watch).toBe(null);

  // Case 2: unwatch reply fails AFTER watch("b") already took over -> keeps connection open.
  core.watch(SESSION, "a");
  await until(() => second.watch === "a");
  let heldUnwatchId: number | null = null;
  const origWrite2 = second.write.bind(second);
  second.write = async (data: string) => {
    const req = JSON.parse(data) as { id: number; params?: { unwatch?: boolean } };
    if (req.params?.unwatch) {
      heldUnwatchId = req.id;
      return;
    }
    return origWrite2(data);
  };
  core.leave();
  await until(() => heldUnwatchId !== null);
  const b = core.watch(SESSION, "b");
  await until(() => b.last() === 2);
  second.push({ type: "fail", id: heldUnwatchId!, error: { kind: "store", message: "late unwatch fail" } });
  await core.call("sessions.list");
  expect(second.closed).toBe(false);
  expect(second.watch).toBe("b");
  core.close();
});

test("session metadata monotonic rev converges across out-of-order pushes, session.config replies, stale list snapshots, and Core restarts", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  const link = [...fake.links][0];

  const snap = (rev: number, model: string | null, level: string | null): Session => ({
    ...session(SESSION, "rev test"),
    model,
    level,
    rev,
  });

  // Seed rev 1 (opus / null).
  link.push({ type: "session", id: SESSION, session: snap(1, "opus", null) });
  await until(() => core.sessions()[0]?.rev === 1);

  // Order 1: R1(rev 2, sonnet/null) -> R2(rev 3, sonnet/high) -> late P1(rev 2) -> P2(rev 3): must stay sonnet/high, never revert on P1.
  const c1 = core.call("session.config", { session: SESSION, model: "sonnet", level: null });
  await until(() => fake.configs.length === 1);
  link.push({ type: "reply", id: fake.configs[0].id, reply: { method: "session.config", result: snap(2, "sonnet", null) } });
  await c1;
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe(null);

  const c2 = core.call("session.config", { session: SESSION, model: "sonnet", level: "high" });
  await until(() => fake.configs.length === 2);
  link.push({ type: "reply", id: fake.configs[1].id, reply: { method: "session.config", result: snap(3, "sonnet", "high") } });
  await c2;
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe("high");

  // Late P1(rev 2) and P2(rev 3) must not revert rev 3.
  link.push({ type: "session", id: SESSION, session: snap(2, "sonnet", null) });
  link.push({ type: "session", id: SESSION, session: snap(3, "sonnet", "high") });
  await until(() => link.queue.length === 0);
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe("high");

  // Order 2: another client pushes P4(rev 4, m3/low) BEFORE our local R3(rev 3) arrives -> remote rev 4 wins, never masked.
  const c3 = core.call("session.config", { session: SESSION, model: "opus", level: "low" });
  await until(() => fake.configs.length === 3);
  link.push({ type: "session", id: SESSION, session: snap(5, "m3", "low") });
  await until(() => core.sessions()[0]?.rev === 5);
  link.push({ type: "reply", id: fake.configs[2].id, reply: { method: "session.config", result: snap(4, "opus", "low") } });
  await c3;
  expect(core.sessions()[0]?.model).toBe("m3");
  expect(core.sessions()[0]?.level).toBe("low");
  expect(core.sessions()[0]?.rev).toBe(5);

  // Order 3: stale sessions.list snapshot (rev 1) after in-flight push (rev 3) keeps rev 3; newer snapshot (rev 4) beats older in-flight push (rev 2).
  fake.holdList = true;
  fake.cut(0);
  await until(() => fake.listed.length === 1);
  // On reconnect (`hello`), rev table cleared so a restarted Core starting at rev 1 is accepted cleanly.
  const listReq = fake.listed[0];
  listReq.link.push({ type: "session", id: SESSION, session: snap(3, "sonnet", "high") });
  listReq.link.push({ type: "reply", id: listReq.id, reply: { method: "sessions.list", result: [snap(1, "opus", null)] } });
  await until(() => core.listed());
  expect(core.sessions()[0]?.rev).toBe(3);
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe("high");

  // Order 4: session.goal reply applies immediately via monotonic rev and is not reverted by a late lower-rev push.
  const g1 = core.call("session.goal", { session: SESSION, on: true, replace: true });
  await until(() => fake.goals.length === 1);
  const goalSnap: Session = { ...snap(6, "sonnet", "high"), goal: true, status: "waiting", tasks: null, progress: null };
  fake.goals[0].link.push({ type: "reply", id: fake.goals[0].id, reply: { method: "session.goal", result: goalSnap } });
  await g1;
  expect(core.sessions()[0]?.goal).toBe(true);
  expect(core.sessions()[0]?.status).toBe("waiting");
  expect(core.sessions()[0]?.rev).toBe(6);
  fake.goals[0].link.push({ type: "session", id: SESSION, session: { ...snap(5, "sonnet", "high"), goal: false, status: "done" } });
  await until(() => fake.goals[0].link.queue.length === 0);
  expect(core.sessions()[0]?.goal).toBe(true);
  expect(core.sessions()[0]?.status).toBe("waiting");

  // Order 4b: session.swarm reply applies immediately via monotonic rev and is not reverted by a late lower-rev push.
  const sw1 = core.call("session.swarm", { session: SESSION, workflow: "ely" });
  await until(() => fake.swarms.length === 1);
  const swarmSnap: Session = {
    ...snap(7, "sonnet", "high"),
    goal: true,
    status: "waiting",
    workflow: "ely",
    workers: [{ role: { name: "reviewer", agent: "stub", model: null, level: null } }],
  };
  fake.swarms[0].link.push({ type: "reply", id: fake.swarms[0].id, reply: { method: "session.swarm", result: swarmSnap } });
  await sw1;
  expect(core.sessions()[0]?.workflow).toBe("ely");
  expect(core.sessions()[0]?.workers?.map((w) => w.role.name)).toEqual(["reviewer"]);
  expect(core.sessions()[0]?.rev).toBe(7);
  fake.swarms[0].link.push({ type: "session", id: SESSION, session: { ...snap(6, "sonnet", "high"), workflow: null, workers: [] } });
  await until(() => fake.swarms[0].link.queue.length === 0);
  expect(core.sessions()[0]?.workflow).toBe("ely");
  expect(core.sessions()[0]?.rev).toBe(7);

  // Order 5: higher-rev sessions.list snapshot beats a lower-rev push that arrived while sessions.list was in flight.
  fake.cut(0);
  await until(() => fake.listed.length === 2);
  const listReq2 = fake.listed[1];
  listReq2.link.push({ type: "session", id: SESSION, session: snap(2, "opus", null) });
  listReq2.link.push({ type: "reply", id: listReq2.id, reply: { method: "sessions.list", result: [snap(4, "m3", "low")] } });
  await until(() => core.listed());
  expect(core.sessions()[0]?.rev).toBe(4);
  expect(core.sessions()[0]?.model).toBe("m3");
  expect(core.sessions()[0]?.level).toBe("low");

  core.close();
});

test("reconnect without pre-list push drops old Core high rev and accepts restarted Core revisions", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  const link1 = [...fake.links][0];

  // Old Core reaches rev=50 with Goal on and retrying=true.
  link1.push({ type: "session", id: SESSION, session: { ...session(SESSION, "restarted", 50), goal: true, status: "running", retrying: true } });
  await until(() => core.sessions()[0]?.rev === 50);

  // Core restarts: reconnects with NO pre-list push, first sessions.list returns rev=1, Goal off.
  fake.holdList = true;
  fake.cut(0);
  await until(() => fake.listed.length === 1);
  // Display preserves pre-reconnect list until first list returns so UI does not flicker.
  expect(core.sessions()[0]?.rev).toBe(50);
  const req = fake.listed[0];
  req.link.push({ type: "reply", id: req.id, reply: { method: "sessions.list", result: [{ ...session(SESSION, "restarted", 1), goal: false, status: "waiting" }] } });
  await until(() => core.listed());
  expect(core.sessions()[0]?.rev).toBe(1);
  expect(core.sessions()[0]?.goal).toBe(false);
  expect(core.sessions()[0]?.retrying).toBeUndefined();

  // Subsequent session.goal reply (rev=2) on the restarted Core is accepted and not blocked by old rev=50.
  const call = core.call("session.goal", { session: SESSION, on: true });
  await until(() => fake.goals.length === 1);
  fake.goals[0].link.push({ type: "reply", id: fake.goals[0].id, reply: { method: "session.goal", result: { ...session(SESSION, "restarted", 2), goal: true, status: "waiting" } } });
  await call;
  expect(core.sessions()[0]?.rev).toBe(2);
  expect(core.sessions()[0]?.goal).toBe(true);
  core.close();
});

test("overlapping sessions.list replies never drop new sessions, keep max rev under server reorder, and honor deletes", async () => {
  const fake = new FakeCore();
  fake.holdList = true;
  const core = new Core(fake.dial, async () => {}, 30);
  core.run();
  await until(() => fake.listed.length === 2);
  const [l1, l2] = fake.listed;

  const snap = (id: string, rev: number, goal: boolean): Session => ({ ...session(id, "overlap", rev), goal });

  // Case A (no prior push): L2 returns new session s1(rev=2) first, then older L1 returns [] -> s1 stays and accepts rev=3.
  l2.link.push({ type: "reply", id: l2.id, reply: { method: "sessions.list", result: [snap(SESSION, 2, true)] } });
  await until(() => core.sessions().some((s) => s.id === SESSION && s.rev === 2));
  l1.link.push({ type: "reply", id: l1.id, reply: { method: "sessions.list", result: [] } });
  await until(() => core.listed());
  expect(core.sessions().map((s) => `${s.id}:${s.rev}:${s.goal}`)).toEqual([`${SESSION}:2:true`]);
  l1.link.push({ type: "session", id: SESSION, session: snap(SESSION, 3, false) });
  await until(() => core.sessions()[0]?.rev === 3);
  expect(core.sessions()[0]?.goal).toBe(false);

  // Case B (server executes L2 before L1, replies arbitrary): higher rev wins regardless of reply order.
  fake.listed.length = 0;
  fake.cut(0);
  await until(() => fake.listed.length === 2);
  const [r1, r2] = fake.listed;
  r1.link.push({ type: "reply", id: r1.id, reply: { method: "sessions.list", result: [snap(SESSION, 4, false)] } });
  await until(() => core.listed());
  r2.link.push({ type: "reply", id: r2.id, reply: { method: "sessions.list", result: [snap(SESSION, 3, true)] } });
  await until(() => r2.link.queue.length === 0);
  expect(core.sessions()[0]?.rev).toBe(4);
  expect(core.sessions()[0]?.goal).toBe(false);

  // Case C (delete push sandwiched between two overlapping lists): second list never resurrects deleted session.
  fake.listed.length = 0;
  fake.cut(0);
  await until(() => fake.listed.length === 2);
  const [d1, d2] = fake.listed;
  d1.link.push({ type: "reply", id: d1.id, reply: { method: "sessions.list", result: [snap(SESSION, 1, false)] } });
  await until(() => core.listed());
  expect(core.sessions().map((s) => s.id)).toEqual([SESSION]);
  d1.link.push({ type: "session", id: SESSION, session: null });
  await until(() => core.sessions().length === 0);
  d2.link.push({ type: "reply", id: d2.id, reply: { method: "sessions.list", result: [snap(SESSION, 1, false)] } });
  await until(() => d2.link.queue.length === 0);
  expect(core.sessions()).toEqual([]);
  core.close();
});

test("mismatched protocol version 1 hello is dropped instead of running partial protocol", async () => {
  let dials = 0;
  let droppedFirst = false;
  const core = new Core(async () => {
    dials += 1;
    if (dials === 1) {
      let sent = false;
      return {
        write: async () => {},
        read: () => (sent ? Promise.resolve(null) : ((sent = true), Promise.resolve(JSON.stringify({ type: "hello", version: 1 })))),
        close: () => {
          droppedFirst = true;
        },
      };
    }
    return new FakeCore().dial();
  }, async () => {});
  core.run();
  await until(() => dials === 2 && core.listed());
  core.close();
  expect(droppedFirst).toBe(true);
});
