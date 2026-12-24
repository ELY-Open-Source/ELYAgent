import { expect, open, test, type App } from "nsh/test";
import { forAll } from "./prop";
import type { Session } from "./protocol/Session";
import type { ThreadEvent } from "./protocol/ThreadEvent";
import { tally } from "./tally";

type Asked = { link: number; machine: string; id: number; method: string; params?: Record<string, unknown> };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };

/** Core as the test plays it: each machine's sessions and threads, answering what the app asked when `answer` is called. */
class Fake {
  asked: Asked[] = [];
  log: Asked[] = [];
  sessions = new Map<string, Session[]>([["local", []]]);
  threads = new Map<string, ThreadEvent[]>();
  directory = [{ id: "local", name: "here", online: true }];
  /** Requests that wait although `answer` runs. */
  hold = (_: Asked) => false;
  fail = (_: Asked): { kind: string; message: string } | null => null;
  /** Runs as a thread is read, before the page is made. */
  onRead = (_: Asked) => {};
  app!: App;

  async open(options: Record<string, unknown> = {}, modules: Record<string, Record<string, unknown>> = {}): Promise<App> {
    this.app = await open("./App.props.fixture.tsx", {
      // A looping animation makes the driver wait a second after each step.
      width: 1200, height: 800, platform: "windows", reducedMotion: true,
      network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: this.directory }) },
      modules: {
        os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) }, websocket: {
          connect: (url: string) => {
            if (!url.startsWith("ask:")) return { url };
            const a = JSON.parse(url.slice(4)) as Asked;
            this.asked.push(a);
            this.log.push(a);
            return { url };
          },
        },
        "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" }, ...modules,
      } as never,
      ...options,
    });
    await this.app.waitUntil(() => this.log.length > 0);
    await this.answer();
    return this.app;
  }

  thread(machine: string, session: string, thread = "main"): ThreadEvent[] {
    const key = `${machine}/${session}/${thread}`;
    if (!this.threads.has(key)) this.threads.set(key, []);
    return this.threads.get(key)!;
  }

  add(events: ThreadEvent[], event: Record<string, unknown>): ThreadEvent {
    const made = { seq: events.length + 1, at: 0, ...event } as ThreadEvent;
    events.push(made);
    return made;
  }

  private reply(a: Asked): unknown {
    const p = a.params ?? {};
    if (a.method === "dial") return { type: "hello", version: 4 };
    const no = this.fail(a);
    if (no) return { type: "fail", id: a.id, error: no };
    const result: Record<string, () => unknown> = {
      "sessions.list": () => ({ sessions: this.sessions.get(a.machine) ?? [], more: false }),
      "agents.list": () => ({ agents: [AGENT], catalog: null }),
      "workflows.list": () => [], "automations.list": () => [],
      "link.get": () => ({ via: null, online: false, revoked: false, expired: false }),
      "session.git": () => ({ branch: "b", upstream: "origin/b", ahead: 0, changed: 0, pr: null, pr_error: null }),
      "thread.read": () => {
        if (p.unwatch) return [];
        this.onRead(a);
        const all = this.thread(a.machine, p.session as string, p.thread as string);
        return p.before != null ? all.filter((e) => e.seq < (p.before as number)).slice(-50) : p.after != null ? all.filter((e) => e.seq > (p.after as number)).slice(0, 50) : all.slice(-50);
      },
    };
    return a.method in result ? { type: "reply", id: a.id, reply: { method: a.method, result: result[a.method]() } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } };
  }

  /** Answers what was asked and what that asks in turn, at most `rounds` times over. */
  async answer(rounds = 12): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      const now = this.asked.filter((a) => !this.hold(a));
      if (!now.length) return;
      this.asked = this.asked.filter((a) => this.hold(a));
      for (const a of now) await this.app.host.send("frames", { link: a.link, frames: [this.reply(a)] });
    }
  }

  async push(machine: string, frame: unknown): Promise<void> {
    const link = this.log.findLast((a) => a.machine === machine)!.link;
    await this.app.host.send("frames", { link, frames: [frame] });
  }

  /** Puts `change` on a session and pushes it. */
  async change(machine: string, id: string, change: Partial<Session>): Promise<void> {
    const list = this.sessions.get(machine)!.map((s) => (s.id === id ? ({ ...s, ...change, rev: s.rev + 1 }) as Session : s));
    this.sessions.set(machine, list);
    await this.push(machine, { type: "session", id, session: list.find((s) => s.id === id) });
  }

  reads(thread?: string): number {
    return this.log.filter((a) => a.method === "thread.read" && !a.params?.unwatch && (thread === undefined || a.params?.thread === thread)).length;
  }

  /** Drops a machine's connection and answers the next one. */
  async reconnect(machine: string): Promise<void> {
    const dials = () => this.log.filter((a) => a.machine === machine && a.method === "dial").length;
    const before = dials();
    await this.app.host.send("cut", machine);
    await this.app.waitUntil(() => dials() > before);
    await this.answer();
  }
}

