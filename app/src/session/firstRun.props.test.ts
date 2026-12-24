import { signal } from "nsh";
import { setLocale, t } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import { tally } from "../tally";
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
  const seen = tally("an agent probed", "one signing in left alone", "a failed self-check run again", "a list that fails", "closed past the first run", "no machine", "a retry");
  await forAll(400, async (rng, log) => {
    const machine = signal<string | null>("a");
    const open = signal(true);
    const list = signal<MachineSessions[]>([]);
    const lists = new Map(["a", "b"].map((id) => [id, Array.from({ length: rng.int(0, 4) }, (_, i) => agent(rng, `${id}${i}`))]));
    const signing = new Set([...lists.values()].flat().filter(() => rng.int(0, 2) === 0).map((a) => a.decl.id));
    const desktop = rng.int(0, 5) > 0;
    const calls: string[] = [];
    const failing = rng.int(0, 4) === 0;
    /** Lists refused, and agents told to be signing in. */
    let refused = 0;
    const spared: string[] = [];
    const reply = (id: string) => (failing ? (refused++, Promise.reject<Agents>(new Error("no"))) : Promise.resolve({ agents: lists.get(id)!, catalog: null } as unknown as Agents));
    const first = createFirstRun({
      desktop,
      machines: list,
      machine,
      settingsOpen: open,
      catalogs: {
        fetchAgents: (id, opts) => (calls.push(opts === true ? `check ${id}` : `list ${id}`), reply(id)),
        fetchAgentCatalog: (id, a, refresh) => (calls.push(`probe ${id} ${a} ${refresh}`), reply(id)),
        isSigningIn: (_, a) => signing.has(a) && spared.push(a) > 0,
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
      refused = spared.length = 0;
      open.set(false);
      await settle();
      const want: string[] = [];
      if (shown && id) {
        want.push(`list ${id}`);
        const idle = failing ? [] : lists.get(id)!.filter((a) => !signing.has(a.decl.id));
        if (idle.some((a) => !a.builtin && a.checks?.stream?.result === "fail" && (a.caps?.auth.length ?? 0) > 0) || idle.some((a) => a.login && !a.builtin && a.checks?.stream?.result === "fail")) want.push(`check ${id}`);
        want.push(...idle.filter((a) => a.login).map((a) => `probe ${id} ${a.decl.id} true`));
      }
      const got = calls.splice(0);
      expect(got).toEqual(want);
      seen.saw("an agent probed", got.some((c) => c.startsWith("probe ")));
      seen.saw("one signing in left alone", first.agents()?.some((a) => a.login && spared.includes(a.decl.id) && !got.includes(`probe ${id} ${a.decl.id} true`)));
      seen.saw("a failed self-check run again", got.some((c) => c.startsWith("check ")));
      seen.saw("a list that fails", refused > 0 && got.length === 1);
      seen.saw("closed past the first run", !first.shown() && first.agents() && !got.length);
      seen.saw("no machine", first.shown() && !first.agents() && !got.length);
      if (id) {
        first.reload();
        await settle();
        const again = calls.splice(0);
        expect(again).toEqual([`list ${id}`]);
        seen.saw("a retry", again.length);
      }
    }
  });
  seen.all();
});

test("I67 property: the card shows a failure before anything else, loads only while the agents are unknown, and is empty exactly when it would list none (B288, B292)", async () => {
  const states = ["failed", "loading", "none", "listed"] as const;
  const seen = tally(...states, "failed with agents known", "one being checked but not found");
  await forAll(1000, (rng, log) => {
    const agents = rng.int(0, 3) === 0 ? null : Array.from({ length: rng.int(0, 3) }, (_, i) => agent(rng, `a${i}`));
    const failed = rng.int(0, 3) === 0;
    log.push(JSON.stringify({ agents, failed }));
    const card = cardAgents(agents, failed);
    expect(card.listed).toEqual((agents ?? []).filter((a) => a.found !== null || a.checking));
    expect(card.state).toBe(failed ? "failed" : agents === null ? "loading" : card.listed.length === 0 ? "none" : "listed");
    for (const state of states) seen.saw(state, card.state === state);
    seen.saw("failed with agents known", card.state === "failed" && card.listed.length);
    seen.saw("one being checked but not found", card.state === "listed" && card.listed.some((a) => a.found === null));
  });
  seen.all();
});

test("I67 property: while an agent is being checked the list is read again every CHECK_POLL_MS, and never once none is (B291)", async () => {
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  const seen = tally("read again while one is checked", "still while none is", "the checks end", "the checks begin");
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
        const [was, from] = [timers.size, now];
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
        seen.saw("the checks begin", !was && timers.size);
        seen.saw("the checks end", was && !timers.size);
        seen.saw("read again while one is checked", reads);
        seen.saw("still while none is", !timers.size && now > from && !reads);
      }
    });
    seen.all();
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
