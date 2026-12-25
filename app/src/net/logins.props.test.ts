import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Session } from "../protocol/Session";
import { tally } from "../tally";
import type { Core } from "./core";
import { FakeCore, until } from "./core.fake";
import { createLinkStatus } from "./linkStatus";
import { connectMachines } from "./machines";

const IDS = ["ely-work", "ely-home"];
const LOGINS = ["a@x", "b@x"];

test("I53 property: whatever order the Tailscale login changes or expires, machines of the same names go on and off, and directory and link replies come, no session or thread of one login shows on a machine of another, nor a machine not yet online under its login; at each such change the machine leaves the list and comes back with a new Core at a later read, and two directory reads leave the machines of the login in use, those online with their sessions", async () => {
  const seen = tally("another login's machine of the same name, online", "one that is offline is not shown", "expired, all gone", "a reply asked before the change", "an open thread's text under each login", "the link tells first", "kept over an outage of the same login");
  let refused = 0;
  await forAll(120, async (rng, log) => {
    const here = new FakeCore();
    const far = new Map<string, FakeCore>(LOGINS.flatMap((login) => IDS.map((id) => [`${login} ${id}`, new FakeCore()] as const)));
    for (const [key, core] of far) {
      core.sessions = [{ id: `s ${key}`, rev: 1 } as Session];
      core.thread("main").push({ seq: 1, at: 0, type: "text", text: key });
    }
    let [login, expired] = [LOGINS[0], false];
    const up = new Map<string, boolean>([...far.keys()].map((key) => [key, rng.bool()]));
    const asked: { answer: () => void; login: string; online: string[] }[] = [];
    const dropped: string[] = [];
    const list = () => (expired ? [] : IDS.map((id) => ({ id, name: id, online: up.get(`${login} ${id}`)!, login })));
    const conn = connectMachines((id) => void dropped.push(id), {
      local: here.dial,
      // Core's helper reaches the machine of that name under the login it has now, when it is the one asked for.
      dial: (id, of) => () => (of() && of() !== login && refused++, expired || (of() && of() !== login) || !up.get(`${login} ${id}`) ? Promise.reject(new Error("offline")) : far.get(`${login} ${id}`)!.dial()),
      list: () => new Promise((done) => {
        const all = [{ id: "local", name: "here", online: true }, ...list()];
        asked.push({ login, online: all.filter((m) => m.online).map((m) => m.id), answer: () => done(all) });
      }),
    });
    const link = createLinkStatus(conn, conn.refresh);
    const tell = () => link.syncLinkStatus({ via: { via: "tailscale", login }, online: !expired, revoked: false, expired });
    const settle = async () => {
      for (let i = 0; i < 4; i++) await new Promise((done) => setTimeout(done, 0));
    };
    const rows = () => conn.machines().filter((m) => m.machine.id !== "local").map((m) => ({ id: m.machine.id, login: (m.machine as { login?: string }).login!, sessions: m.sessions.map((s) => s.id) }));
    await until(() => asked.length > 0);
    /** Each machine's Core and the login it was shown under. */
    const cores = new Map<string, { core: Core; login: string }>();
    for (let step = 0; step < 24; step++) {
      const op = rng.pick(["login", "expire", "machine", "machine", "read", "answer", "answer", "answer", "link"]);
      const before = rows();
      dropped.length = 0;
      let late = false;
      let online: string[] = [];
      if (op === "login") {
        for (const core of far.values()) core.cut(0);
        [login, expired] = [rng.pick(LOGINS), false];
        log.push(`login ${login}`);
      } else if (op === "expire") {
        for (const core of far.values()) core.cut(0);
        expired = true;
        log.push("expired");
      } else if (op === "machine") {
        const key = `${login} ${rng.pick(IDS)}`;
        up.set(key, !up.get(key));
        if (!up.get(key)) far.get(key)!.cut(0);
        log.push(`${key} ${up.get(key) ? "on" : "off"}`);
      } else if (op === "read") {
        conn.refresh();
        log.push("read");
      } else if (op === "link") {
        const n = asked.length;
        tell();
        log.push("link");
        seen.saw("the link tells first", asked.length > n && before.some((r) => r.login !== login));
      } else if (asked.length) {
        const [reply] = asked.splice(rng.int(0, asked.length - 1), 1);
        late = reply.login !== login;
        online = reply.online;
        reply.answer();
        log.push(`answer of ${reply.login}`);
      }
      await settle();
      // Each machine's session is open, so its text is there to be mistaken for another's.
      for (const row of rows()) if (row.sessions.length && conn.coreFor(row.id)!.listed()) conn.coreFor(row.id)!.watch(row.sessions[0], "main");
      await settle();
      const now = rows();
      for (const row of now) {
        expect([log.join(), row.sessions.filter((s) => s !== `s ${row.login} ${row.id}`)]).toEqual([log.join(), []]);
        const [had, core] = [cores.get(row.id), conn.coreFor(row.id)!];
        for (const l of LOGINS) if (l !== row.login) expect(core.view(`s ${l} ${row.id}`, "main").events()).toEqual([]);
        // A machine shown for the first time under its login is one the directory says is online.
        if (had?.core !== core) expect([log.join(), row.id, online.includes(row.id)]).toEqual([log.join(), row.id, true]);
        // It leaves the list for a while before it is another login's; only under the login it had does it stay the same.
        if (had?.core === core) expect([log.join(), had.login]).toEqual([log.join(), row.login]);
        const shown = before.find((r) => r.id === row.id);
        if (shown) expect([log.join(), shown.login, had?.core === core]).toEqual([log.join(), row.login, true]);
        const texts = row.sessions.flatMap((s) => core.view(s, "main").events()).map((e) => (e as { text: string }).text);
        expect([log.join(), texts.filter((t) => t !== `${row.login} ${row.id}`)]).toEqual([log.join(), []]);
        seen.saw("an open thread's text under each login", texts.length && row.login === LOGINS[1]);
        seen.saw("another login's machine of the same name, online", had && had.login !== row.login && row.sessions.length);
        seen.saw("kept over an outage of the same login", had?.core === core && !up.get(`${login} ${row.id}`) && row.login === login && row.sessions.length);
      }
      seen.saw("one that is offline is not shown", before.some((r) => dropped.includes(r.id) && r.login !== login && !now.some((n) => n.id === r.id)) && !expired && !late);
      seen.saw("expired, all gone", expired && before.length && !now.length);
      seen.saw("a reply asked before the change", late && now.length);
      for (const r of before) if (!now.some((n) => n.id === r.id)) expect([log.join(), dropped.includes(r.id), conn.coreFor(r.id)]).toEqual([log.join(), true, null]);
      for (const r of now) cores.set(r.id, { core: conn.coreFor(r.id)!, login: r.login });
    }
    // The first read may have machines leave, the second bring them back.
    for (let i = 0; i < 2; i++) {
      conn.refresh();
      asked.pop()!.answer();
      await settle();
    }
    const last = rows();
    expect([log.join(), last.filter((r) => r.login !== login || expired)]).toEqual([log.join(), []]);
    if (!expired) for (const id of IDS.filter((id) => up.get(`${login} ${id}`))) {
      await until(() => conn.coreFor(id)?.listed() === true);
      expect([log.join(), rows().find((r) => r.id === id)?.sessions]).toEqual([log.join(), [`s ${login} ${id}`]]);
    }
    conn.local.close();
    for (const id of IDS) conn.coreFor(id)?.close();
  });
  seen.all();
  expect(refused > 20).toBe(true);
}, 120_000);