const session = (id: string, more: Record<string, unknown> = {}): Session => ({ id, dir: "/w/p", agent: "a", title: `title ${id}`, status: "waiting", goal: false, created: 1, active: 1, rev: 1, ...more }) as unknown as Session;
const WORKERS = { workflow: "w", workers: [{ role: { name: "dev", agent: "a", model: null, level: null } }] };

test("I52 I59 I63 property: opening a Worker beside a running main thread waits for the one page on its way and no more, coming and going leaves the main thread's column as it was, and a request that comes meanwhile brings the main thread back with what it asks", async () => {
  const seen = tally("opened with a page of the main thread on its way", "opened with none", "a request comes while the Worker is open", "back to the main thread");
  await forAll(8, async (rng, log) => {
    const core = new Fake();
    const running = rng.int(0, 2) > 0;
    log.push(running ? "running" : "idle");
    core.sessions.set("local", [session("s", { ...WORKERS, status: running ? "running" : "waiting" })]);
    const main = core.thread("local", "s");
    core.add(main, { type: "user", text: "go", turn: 1 });
    core.add(main, { type: "tool", id: "t1", title: "Look", kind: "read", status: "completed", input: { path: "x" }, output: "seen" });
    core.add(core.thread("local", "s", "dev"), { type: "text", text: "worker says" });
    // A running thread has a newer event for every page read.
    core.onRead = (a) => void (running && a.params?.thread === "main" && core.add(main, { type: "text", text: `more ${main.length}\n\n` }));
    const app = await core.open();
    await app.press("id:session:local:s");
    await core.answer(2);
    await app.press("id:tool:t1");
    const open_ = () => app.accessibility("id:tool:t1")?.expanded;
    expect(open_()).toBe(true);
    for (let round = 0; round < 3; round++) {
      core.hold = (a) => a.method === "thread.read" && a.params?.thread === "main";
      await core.answer();
      const waits = core.asked.length > 0;
      const before = core.reads("dev");
      log.push(`worker, main ${waits ? "on its way" : "still"}`);
      await app.press("id:worker:local:s:dev");
      await core.answer(3);
      expect([log.join(), core.reads("dev") > before]).toEqual([log.join(), !waits]);
      seen.saw("opened with a page of the main thread on its way", waits && core.reads("dev") === before);
      seen.saw("opened with none", !waits && core.reads("dev") > before);
      core.hold = () => false;
      await core.answer(1);
      expect([log.join(), core.reads("dev") > before]).toEqual([log.join(), true]);
      await core.answer(3);
      const beside = app.shows("text:worker says");
      expect([beside, open_()]).toEqual([true, true]);
      if (rng.bool()) {
        const id = `p${round}`;
        log.push("a request comes");
        core.add(main, { type: "permission", id, tool: { id: `x${round}`, title: `Run ${id}`, kind: "execute" }, options: [{ id: `yes${round}`, name: "Allow", kind: "allow_once" }] });
        await core.change("local", "s", { permits: [id] } as never);
        await core.answer(4);
        expect([log.join(), app.shows(`id:approval-option:yes${round}`)]).toEqual([log.join(), true]);
        seen.saw("a request comes while the Worker is open", beside && app.shows(`id:approval-option:yes${round}`));
        core.add(main, { type: "permission", id, outcome: { chosen: `yes${round}` } });
        await core.change("local", "s", { permits: [] } as never);
      } else {
        log.push("back");
        await app.press("id:session:local:s");
        await core.answer(2);
        expect([log.join(), open_()]).toEqual([log.join(), true]);
        seen.saw("back to the main thread", beside && !app.shows("text:worker says"));
      }
      await core.answer(2);
      expect([log.join(), open_()]).toEqual([log.join(), true]);
    }
  });
  seen.all();
}, 120_000);

