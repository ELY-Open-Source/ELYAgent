import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Workflow } from "../protocol/Workflow";
import { agentSignature, machineCatalogs } from "./catalog";
import type { Core } from "./core";

type Call = { method: string; params: { catalog?: string; refresh?: boolean; agent?: string } | undefined; m: string; gen: number; settle: (ok: boolean, value: unknown) => void; done: boolean; seq: number; start: number };

const MACHINES = ["m1", "m2"];
const AGENTS = ["a", "b"];
const tick = () => new Promise((done) => setTimeout(done, 0));

test("I54 property: only the newest agents.list, catalog and workflows.list reply per machine lands, a dropped machine's replies never land and its active catalog goes, a failed forced workflows.list leaves the workflows unknown, and non-forced fetches share one request", async () => {
  await forAll(300, async (rng, log) => {
    const calls: Call[] = [];
    const gen = new Map<string, number>();
    const cores = new Map<string, Core>();
    for (const m of MACHINES) {
      cores.set(m, {
        listed: () => true,
        call: (method: string, params?: Call["params"]) =>
          new Promise((resolve, reject) => {
            calls.push({ method, params, m, gen: gen.get(m) ?? 0, settle: (ok, v) => (ok ? resolve(v) : reject(v)), done: false, seq: 0, start: 0 });
          }),
      } as unknown as Core);
    }
    const cat = machineCatalogs((id) => (id ? (cores.get(id) ?? null) : null), () => "m1");

    const listSeq = new Map<string, number>();
    const listCall = new Map<string, number>();
    const signed = new Map<string, { after: number; info: AgentInfo }>();
    const workflowSeq = new Map<string, number>();
    const catalogSeq = new Map<string, number>();
    const listVersion = new Map<string, number>();
    const latest = new Map<string, AgentInfo[]>();
    const unknown = new Set<string>();
    const sigs = new Map<string, Map<string, string>>();
    const cache = new Map<string, Map<string, { catalog: AgentCatalog; sig: string }>>();
    const workflows = new Map<string, Workflow[]>();
    const fresh = new Set<Call>();
    let seen = 0;
    let next = 0;
    const kind = (c: Call) => (c.method === "workflows.list" ? "workflows" : c.method === "agents.login" || c.params?.catalog ? "catalog" : "list");
    const agentOf = (c: Call) => c.params?.agent ?? c.params?.catalog ?? "";
    const number = () => {
      for (; seen < calls.length; seen++) {
        const c = calls[seen];
        const k = kind(c);
        const counters = k === "list" ? listSeq : k === "workflows" ? workflowSeq : catalogSeq;
        const key = k === "catalog" ? `${c.m}/${agentOf(c)}` : c.m;
        c.seq = ++next;
        counters.set(key, c.seq);
        if (k === "list") listCall.set(key, c.seq);
        c.start = listVersion.get(c.m) ?? 0;
      }
    };
    const pendingList = (m: string) => calls.some((c) => !c.done && c.m === m && kind(c) === "list" && c.gen === (gen.get(m) ?? 0) && c.seq === listCall.get(m));
    const pendingWorkflows = (m: string) => calls.some((c) => !c.done && c.m === m && kind(c) === "workflows" && c.gen === (gen.get(m) ?? 0) && c.seq === workflowSeq.get(m));
    const info = (id: string): AgentInfo => ({ decl: { id }, found: { path: "/x", version: rng.pick(["1", "2"]) }, caps: { fork: rng.bool() }, enabled: { on: rng.bool() } }) as unknown as AgentInfo;
    const agentsReply = (): AgentInfo[] => AGENTS.filter(() => rng.bool()).map(info);

    const settle = (c: Call) => {
      c.done = true;
      const live = c.gen === (gen.get(c.m) ?? 0);
      if (rng.int(0, 4) === 0) {
        if (live && fresh.has(c) && workflowSeq.get(c.m) === c.seq) workflows.delete(c.m);
        if (live && kind(c) === "list" && listSeq.get(c.m) === c.seq) unknown.add(c.m);
        c.settle(false, new Error("failed"));
        log.push(`fail ${c.method} ${c.m}#${c.seq}`);
        return;
      }
      const k = kind(c);
      if (k === "workflows") {
        const list = [{ name: `w${c.seq}` }] as unknown as Workflow[];
        c.settle(true, list);
        if (live && workflowSeq.get(c.m) === c.seq) workflows.set(c.m, list);
      } else if (k === "list") {
        const sent = agentsReply();
        c.settle(true, { agents: sent, catalog: null } satisfies Agents);
        const agents = sent.map((a) => {
          const s = signed.get(`${c.m}/${a.decl.id}`);
          return s && c.seq <= s.after && agentSignature(a) === agentSignature(s.info) ? { ...a, login: s.info.login, caps: s.info.caps, catalog: s.info.catalog } : a;
        });
        if (live && listSeq.get(c.m) === c.seq) {
          latest.set(c.m, agents);
          unknown.delete(c.m);
          const next = new Map(agents.map((a) => [a.decl.id, agentSignature(a)]));
          sigs.set(c.m, next);
          listVersion.set(c.m, (listVersion.get(c.m) ?? 0) + 1);
          const cached = cache.get(c.m);
          for (const [id, entry] of cached ?? []) if (next.get(id) !== entry.sig) cached!.delete(id);
        }
      } else {
        const id = agentOf(c);
        const agents = rng.bool() ? [info(id)] : agentsReply();
        const catalog = { models: [{ id: `m${c.seq}`, name: "M" }], current: `m${c.seq}`, levels: [] } as unknown as AgentCatalog;
        c.settle(true, { agents, catalog } satisfies Agents);
        const mine = agents.find((a) => a.decl.id === id);
        if (!live || catalogSeq.get(`${c.m}/${id}`) !== c.seq || !mine) return;
        const sig = agentSignature(mine);
        if ((listVersion.get(c.m) ?? 0) > c.start && sigs.get(c.m)?.get(id) !== sig) return;
        if (!cache.has(c.m)) cache.set(c.m, new Map());
        cache.get(c.m)!.set(id, { catalog, sig });
        const listed = latest.get(c.m);
        if (listed) latest.set(c.m, listed.map((a) => (a.decl.id === id && agentSignature(a) === sig ? { ...a, login: mine.login, caps: mine.caps, catalog: mine.catalog } : a)));
        signed.set(`${c.m}/${id}`, { after: listCall.get(c.m) ?? 0, info: mine });
      }
      log.push(`answer ${c.method} ${c.m}#${c.seq}`);
    };

    await tick();
    number();
    for (let step = 0; step < 30; step++) {
      const m = rng.pick(MACHINES);
      const op = rng.int(0, 5);
      const before = calls.length;
      if (op === 0) {
        const opts = rng.pick([undefined, { refresh: true }, { fresh: true }]);
        const shared = !opts && pendingList(m);
        cat.fetchAgents(m, opts).catch(() => {});
        expect(calls.length - before).toBe(shared ? 0 : 1);
        log.push(`fetchAgents ${m} ${JSON.stringify(opts ?? null)}`);
      } else if (op === 1) {
        const forced = rng.bool();
        const shared = !forced && pendingWorkflows(m);
        cat.fetchWorkflows(m, forced).catch(() => {});
        expect(calls.length - before).toBe(shared ? 0 : 1);
        if (forced) fresh.add(calls[calls.length - 1]);
        log.push(`fetchWorkflows ${m} ${forced}`);
      } else if (op === 2) {
        const a = rng.pick(AGENTS);
        if (rng.bool()) cat.fetchAgentCatalog(m, a, rng.bool()).catch(() => {});
        else cat.fetchAgentCatalog(m, a, false, "login").catch(() => {});
        log.push(`catalog ${m}/${a}`);
      } else if (op === 3) {
        gen.set(m, (gen.get(m) ?? 0) + 1);
        latest.delete(m);
        unknown.delete(m);
        sigs.delete(m);
        cache.delete(m);
        workflows.delete(m);
        listVersion.delete(m);
        listSeq.delete(m);
        listCall.delete(m);
        for (const k of [...signed.keys()]) if (k.startsWith(`${m}/`)) signed.delete(k);
        workflowSeq.delete(m);
        cat.drop(m);
        log.push(`drop ${m}`);
      } else {
        const open = calls.filter((c) => !c.done);
        if (!open.length) continue;
        settle(rng.pick(open));
      }
      number();
      for (let i = 0; i < 3; i++) await tick();
      const shown = latest.has("m1") || workflows.has("m1") ? { machine: "m1", agents: latest.get("m1") ?? [], workflows: workflows.get("m1") ?? [] } : null;
      expect(cat.catalog()).toEqual(shown);
      expect([cat.agents(), cat.workflows()]).toEqual([shown?.agents ?? [], shown?.workflows ?? []]);
      for (const mm of MACHINES) {
        expect(cat.listedAgents(mm)).toEqual(unknown.has(mm) ? null : (latest.get(mm) ?? null));
        expect(cat.cachedWorkflows(mm)).toEqual(workflows.get(mm) ?? []);
        for (const a of AGENTS) {
          const entry = cache.get(mm)?.get(a);
          const s = sigs.get(mm);
          expect(cat.agentCatalog(mm, a)).toEqual(entry && (!s || s.get(a) === entry.sig) ? entry.catalog : null);
        }
      }
    }
  });
}, 120_000);
