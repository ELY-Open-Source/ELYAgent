import { effect } from "nsh";
import { expect, test } from "nsh/test";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Core, type Link, VERSION } from "./core";
import { checked } from "./shapes";
import { FakeCore, FakeLink, OUTAGE, SESSION, until } from "./core.fake";
import { frames } from "../protocol/samples";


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
      read: () => (hello ? ((hello = false), Promise.resolve(JSON.stringify({ type: "hello", version: 4 }))) : new Promise<null>(() => {})),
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

test("V72: leaving twice keeps the first unwatch answerable, so its failure still drops the connection", async () => {
  const fake = new FakeCore();
  fake.append(3);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 3);
  const link = [...fake.links][0];
  fake.unwatchFails = "store";
  core.leave();
  core.leave();
  await until(() => link.closed);
  core.close();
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

test("T133 T23①: a page or push with a malformed event drops the link and leaves the view untouched", async () => {
  for (const bad of [{ seq: 2.5, at: 0, type: "text", text: "x" }, { seq: 2, at: 0, type: "nope" }, { seq: "2", at: 0, type: "text", text: "x" }, null, { seq: 2, at: 0, type: "plan" }, { seq: 2, at: 0, type: "user" }, { seq: 2, at: 0, type: "constructor" }, { seq: 2, at: 0, type: "consult", role: "r" }]) {
    const fake = new FakeCore();
    fake.append(1);
    let dials = 0;
    const core = new Core(async () => {
      dials += 1;
      return fake.dial();
    }, async () => {});
    core.run();
    await until(() => core.state() === "open");
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 1);
    fake.faults.push((id) => ({ type: "reply", id, reply: { method: "thread.read", result: [bad] } }));
    const link = [...fake.links][0];
    link.push({ type: "event", session: SESSION, thread: "main", event: { seq: 3, at: 0, type: "text", text: "gap" } });
    await until(() => link.closed && dials === 2);
    expect(view.events().map((e) => e.seq)).toEqual([1]);
    const again = [...fake.links].find((l) => l !== link)!;
    again.push({ type: "event", session: SESSION, thread: "main", event: bad });
    await until(() => again.closed && dials === 3);
    core.close();
    expect(view.events().map((e) => e.seq)).toEqual([1]);
  }
});

test("T133 T23① property: checked takes every event Core writes and refuses each field set to null, a wrong scalar, [null] or, for an enum, a name it does not list", () => {
  /** Fields an event of Core's samples may lack. */
  const more: ThreadEvent[] = [
    { seq: 1, at: 1, type: "user", text: "t", turn: 1, joined: true, item: "i" },
    { seq: 2, at: 1, type: "tool", id: "t", title: "t", terminal: "o", exit: 1, parent: "p" },
    {
      seq: 3, at: 1, type: "permission", id: "p", options: [{ id: "o", name: "n", kind: "allow_once", scope: "session" }],
      questions: [{ id: "q", kind: "single", header: "h", text: "t", options: [{ value: "v", label: "l", description: "d" }], custom: true, required: true, secret: true }],
    },
    { seq: 4, at: 1, type: "permission", id: "p", answers: [{ id: "q", picked: ["v"], text: "t" }], outcome: { chosen: "accept" } },
  ];
  const events = more.concat(frames.flatMap((f) => (f.type === "events" ? f.events : f.type === "reply" && f.reply.method === "thread.read" ? f.reply.result : [])));
  expect(new Set(events.map((e) => e.type)).size).toBe(11);
  checked(events);
  const free = (p: string[]) => {
    const at = p[0] === "tool" ? p.slice(1) : p;
    return at[0] === "input" || at[0] === "output" || (at[0] === "content" && at.length > 2 && !["type", "path", "oldText", "newText"].includes(at[2]));
  };
  const nullable = (type: string, p: string[]) => {
    const k = p.join(".");
    return (type === "media" && ["mime", "uri", "name"].includes(k)) || /^files\.\d+\.mime$/.test(k) || /^(tool\.)?(title|terminal|exit)$/.test(k) || /^(tool\.)?content\.\d+\.oldText$/.test(k);
  };
  const paths = (v: unknown, at: string[] = []): string[][] =>
    v && typeof v === "object" ? Object.entries(v).flatMap(([k, c]) => [[...at, k], ...paths(c, [...at, k])]) : [];
  const named = (p: string[]) => p[0] !== "content" && p[1] !== "content" && ["type", "kind", "status", "priority", "scope"].includes(p[p.length - 1]);
  let refused = 0;
  let unlisted = 0;
  for (const e of events) {
    for (const p of paths(e)) {
      if (free(p)) continue;
      const was = p.slice(0, -1).reduce((o: any, k) => o[k], e)[p[p.length - 1]];
      const names = named(p) && typeof was === "string" ? ["constructor", "__proto__", "toString", "bogus"] : [];
      unlisted += names.length;
      for (const bad of [null, typeof was === "number" ? "7" : 7, [null], ...names]) {
        if (bad === null && nullable(e.type, p)) continue;
        const copy = JSON.parse(JSON.stringify(e));
        const parent = p.slice(0, -1).reduce((o, k) => o[k], copy);
        parent[p[p.length - 1]] = bad;
        let took = true;
        try {
          checked([copy]);
        } catch {
          took = false;
        }
        if (took) throw new Error(`checked took ${e.type} ${p.join(".")} = ${JSON.stringify(bad)}`);
        refused += 1;
      }
    }
  }
  expect(refused).toBeGreaterThan(500);
  expect(unlisted).toBeGreaterThan(40);
});