test("I61 property: with the changes tab open, each start and end of a turn reads the folder's git state once more, a turn that follows another with no pause included", async () => {
  const seen = tally("start", "next", "end");
  await forAll(5, async (rng, log) => {
    const core = new Fake();
    core.sessions.set("local", [session("s")]);
    core.add(core.thread("local", "s"), { type: "user", text: "go", turn: 1 });
    const app = await core.open();
    await app.press("id:session:local:s");
    await core.answer();
    await app.press("id:panel-toggle");
    await core.answer();
    const reads = () => core.log.filter((a) => a.method === "session.git").length;
    const label = () => app.accessibility("id:session:local:s")!.label!.split(",")[0];
    let [status, turn, ended] = ["waiting", 1, 0];
    for (let step = 0; step < 8; step++) {
      const [before, was] = [reads(), label()];
      const next = status === "running" ? rng.pick(["end", "next"] as const) : "start";
      log.push(next);
      if (next !== "start") ended++;
      status = next === "end" ? "waiting" : "running";
      if (next !== "end") await core.push("local", { type: "event", session: "s", thread: "main", event: core.add(core.thread("local", "s"), { type: "status", status: "running", turn: ++turn }) });
      await core.change("local", "s", { status, ended } as never);
      await core.answer();
      expect([log.join(), reads() > before]).toEqual([log.join(), true]);
      seen.saw("start", was === "Waiting" && label() === "Running");
      seen.saw("end", was === "Running" && label() === "Waiting");
      seen.saw("next", was === "Running" && label() === "Running" && reads() > before);
    }
  });
  seen.all();
}, 120_000);

test("I55 property: when a machine leaves the directory its open session is let go, and once it is back the same press opens it on the new connection; one listed as offline keeps its session open", async () => {
  const seen = tally("leaves", "offline");
  await forAll(5, async (rng, log) => {
    const core = new Fake();
    const peer = { id: "p", name: "peer", online: true };
    core.directory = [...core.directory, peer];
    core.sessions.set("p", [session("far")]);
    core.add(core.thread("p", "far"), { type: "user", text: "hello far" });
    const app = await core.open();
    await app.waitUntil(() => core.log.some((a) => a.machine === "p"));
    await core.answer();
    await app.press("id:session:p:far");
    await core.answer();
    const title = () => app.accessibility("id:thread-title")!.label;
    for (let round = 0; round < 2; round++) {
      expect([log.join(), title(), app.shows("text:hello far")]).toEqual([log.join(), "title far", true]);
      const gone = rng.int(0, 2) > 0;
      log.push(gone ? "leaves" : "offline");
      core.directory = gone ? core.directory.filter((m) => m.id !== "p") : core.directory.map((m) => (m.id === "p" ? { ...m, online: false } : m));
      await core.reconnect("local");
      await app.waitUntil(() => app.count("id:session:p:far") === (gone ? 0 : 1));
      expect([log.join(), title()]).toEqual([log.join(), gone ? "New session" : "title far"]);
      seen.saw("leaves", app.count("id:session:p:far") === 0 && title() === "New session");
      seen.saw("offline", app.accessibility("id:session:p:far")?.label?.includes("Offline") && title() === "title far");
      log.push("back");
      core.directory = [core.directory[0], peer];
      const dials = core.log.length;
      await core.reconnect("local");
      if (gone) await app.waitUntil(() => core.log.slice(dials).some((a) => a.machine === "p"));
      await core.answer();
      const before = core.log.filter((a) => a.machine === "p" && a.method === "thread.read").length;
      if (gone) {
        await app.press("id:session:p:far");
        await core.answer();
        expect(core.log.filter((a) => a.machine === "p" && a.method === "thread.read").length > before).toBe(true);
      }
    }
  });
  seen.all();
}, 120_000);

