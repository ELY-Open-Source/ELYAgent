import { expect, open, test } from "nsh/test";
import { closeSetup, openSetup } from "./composer/openSetup";
import { forAll } from "./prop";

type Asked = { link: number; id: number; method: string; params?: { session?: string; lean?: boolean } };
type Made = { id: string; dir: string; active: number; commands: string[]; rev?: number };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };

/** The whole app on a Core that leaves commands out when asked (`knows`), or on an older one that sends them along whatever it is asked. */
async function whole(knows: boolean, sessions: Made[], agents = [AGENT]) {
  let due: Asked[] = [];
  let rev = 1;
  let [link, lean, refuse] = [0, false, false];
  const read: string[] = [];
  /** Requests for a table kept back until `release`, and how each table asked for went. */
  let [holding, held] = [false, [] as Asked[]];
  const went: { of: string; ok: boolean }[] = [];
  const table = (s: Made) => s.commands.map((name) => ({ name, description: "d" }));
  const sent = (s: Made) => ({ id: s.id, dir: s.dir, agent: "a", title: s.id, status: "waiting", goal: false, created: 1, active: s.active, rev: s.rev ?? 1, ...(lean ? (s.commands.length ? { offers: s.commands.join() } : {}) : { commands: table(s) }) });
  const results: Record<string, (a: Asked) => unknown> = { "sessions.list": (a) => ((lean = knows && a.params?.lean === true), { sessions: sessions.map(sent), more: false }), "agents.list": () => ({ agents, catalog: null }), "workflows.list": () => [], "automations.list": () => [], "link.get": () => ({ via: null, online: false, revoked: false, expired: false }), "session.git": () => null, "thread.read": () => [], "thread.turns": () => ({ turns: [], more: false }), "skills.list": () => ({ skills: [], more: false }) };
  if (knows) results["session.commands"] = (a) => {
    const s = sessions.find((x) => x.id === a.params!.session)!;
    read.push(s.commands.join());
    return { offers: s.commands.join(), commands: table(s) };
  };
  const app = await open("./App.props.fixture.tsx", {
    width: 1200, height: 800, platform: "windows", reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const answer = async () => {
    for (let round = 0; round < 12 && due.length; round++) {
      const now = due;
      due = [];
      for (const a of now) {
        if (a.method === "dial") [link, lean] = [a.link, false];
        if (holding && a.method === "session.commands") {
          held.push(a);
          continue;
        }
        const known = a.method in results && !(refuse && a.method === "session.commands");
        await app.host.send("frames", { link: a.link, frames: [a.method === "dial" ? { type: "hello", version: 4 } : known ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method](a) } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }] });
      }
    }
  };
  const until = async (what: string, check: () => boolean) => {
    for (let i = 0; i < 150 && !check(); i++) {
      await app.wait(10);
      await answer();
    }
    expect([what, check()]).toEqual([what, true]);
  };
  /** Changes a session as its agent does, telling the app. */
  const change = async (id: string, commands: string[]) => {
    const s = sessions.find((x) => x.id === id)!;
    s.rev = ++rev;
    s.commands = commands;
    await app.host.send("frames", { link, frames: [{ type: "session", id, session: sent(s) }] });
    await answer();
  };
  const drop = async (id: string) => {
    sessions.splice(sessions.findIndex((x) => x.id === id), 1);
    await app.host.send("frames", { link, frames: [{ type: "session", id, session: null }] });
    await answer();
  };
  const hold = () => void (holding = true);
  /** The sessions whose tables are asked for and not answered. */
  const waiting = () => held.map((a) => a.params!.session!);
  /** Answers the request kept back longest, from what its session offers now, or refuses it. */
  const release = async (ok: boolean) => {
    const a = held.shift()!;
    const s = sessions.find((x) => x.id === a.params!.session);
    went.push({ of: `${a.link}:${a.params!.session}:${s?.rev}`, ok: ok && !!s });
    await app.host.send("frames", { link: a.link, frames: [ok && s ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method](a) } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }] });
    await answer();
  };
  const cut = async () => {
    held = [];
    await app.host.send("cut", "local");
    await until("Core is gone", () => app.shows("id:conn"));
    await until("Core is back", () => !app.shows("id:conn"));
    await answer();
  };
  const NAMES = ["one", "two", "three", "four"];
  const shown = () => NAMES.filter((n) => app.count(`id:suggest:${n}`) > 0);
  /** The commands the / menu gives now, once they are `want`. */
  const offers = async (want: string[]) => {
    await answer();
    if (app.value("id:composer-input") !== "/") await app.type("id:composer-input", "/");
    await until(`the menu has ${want}`, () => shown().join() === want.join());
  };
  await until("the app", () => app.shows("id:session:local:near"));
  return { app, answer, until, change, drop, hold, waiting, release, cut, shown, went, link: () => link, offers, read, refuse: (v: boolean) => void (refuse = v) };
}
const made = (): Made[] => [{ id: "near", dir: "/p", active: 5, commands: ["one", "two"] }, { id: "twin", dir: "/p", active: 4, commands: ["one", "two"] }, { id: "far", dir: "/q", active: 9, commands: ["three"] }, { id: "bare", dir: "/p", active: 3, commands: [] }];