test("I53: a machine first listed without a login, by an older helper, is another once the directory names one, which its Core and sessions do not outlast; one that stops being named stays", async () => {
  for (const online of [true, false]) {
    const [here, far, other] = [new FakeCore(), new FakeCore(), new FakeCore()];
    far.sessions = [{ id: "old", rev: 1 } as Session];
    other.sessions = [{ id: "new", rev: 1 } as Session];
    let entry: { online: boolean; login?: string } = { online: true };
    const conn = connectMachines(() => {}, { local: here.dial, dial: (_, of) => () => (of() ? other : far).dial(), list: async () => [{ id: "local", name: "here", online: true }, { id: "ely-work", name: "work", ...entry }] });
    const sessions = () => conn.machines().find((m) => m.machine.id === "ely-work")?.sessions.map((s) => s.id);
    await until(() => sessions()?.join() === "old");
    const core = conn.coreFor("ely-work");
    entry = { online, login: "b@x" };
    conn.refresh();
    await until(() => conn.coreFor("ely-work") !== core);
    if (!online) {
      await new Promise((done) => setTimeout(done, 20));
      expect([sessions(), conn.coreFor("ely-work")]).toEqual([undefined, null]);
    }
    else {
      await until(() => sessions()?.join() === "new");
      const kept = conn.coreFor("ely-work");
      entry = { online: true };
      conn.refresh();
      await new Promise((done) => setTimeout(done, 20));
      expect(conn.coreFor("ely-work")).toBe(kept);
    }
    conn.local.close();
    conn.coreFor("ely-work")?.close();
  }
});