test("I57 property: a downloaded update restarts at once only when this machine's sessions are listed on this connection and none runs", async () => {
  const seen = tally("listed and idle", "listed and running", "not listed, the last list idle");
  await forAll(6, async (rng, log) => {
    const core = new Fake();
    core.sessions.set("local", [session("s", { status: rng.pick(["running", "waiting"]) })]);
    const app = await core.open({}, { "nsh/updater": { shellInfo: () => ({ version: "0.1.0" }), checkForUpdate: async () => ({ version: "9.9.9", notes: null, canInstall: true, url: "https://u" }), downloadUpdate: async () => null } });
    await app.press("id:open-settings");
    await app.waitFor("id:settings-tab-general");
    await app.press("id:settings-tab-general");
    await app.waitFor("id:settings-update-download");
    await app.press("id:settings-update-download");
    await app.waitFor("id:settings-update-install");
    let listed = true;
    for (let step = 0; step < 5; step++) {
      const running = core.sessions.get("local")!.some((s) => s.status === "running");
      expect([log.join(), app.accessibility("id:settings-update-install")!.label]).toEqual([log.join(), !listed || running ? "Install on quit" : "Restart to update"]);
      const now = app.accessibility("id:settings-update-install")!.label === "Restart to update";
      const waits = core.asked.some((a) => a.method === "sessions.list");
      seen.saw("listed and idle", now && !waits);
      seen.saw("listed and running", !now && !waits && running);
      seen.saw("not listed, the last list idle", !now && waits && !running);
      const op = rng.pick(["turn", "drop"]);
      log.push(op);
      if (op === "turn" && listed) await core.change("local", "s", { status: running ? "waiting" : "running" } as never);
      else if (op === "drop" && listed) {
        core.hold = (a) => a.method === "sessions.list";
        await core.reconnect("local");
        listed = false;
      } else {
        core.hold = () => false;
        await core.answer();
        listed = true;
      }
    }
  });
  seen.all();
}, 120_000);

test("I65 property (every platform): the general page shows the version card everywhere but on iOS", async () => {
  for (const platform of ["windows", "macos", "linux", "android", "ios"] as const) {
    const phone = platform === "android" || platform === "ios";
    const app = await open("./App.tsx", {
      platform, width: phone ? 390 : 1200, height: 844,
      storage: { "mobile.link": JSON.stringify({ via: "cloudflare", url: "https://hub.slow", id: "dev", token: "tok" }) },
      network: { "GET https://hub.slow/api/machines": { body: [] } },
      modules: { os: { homedir: ".tmp/no-core" } },
    });
    await app.waitFor("id:open-settings");
    await app.press("id:open-settings");
    await app.waitFor("id:settings-tab-general");
    await app.press("id:settings-tab-general");
    await app.waitFor("id:lang-en");
    expect([platform, app.count("id:settings-update")]).toEqual([platform, platform === "ios" ? 0 : 1]);
  }
});

