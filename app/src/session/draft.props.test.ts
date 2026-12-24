import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Create } from "../protocol/Create";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import { newDraft, type Created } from "./draft";

const agent = (id: string, models: string[]): AgentInfo => ({
  decl: { id, name: id, detect: id, command: [id] },
  builtin: true,
  found: { id, path: `/bin/${id}`, version: { Ok: "1" } },
  enabled: { on: true, models, manual: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
});
const AGENTS = [agent("a", ["m1", "m2"]), agent("b", [])];
const LEVELS = ["low", "high", "max"];
const tick = () => new Promise((done) => setTimeout(done, 0));

test("I62 property: a create reply lands only on the draft generation and machine that sent it, and the sent level always belongs to the chosen agent and model", async () => {
  const seen = tally("a reply on its own draft", "a reply after the machine changed", "a reply after a reset", "a failure on its own draft", "a late failure", "a reply once the draft is no longer shown", "a level sent", "a level of another choice left out", "a level not offered left out");
  await forAll(300, async (rng, log) => {
    const online = { A: true, B: true };
    const machines = signal<MachineSessions[]>([]);
    const publish = () => machines.set((["A", "B"] as const).map((id) => ({ machine: { id, name: id, online: online[id] }, sessions: [] })));
    publish();
    const drafting = signal(true);
    const draft = newDraft(machines, drafting);
    const levels = new Map<string, { current: string | null; list: string[] }>();
    const agentCatalog = (m: string, a: string): AgentCatalog | null => {
      const c = levels.get(`${m}/${a}`);
      return c ? { models: [], current: c.current, levels: c.list.map((id) => ({ id, name: id })) } : null;
    };
    for (const m of ["A", "B"]) for (const a of ["a", "b"]) if (rng.bool()) levels.set(`${m}/${a}`, { current: rng.pick([null, "m1", "m2"]), list: LEVELS.filter(() => rng.bool()) });
    type Sent = { rev: number; settle: (ok: boolean) => void; result: Promise<unknown>; stale: boolean; done: boolean };
    const sent: Sent[] = [];
    const moved = () => sent.forEach((s) => (s.stale = true));
    for (let step = 0; step < 30; step++) {
      const op = rng.int(0, 6);
      const owner = draft.current().owner;
      if (op === 0) {
        const id = rng.pick(["A", "B"] as const);
        online[id] = !online[id];
        publish();
        await tick();
        if (owner !== null && draft.current().owner !== owner) moved();
        log.push(`${id} ${online[id] ? "up" : "down"}`);
      } else if (op === 1) {
        const id = rng.pick(["A", "B"]);
        draft.choose(id);
        moved();
        log.push(`choose ${id}`);
      } else if (op === 2) {
        const [a, m] = rng.pick([["a", "m1"], ["a", "m2"], ["b", null], ["c", null]] as const);
        const level = rng.bool() ? rng.pick(LEVELS) : undefined;
        if (level && rng.bool()) draft.edit({ agent: a, model: m, level, levelAgent: rng.pick(["a", "b"]), levelModel: rng.pick(["m1", "m2", null]) });
        else draft.edit(level ? { agent: a, model: m, level, levelAgent: a, levelModel: m } : { agent: a, model: m });
        log.push(`agent ${a}/${m} level ${level ?? "-"}`);
      } else if (op === 3) {
        draft.edit({ dir: "/r" });
        const target = draft.machine();
        const catalog = target ? { machine: target.id, agents: AGENTS, workflows: [] } : null;
        if (!draft.ready(catalog)) continue;
        const d = draft.current();
        let settle: (ok: boolean) => void = () => {};
        let req: Create | null = null;
        let to: string | null = null;
        const result = draft
          .create("go", [], catalog, (machine, r) => {
            req = r;
            to = machine;
            return new Promise<Created>((resolve, reject) => (settle = (ok) => (ok ? resolve({ session: { id: `s${step}` } as Session, live: true }) : reject(new Error("refused")))));
          }, agentCatalog)
          .catch(() => null);
        const [agentId, model] = d.agent === "a" || d.agent === "b" ? [d.agent, d.model] : ["a", "m1"];
        expect(to).toBe(target!.id);
        expect([req!.agent, req!.model ?? null]).toEqual([agentId, model]);
        const c = levels.get(`${target!.id}/${agentId}`);
        const offered = c && (c.current === null || model === null || c.current === model) ? c.list : [];
        const own = d.levelAgent === agentId && d.levelModel === model;
        expect(req!.level ?? null).toBe(own && d.level && offered.includes(d.level) ? d.level : null);
        seen.saw("a level sent", req!.level);
        seen.saw("a level of another choice left out", !req!.level && d.level && !own && offered.includes(d.level));
        seen.saw("a level not offered left out", !req!.level && d.level && own);
        sent.push({ rev: d.rev, settle, result, stale: false, done: false });
        expect(draft.busy()).toBe(true);
        log.push(`create on ${target!.id} rev ${d.rev}`);
      } else if (op === 4) {
        const open = sent.filter((s) => !s.done);
        if (!open.length) continue;
        const s = rng.pick(open);
        s.done = true;
        const ok = rng.int(0, 3) > 0;
        const before = JSON.stringify(draft.current());
        const live = !s.stale && draft.current().rev === s.rev;
        s.settle(ok);
        const out = (await s.result) as { current: boolean; moved: boolean } | null;
        log.push(`${ok ? "reply" : "fail"} create rev ${s.rev}${live ? "" : " stale"}`);
        if (!live) {
          expect(JSON.stringify(draft.current())).toBe(before);
          if (ok) expect(out!.current).toBe(false);
        } else if (ok) {
          expect(out!.current).toBe(drafting());
          if (drafting()) expect(draft.current().rev).toBe(s.rev + 1);
        } else {
          expect(draft.current().error !== null).toBe(true);
        }
        if (ok) expect(out!.moved).toBe(s.stale);
        if (live) expect(draft.busy()).toBe(false);
        const same = JSON.stringify(draft.current()) === before;
        const left = out && !out.current && !out.moved;
        seen.saw("a reply on its own draft", out?.current && !same);
        seen.saw("a reply after the machine changed", out?.moved && same);
        seen.saw("a reply after a reset", left && same && draft.current().rev !== s.rev);
        seen.saw("a reply once the draft is no longer shown", left && draft.current().rev === s.rev);
        seen.saw("a failure on its own draft", !out && !same && draft.current().error !== null);
        seen.saw("a late failure", !out && same);
      } else if (op === 5) {
        drafting.set(!drafting());
        log.push(`drafting ${drafting()}`);
      } else {
        draft.reset();
        log.push("reset");
      }
      const pending = sent.some((s) => !s.done && !s.stale && s.rev === draft.current().rev);
      expect(draft.busy()).toBe(pending);
    }
  });
  seen.all();
}, 120_000);
