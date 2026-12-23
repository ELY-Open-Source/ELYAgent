import { signal } from "nsh";
import { setLocale, t } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import { CHECK_POLL_MS } from "../settings/AgentsPage";
import type { MachineSessions } from "../tree/model";
import { cardAgents, createFirstRun, pollChecks } from "./firstRun";

const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const agent = (rng: Rng, id: string): AgentInfo =>
  ({
    decl: { id, name: id, detect: id, command: [id] },
    builtin: rng.bool(),
    found: rng.bool() ? { id, path: `/${id}`, version: { Ok: "1" } } : null,
    checking: rng.int(0, 3) === 0,
    login: rng.int(0, 2) === 0,
    checks: rng.pick([null, { stream: { result: "pass" } }, { stream: { result: "fail" } }]),
    caps: rng.bool() ? { auth: rng.bool() ? [{ id: "x", name: "X" }] : [] } : undefined,
  }) as unknown as AgentInfo;

test("I67 property: closing settings on the first run reads the new session's machine's agents again, probes those that asked for a login unless one is signing in, and reruns a failed self-check; a retry only reads the list (B287, B297, B564, B565)", async () => {
  await forAll(400, async (rng, log) => {
    const machine = signal<string | null>("a");
    const open = signal(true);
    const list = signal<MachineSessions[]>([]);
    const lists = new Map(["a", "b"].map((id) => [id, Array.from({ length: rng.int(0, 4) }, (_, i) => agent(rng, `${id}${i}`))]));
    const signing = new Set([...lists.values()].flat().filter(() => rng.int(0, 2) === 0).map((a) => a.decl.id));
    const desktop = rng.int(0, 5) > 0;
    const calls: string[] = [];
    const failing = rng.int(0, 4) === 0;
    const reply = (id: string) => (failing ? Promise.reject<Agents>(new Error("no")) : Promise.resolve({ agents: lists.get(id)!, catalog: null } as unknown as Agents));
    const first = createFirstRun({
      desktop,
      machines: list,
      machine,
      settingsOpen: open,
      catalogs: {
        fetchAgents: (id, opts) => (calls.push(opts === true ? `check ${id}` : `list ${id}`), reply(id)),
        fetchAgentCatalog: (id, a, refresh) => (calls.push(`probe ${id} ${a} ${refresh}`), reply(id)),
        isSigningIn: (_, a) => signing.has(a),
        listedAgents: (id) => (id ? lists.get(id)! : null),
        agentsFailed: (id) => id === "b",
      },
    });
    for (let step = 0; step < 8; step++) {
      machine.set(rng.pick(["a", "b", null]));
      const online = rng.int(0, 4) > 0;
      const used = rng.int(0, 3) === 0;
      open.set(true);
      list.set(["a", "b"].map((id) => ({ machine: { id, name: id, online: online && id === "a" }, sessions: used && id === "b" ? ([{ id: "s" }] as never) : [] })));
      await settle();
      expect(calls.splice(0)).toEqual([]);
      const id = machine();
      const shown = desktop && online && !used;
      log.push(`close on ${id} shown ${shown} failing ${failing} signing ${[...signing]} ${JSON.stringify(id && lists.get(id))}`);
      expect([first.shown(), first.agents(), first.failed()]).toEqual([shown, id ? lists.get(id)! : null, id === "b"]);
      open.set(false);
      await settle();
      const want: string[] = [];
      if (shown && id) {
        want.push(`list ${id}`);
        const idle = failing ? [] : lists.get(id)!.filter((a) => !signing.has(a.decl.id));
        if (idle.some((a) => !a.builtin && a.checks?.stream?.result === "fail" && (a.caps?.auth.length ?? 0) > 0) || idle.some((a) => a.login && !a.builtin && a.checks?.stream?.result === "fail")) want.push(`check ${id}`);
        want.push(...idle.filter((a) => a.login).map((a) => `probe ${id} ${a.decl.id} true`));
      }
      expect(calls.splice(0)).toEqual(want);
      if (id) {
        first.reload();
        await settle();
        expect(calls.splice(0)).toEqual([`list ${id}`]);
      }
    }
  });
});

test("I67 property: the card shows a failure before anything else, loads only while the agents are unknown, and is empty exactly when it would list none (B288, B292)", async () => {
  await forAll(1000, (rng, log) => {
    const agents = rng.int(0, 3) === 0 ? null : Array.from({ length: rng.int(0, 3) }, (_, i) => agent(rng, `a${i}`));
    const failed = rng.int(0, 3) === 0;
    log.push(JSON.stringify({ agents, failed }));
    const card = cardAgents(agents, failed);
    expect(card.listed).toEqual((agents ?? []).filter((a) => a.found !== null || a.checking));
    expect(card.state).toBe(failed ? "failed" : agents === null ? "loading" : card.listed.length === 0 ? "none" : "listed");
  });
});

test("I67 property: while an agent is being checked the list is read again every CHECK_POLL_MS, and never once none is (B291)", async () => {
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  const timers = new Map<number, { every: number; next: number; run: () => void }>();
  let now = 0;
  let id = 0;
  globalThis.setInterval = ((run: () => void, every = 0) => (timers.set(++id, { every, next: now + every, run }), id)) as unknown as typeof setInterval;
  globalThis.clearInterval = ((n: number) => void timers.delete(n)) as unknown as typeof clearInterval;
  try {
    await forAll(200, (rng, log) => {
      timers.clear();
      const listed = signal<AgentInfo[]>([]);
      let reads = 0;
      pollChecks(listed, () => reads++);
      for (let step = 0; step < 12; step++) {
        listed.set(Array.from({ length: rng.int(0, 3) }, (_, i) => agent(rng, `a${i}`)));
        const checking = listed().some((a) => a.checking);
        const ticks = rng.int(0, 3);
        log.push(`checking ${checking} for ${ticks}`);
        reads = 0;
        for (const end = now + ticks * CHECK_POLL_MS; now < end; ) {
          now += CHECK_POLL_MS / 2;
          for (const timer of [...timers.values()]) if (timer.next <= now) (timer.next += timer.every, timer.run());
        }
        expect(reads).toBe(checking ? ticks : 0);
        expect(timers.size).toBe(checking ? 1 : 0);
      }
    });
  } finally {
    globalThis.setInterval = real.set;
    globalThis.clearInterval = real.clear;
  }
});

test("I67: the text for no agents never says the machine is this one, as the new session's may be remote (B293)", () => {
  for (const tag of ["en", "zh-CN"]) {
    setLocale(tag);
    expect([tag, /\blocal|this (machine|computer|device)|本机|本地|这台/i.test(t("onboard.agents.none"))]).toEqual([tag, false]);
  }
});