test("T133 T23②: a dropped link whose close never ends its read still ends its pump and redials", async () => {
  const fake = new FakeCore();
  let dials = 0;
  const core = new Core(async () => {
    dials += 1;
    const link = (await fake.dial()) as FakeLink;
    if (dials === 1) {
      link.close = () => {
        link.closed = true;
      };
      link.write = async () => {
        throw new Error("write broken");
      };
    }
    return link;
  }, async () => {});
  core.run();
  await until(() => dials === 2 && core.state() === "open");
  core.close();
});

test("T133 T23③: a call whose write hangs ends when the link closes", async () => {
  const fake = new FakeCore();
  let dials = 0;
  let hang = false;
  const core = new Core(async () => {
    dials += 1;
    const link = (await fake.dial()) as FakeLink;
    const write = link.write.bind(link);
    link.write = (data) => (hang ? new Promise<void>(() => {}) : write(data));
    return link;
  }, async () => {});
  core.run();
  await until(() => core.state() === "open" && core.listed());
  hang = true;
  const late = new Promise<string>((done) => setTimeout(() => done("still waiting"), 2000));
  const call = Promise.race([core.call("sessions.list", {}).then(() => "answered", (e) => `failed: ${e}`), late]);
  [...fake.links][0].end();
  expect(await call).toBe("failed: Error: core: connection closed");
  core.close();
});

test("T133 T27③: older runs ready after the page arrives and before it lands, and holds the read through it", async () => {
  const fake = new FakeCore();
  fake.append(250);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 250);
  const firsts: (number | null)[] = [];
  let reads = 0;
  await core.older(view, async () => {
    firsts.push(view.first());
    reads = fake.reads.length;
    await core.older(view);
    firsts.push(view.first());
  });
  expect(firsts).toEqual([51, 51]);
  expect(fake.reads.length).toBe(reads);
  expect(view.first()).toBe(1);
  expect(core.state()).toBe("open");
  core.close();
});

test("T205: a main thread beside an open Worker reads its older page, and the pushes go back to the Worker", async () => {
  const fake = new FakeCore();
  fake.append(250);
  fake.append(3, "w");
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const main = core.watch(SESSION, "main");
  await until(() => main.last() === 250);
  const worker = core.watch(SESSION, "w");
  await until(() => worker.last() === 3);
  await core.older(main);
  expect(main.first()).toBe(51);
  await core.older(main, async () => {});
  expect(main.first()).toBe(1);
  fake.append(1, "w");
  await until(() => worker.last() === 4);
  expect(core.state()).toBe("open");
  core.close();
});