test("I80 property: a new session's / menu offers the commands of its agent's latest session that has any, in its folder first", async () => {
  const seen = tally("from its folder, past a later one elsewhere", "from another folder", "none to offer");
  await forAll(16, async (rng, log) => {
    const core = new Fake();
    const turn = rng.int(0, 4);
    /** How many of the sessions have commands: from none to most. */
    const rich = rng.int(0, 2);
    const sessions = Array.from({ length: 5 }, (_, i) => session(`s${i}`, { dir: rng.pick(["/w/p", "/w/q"]), agent: rng.pick(["a", "a", "other"]), active: 10 + ((i * 3 + turn) % 5), commands: rng.int(1, 3) <= rich ? [{ name: `cmd${i}`, description: "d" }] : [] }));
    core.sessions.set("local", sessions);
    const app = await core.open();
    const dir = [...sessions].sort((x, y) => y.active - x.active)[0].dir;
    const offers = [...sessions].sort((x, y) => y.active - x.active).filter((s) => s.agent === "a" && s.commands?.length);
    const from = offers.find((s) => s.dir === dir) ?? offers[0];
    const want = (from?.commands ?? []).map((c) => c.name);
    log.push(JSON.stringify(sessions.map((s) => [s.id, s.dir, s.agent, s.active, s.commands?.length])), dir);
    await app.type("id:composer-input", "/");
    await core.answer();
    const shown = sessions.filter((s) => app.count(`id:suggest:${s.id.replace("s", "cmd")}`) > 0);
    expect([log.join(), shown.map((s) => s.id.replace("s", "cmd"))]).toEqual([log.join(), want]);
    seen.saw("from its folder, past a later one elsewhere", shown.some((s) => s.dir === dir && offers.some((o) => o.dir !== dir && o.active > s.active)));
    seen.saw("from another folder", shown.some((s) => s.dir !== dir));
    seen.saw("none to offer", !shown.length);
  });
  seen.all();
}, 120_000);

test("I53 property: whenever the window loses Core, before, in or after a turn, once it is back its list and the tray say what Core holds, and the tray changes only when that does", async () => {
  const seen = tally("away in a turn", "away with none", "a turn starts while away", "a turn ends while away");
  await forAll(8, async (rng, log) => {
    const core = new Fake();
    core.sessions.set("local", [session("s")]);
    const icons: string[] = [];
    const app = await core.open({}, { "nsh/desktop": { "Tray.set": (o: { icon: { url: string } } | null) => void (o && icons.push(o.icon.url.replace(/.*\/|\.svg/g, ""))) } });
    const label = () => app.accessibility("id:session:local:s")!.label!.split(",")[0];
    const dials = () => core.log.filter((a) => a.machine === "local" && a.method === "dial").length;
    for (let step = 0; step < 6; step++) {
      const [was, links] = [label(), dials()];
      const running = core.sessions.get("local")![0].status === "running";
      const op = rng.pick(["turn", "turn", "drop", "drop in turn"]);
      log.push(op);
      const next = { status: running ? "waiting" : "running" } as Partial<Session>;
      if (op === "turn") await core.change("local", "s", next);
      else {
        // The turn starts or ends while the window is away.
        if (op === "drop in turn") core.sessions.set("local", core.sessions.get("local")!.map((s) => ({ ...s, ...next, rev: s.rev + 1 }) as Session));
        await core.reconnect("local");
      }
      const now = core.sessions.get("local")![0].status === "running";
      expect([log.join(), icons.at(-1), label()]).toEqual([log.join(), now ? "running" : "idle", now ? "Running" : "Waiting"]);
      expect([log.join(), icons.filter((icon, i) => i > 0 && icon === icons[i - 1])]).toEqual([log.join(), []]);
      const away = dials() > links;
      seen.saw("away in a turn", away && was === "Running" && label() === "Running");
      seen.saw("away with none", away && was === "Waiting" && label() === "Waiting");
      seen.saw("a turn starts while away", away && was === "Waiting" && label() === "Running");
      seen.saw("a turn ends while away", away && was === "Running" && label() === "Waiting");
    }
  });
  seen.all();
}, 120_000);

test("I63: Continue refused because the folder is busy says so on its session", async () => {
  const core = new Fake();
  core.sessions.set("local", [session("s", { status: "stuck" }), session("t")]);
  core.add(core.thread("local", "s"), { type: "error", message: "agent exited", kind: "agent" });
  core.add(core.thread("local", "s"), { type: "status", status: "stuck" });
  core.fail = (a) => (a.method === "session.send" ? { kind: "dir_busy", message: "folder busy with t" } : null);
  const app = await core.open();
  await app.press("id:session:local:s");
  await core.answer();
  await app.press("id:continue");
  await core.answer();
  expect(app.count("id:composer-error") + app.count("id:composer-busy")).toBe(1);
  await app.press("id:session:local:t");
  await core.answer();
  expect(app.count("id:composer-error") + app.count("id:composer-busy")).toBe(0);
});