for (const knows of [true, false]) {
  test(`T229: with a Core that ${knows ? "leaves slash commands out of its sessions" : "sends slash commands along"} the / menu has the open session's, also once they change and after a lost connection, and a new session's has those of the agent's latest one`, async () => {
    const { app, answer, change, offers, until, read } = await whole(knows, made());
    // A new session: the latest of the folder it starts in, the last active session's.
    await offers(["three"]);
    expect(read).toEqual(knows ? ["three"] : []);
    await app.press("id:session:local:near");
    await offers(["one", "two"]);
    await app.press("id:session:local:twin");
    await offers(["one", "two"]);
    expect(read).toEqual(knows ? ["three", "one,two"] : []);
    await change("twin", ["four"]);
    await offers(["four"]);
    await change("twin", ["one", "four"]);
    await app.host.send("cut", "local");
    await until("Core is gone", () => app.shows("id:conn"));
    await until("Core is back", () => !app.shows("id:conn"));
    await answer();
    await offers(["one", "four"]);
    await app.press("id:session:local:bare");
    await answer();
    await app.type("id:composer-input", "/");
    await offers([]);
  });
}

test("T229: commands that could not be read are read again once the connection is back", async () => {
  const { app, offers, until, answer, refuse, read } = await whole(true, made());
  refuse(true);
  await app.press("id:session:local:near");
  await offers([]);
  refuse(false);
  await app.host.send("cut", "local");
  await until("Core is gone", () => app.shows("id:conn"));
  await until("Core is back", () => !app.shows("id:conn"));
  await answer();
  await offers(["one", "two"]);
  expect(read.at(-1)).toBe("one,two");
});

for (const how of ["is deleted", "offers none any more"]) {
  test(`T229: when the session a new one's commands are being read from ${how}, they are read from the next that offers the same`, async () => {
    const { offers, hold, waiting, release, change, drop, answer } = await whole(true, [{ id: "near", dir: "/p", active: 5, commands: ["four"] }, { id: "twin", dir: "/p", active: 4, commands: ["one", "two"] }, { id: "last", dir: "/p", active: 3, commands: ["one", "two"] }]);
    await offers(["four"]);
    hold();
    await drop("near");
    expect(waiting()).toEqual(["twin"]);
    if (how === "is deleted") await drop("twin");
    else await change("twin", []);
    await answer();
    expect(waiting()).toEqual(["twin"]);
    await release(true);
    expect(waiting()).toEqual(["last"]);
    await release(true);
    await offers(["one", "two"]);
  });
}

test("T229: a table that could not be read is read again once the agent whose commands are offered was left for one that offers none and is back", async () => {
  const other = { ...AGENT, decl: { ...AGENT.decl, id: "b", name: "Agent B" } };
  const { app, answer, change, hold, release, waiting, offers } = await whole(true, [{ id: "near", dir: "/p", active: 5, commands: [] }, { id: "only", dir: "/p", active: 4, commands: ["one"] }], [AGENT, other]);
  await answer();
  hold();
  const pick = async (name: string) => {
    await openSetup(app);
    await app.press("id:composer-agent");
    await app.press(`id:composer-agent:item:${name === "Agent A" ? 0 : 1}`);
    await closeSetup(app);
    await answer();
  };
  await change("only", ["two"]);
  expect(waiting()).toEqual(["only"]);
  await release(false);
  expect(waiting()).toEqual([]);
  await pick("Agent B");
  await pick("Agent A");
  expect(waiting()).toEqual(["only"]);
  await release(true);
  await offers(["two"]);
});