test("T205: a thread drops no events while a page before them is on its way, and reads dropped ones back", async () => {
  const fake = new FakeCore();
  fake.append(250);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 250);
  await core.older(view, async () => expect(core.trim(view, 100)).toBe(false));
  expect([view.first(), view.complete()]).toEqual([1, true]);
  expect(core.trim(view, 100)).toBe(true);
  expect([view.first(), view.complete()]).toEqual([100, false]);
  await core.older(view);
  expect(view.events().map((e) => e.seq)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
  expect(view.complete()).toBe(true);
  core.close();
});

test("T133 T23②: a link dropped for its protocol version handles none of the frames already read", async () => {
  let dials = 0;
  const core = new Core(async () => {
    dials += 1;
    const queue: string[] = [JSON.stringify({ type: "hello", version: 2 }), ...Array.from({ length: 20 }, () => JSON.stringify({ type: "automations", automations: [{ id: "a" }] }))];
    return { write: async () => {}, read: async () => queue.shift() ?? new Promise<null>(() => {}), close: () => {} };
  }, () => new Promise((done) => setTimeout(done, 0)));
  core.run();
  await until(() => dials >= 2);
  core.close();
  expect(core.automations()).toEqual([]);
});

test("T133 T23②: a frame that arrives in the same moment its link is dropped is not handled", async () => {
  let release: ((frame: string) => void) | null = null;
  const queue = [JSON.stringify({ type: "hello", version: VERSION })];
  const core = new Core(async () => ({
    write: async () => {},
    read: () => (queue.length ? Promise.resolve(queue.shift()!) : new Promise<string>((done) => (release = done))),
    close: () => {},
  }), async () => {});
  core.run();
  await until(() => release !== null);
  release!(JSON.stringify({ type: "automations", automations: [{ id: "a", next: 1 }] }));
  core.close();
  await new Promise((done) => setTimeout(done, 20));
  expect(core.automations()).toEqual([]);
});

test("T133 T23③: a write that throws at once fails the call and leaves no reply waiting", async () => {
  const fake = new FakeCore();
  let broken = false;
  const core = new Core(async () => {
    const link = (await fake.dial()) as FakeLink;
    const write = link.write.bind(link);
    link.write = (data) => {
      if (broken) throw new Error("closed");
      return write(data);
    };
    return link;
  }, async () => {});
  core.run();
  await until(() => core.state() === "open" && core.listed());
  broken = true;
  const failed = await core.call("sessions.list", {}).then(() => "answered", (e) => `failed: ${e}`);
  expect(failed).toBe("failed: Error: closed");
  expect((core as unknown as { waiting: Map<number, unknown> }).waiting.size).toBe(0);
  core.close();
});

test("A110: a Worker opens after one page of its session's main thread, though that thread runs and every read of it finds more", async () => {
  const fake = new FakeCore();
  fake.append(50);
  fake.append(3, "w");
  const core = new Core(async () => {
    const link = await fake.dial();
    const read = link.read.bind(link);
    link.read = () => new Promise((done) => setTimeout(done, 0)).then(read);
    return link;
  }, async () => {});
  core.run();
  await until(() => core.state() === "open");
  // A running thread on a slow link: each read of main finds events written while the one before was on its way.
  const grow = (_id: number, params: { thread: string }) => {
    if (params.thread === "main") fake.append(1);
    fake.faults.push(grow);
    return null;
  };
  fake.faults.push(grow);
  const main = core.watch(SESSION, "main");
  expect(await core.arrived(main)).toBe(true);
  expect(main.last() !== null).toBe(true);
  const worker = core.watch(SESSION, "w");
  await until(() => worker.last() === 3);
  const held = main.last();
  core.watch(SESSION, "main");
  await until(() => main.last()! > held!);
  core.close();
  expect(main.events().map((e) => e.seq)).toEqual(Array.from({ length: main.last()! - main.first()! + 1 }, (_, i) => main.first()! + i));
});

