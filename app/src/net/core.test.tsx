import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { Core, type Link } from "./core";
import { FakeCore, FakeLink, OUTAGE, SESSION, until } from "./core.fake";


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
  await core.call("sessions.list", {});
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
      read: () => (hello ? ((hello = false), Promise.resolve(JSON.stringify({ type: "hello", version: 3 }))) : new Promise<null>(() => {})),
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
    await core.call("sessions.list", {});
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