test("T229 property: whatever is deleted, emptied, changed, opened or cut off while tables are read, once all is still the / menu has the commands of the session it takes them from, or reading them failed, which is tried once as that session stands", async () => {
  const TABLES = [[], ["one"], ["one"], ["two", "three"]];
  const seen = { failed: 0, moved: 0, late: 0, menus: 0 };
  await forAll(20, async (rng, log) => {
    const sessions: Made[] = ["near", "a", "b", "c", "d", "e"].map((id, i) => ({ id, dir: "/p", active: 20 - i, commands: rng.pick(TABLES) }));
    const { app, answer, change, drop, hold, waiting, release, cut, went, link, until, shown } = await whole(true, sessions);
    hold();
    let opened: string | null = null;
    /** Each time the menu takes its commands from another session, that one may be read once more. */
    let moves = 1;
    const source = () => sessions.find((s) => s.id === opened) ?? [...sessions].sort((x, y) => y.active - x.active).find((s) => s.commands.length);
    let from = source()?.id;
    const step = async (what: string, run: () => Promise<unknown>) => {
      log.push(what);
      await run();
      if (source()?.id !== from) [from, moves] = [source()?.id, moves + 1];
    };
    /** With nothing on its way, the menu has what its session offers, unless reading that failed as it stands. */
    const check = async () => {
      const s = source();
      const want = s?.commands ?? [];
      if (app.value("id:composer-input") !== "/") await app.type("id:composer-input", "/");
      await answer();
      if (waiting().length) return;
      const last = went.filter((w) => w.of === `${link()}:${s?.id}:${s?.rev}`).at(-1);
      if (last?.ok === false && want.length > 0 && !shown().length) return void seen.failed++;
      await until(`the menu has ${want}`, () => shown().join() === want.join());
      if (want.length) seen.menus++;
    };
    for (let i = 0; i < 16; i++) {
      if (!waiting().length) await check();
      const s = (rng.int(0, 2) > 0 && source()) || rng.pick(sessions);
      const busy = waiting().length > 0;
      switch (rng.int(0, busy ? 9 : 5)) {
        case 0: case 1:
          if (sessions.length < 2) break;
          if (busy && source()?.id === s.id) seen.moved++;
          await step(`delete ${s.id}`, async () => (s.id === opened && (opened = null), drop(s.id)));
          break;
        case 2: case 3: {
          const next = rng.pick(TABLES);
          await step(`${s.id} offers [${next}]`, () => change(s.id, next));
          break;
        }
        case 4:
          await step(`open ${s.id}`, async () => ((opened = s.id), await app.press(`id:session:local:${s.id}`), answer()));
          break;
        case 5:
          if (rng.int(0, 2)) await step("new session", async () => ((opened = null), await app.press("id:new-session"), answer()));
          else await step("cut", cut);
          break;
        default: {
          const ok = rng.int(0, 3) > 0;
          if (ok && !sessions.some((x) => x.id === waiting()[0])) seen.late++;
          await step(`answer ${waiting()[0]} ${ok}`, () => release(ok));
        }
      }
    }
    while (waiting().length) await step(`answer ${waiting()[0]}`, () => release(rng.int(0, 3) > 0));
    await check();
    const tries = new Map<string, number>();
    for (const w of went) if (!w.ok) tries.set(w.of, (tries.get(w.of) ?? 0) + 1);
    expect([...tries.values()].every((n) => n <= moves)).toBe(true);
  });
  console.info(`slash: ${JSON.stringify(seen)}`);
  expect([seen.failed > 0, seen.moved > 4, seen.late > 0, seen.menus > 8]).toEqual([true, true, true, true]);
}, 120_000);