test("A110: arrived tells a refused page from an added one, and asking again and again keeps nothing waiting", async () => {
  const fake = new FakeCore();
  fake.append(4);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const gap = [fake.events[1], fake.events[3]];
  fake.faults.push((id) => ({ type: "reply", id, reply: { method: "thread.read", result: gap } }));
  const main = core.watch(SESSION, "main");
  expect(await core.arrived(main)).toBe(false);
  await until(() => main.last() === 4);
  for (let i = 0; i < 100; i++) expect(await core.arrived(main)).toBe(true);
  expect((core as unknown as { landing: Map<string, unknown> }).landing.size).toBe(0);
  core.close();
});

test("A110: arrived settles with the read under way, whatever its answer and however many reads wait behind it", async () => {
  const events = (fake: FakeCore, ...at: number[]) => at.map((i) => fake.events[i]);
  const page = (result: unknown) => ({ reply: { method: "thread.read", result } });
  const fail = (kind: string) => ({ error: { kind, message: kind } });
  /** Each answer to the read under way, and whether it keeps the link; a push moves the thread to 4 before it. */
  const answers: [string, (fake: FakeCore) => object, boolean][] = [
    ["an empty page", () => page([]), true],
    ["the next page", (fake) => page(events(fake, 1, 2)), true],
    ["no such thread", () => fail("thread_not_found"), true],
    ["no such session", () => fail("session_not_found"), true],
    ["a page with a gap", (fake) => page(events(fake, 1, 3)), false],
    ["a page that starts late", (fake) => page(events(fake, 2, 3)), false],
    ["a page already held", (fake) => page(events(fake, 0)), false],
    ["a store error", () => fail("store"), false],
  ];
  for (const [name, answer, kept] of answers) for (const queued of [0, 1, 3]) for (const pushed of [false, true]) {
    const fake = new FakeCore();
    fake.append(1);
    const core = new Core(fake.dial, async () => {});
    core.run();
    await until(() => core.state() === "open");
    const main = core.watch(SESSION, "main");
    await until(() => main.last() === 1);
    await core.arrived(main);
    const [link] = fake.links;
    let id = 0;
    fake.faults.push((n) => void (id = n), ...Array.from({ length: 8 }, () => () => undefined));
    const fill = (core as unknown as { fill: (view: typeof main) => Promise<boolean> }).fill.bind(core);
    for (let i = 0; i <= queued; i++) void fill(main);
    await until(() => id > 0);
    const arrived = core.arrived(main);
    if (!pushed) link.watch = null;
    fake.append(3);
    const body = answer(fake);
    link.push({ type: "error" in body ? "fail" : "reply", id, ...body });
    const got = await Promise.race([arrived, new Promise((done) => setTimeout(() => done("waits"), 500))]);
    expect([name, queued, pushed, got]).toEqual([name, queued, pushed, kept]);
    core.close();
  }
}, 60_000);

test("Unreadable sessions: the sessions Core could not open come with each hello, stay while the link is down, and are none from a Core that does not say", async () => {
  const hellos = [{ skipped: [{ id: "a", reason: "bad json" }, { id: "b", reason: "gone" }] }, { skipped: [{ id: "b", reason: "gone" }], skipped_more: 7 }, {}];
  let hang: (() => void) | null = null;
  let dials = 0;
  let redial: (() => void) | null = null;
  const core = new Core(
    async () => {
      const queue = [JSON.stringify({ type: "hello", version: VERSION, ...hellos[dials++] })];
      return { write: async () => {}, read: () => (queue.length ? Promise.resolve(queue.shift()!) : new Promise<null>((done) => (hang = () => done(null)))), close: () => {} };
    },
    () => new Promise<void>((done) => (redial = done)),
  );
  expect(core.skipped()).toEqual([]);
  core.run();
  for (const [i, [ids, more]] of ([[["a", "b"], 0], [["b"], 7], [[], 0]] as const).entries()) {
    await until(() => dials === i + 1 && hang !== null);
    expect([core.skipped().map((s) => s.id), core.skippedMore()]).toEqual([ids, more]);
    hang!();
    hang = null;
    await until(() => redial !== null);
    expect([core.state() === "open", core.skipped().map((s) => s.id), core.skippedMore()]).toEqual([false, ids, more]);
    if (i < 2) redial!();
    redial = null;
  }
  core.close();
});
