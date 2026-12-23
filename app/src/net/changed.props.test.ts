import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { AgentChange } from "../protocol/AgentChange";
import type { WorkflowSave } from "../protocol/WorkflowSave";
import { createMachineRpc } from "../session/actions";
import { machineCatalogs } from "./catalog";
import type { Core } from "./core";

const MACHINES = ["a", "b"];
const LISTS = ["workflows.list", "agents.list"] as const;
type List = (typeof LISTS)[number];
type Call = { m: string; list: List; change: boolean; at: number; settle: (names: string[] | null) => void };
/** What a machine is known to have: the newest read that may still land, the last list that landed, and when the list last changed or may have. */
type Known = { newest: Call | null; list: string[] | null; changed: number };

test("I54 property: once a change to a machine's workflows or agents was sent, alone or in a row, done, refused or cut off, the list from before it goes as soon as a read sent after it fails or the connection ends, and only a read sent after it settles that; whichever machine is active and however late old replies come", async () => {
  await forAll(200, async (rng, log) => {
    let clock = 0;
    let calls: Call[] = [];
    const up = signal<ReadonlySet<string>>(new Set(MACHINES));
    const active = signal("a");
    const known = new Map<string, Known>();
    const of = (m: string, list: List) => {
      if (!known.has(m + list)) known.set(m + list, { newest: null, list: null, changed: 0 });
      return known.get(m + list)!;
    };
    const cores = new Map(
      MACHINES.map((m) => [
        m,
        {
          listed: () => up().has(m),
          call: (method: string) =>
            new Promise((resolve, reject) => {
              if (!up().has(m)) return reject(new Error("connection closed"));
              const change = !method.endsWith(".list");
              const list: List = method.startsWith("agents") ? "agents.list" : "workflows.list";
              const settle = (names: string[] | null) => {
                if (names === null) reject(new Error("failed"));
                else resolve(change ? {} : list === "agents.list" ? { agents: names.map((id) => ({ decl: { id }, enabled: { on: true } })), catalog: null } : names.map((name) => ({ name })));
              };
              const call: Call = { m, list, change, at: ++clock, settle };
              calls.push(call);
              if (change) of(m, list).changed = call.at;
              else of(m, list).newest = call;
            }),
        } as unknown as Core,
      ]),
    );
    // Machine b, like a peer, has no Core while its link is down.
    const coreFor = (id: string | null | undefined) => (id && (id === "a" || up().has(id)) ? cores.get(id)! : null);
    const cat = machineCatalogs(coreFor, active);
    const rpc = createMachineRpc(coreFor, cat);
    const lost = (k: Known) => Object.assign(k, k.changed ? { newest: null, list: null, changed: 0 } : { newest: null });
    let lists = 0;
    for (let step = 0; step < 40; step++) {
      const op = rng.pick(["change", "change", "read", "link", "pick", "answer", "answer", "answer", "answer"]);
      const m = rng.pick(MACHINES);
      const list = rng.pick(LISTS);
      const k = of(m, list);
      if (op === "change") {
        const last = rng.bool();
        log.push(`change ${list} ${m}${last ? "" : ", more follow"}`);
        (list === "agents.list" ? rpc.updateAgent(m, {} as AgentChange, last) : rpc.saveWorkflow(m, {} as WorkflowSave)).catch(() => {});
        if (!up().has(m) && m === "a") k.changed = ++clock;
      } else if (op === "read") {
        log.push(`read ${list} ${m}`);
        const joins = !up().has(m) || (k.newest !== null && k.newest.at > k.changed);
        const before = calls.length;
        (list === "agents.list" ? cat.fetchAgents(m) : cat.fetchWorkflows(m)).catch(() => {});
        expect([log.join(), calls.length - before]).toEqual([log.join(), joins ? 0 : 1]);
        if (!up().has(m) && m === "a") lost(k);
      } else if (op === "link") {
        const on = !up().has(m);
        log.push(`${m} ${on ? "back" : "gone"}`);
        if (!on) {
          for (const x of LISTS) lost(of(m, x));
          of(m, "agents.list").list = null;
          for (const c of calls.filter((c) => c.m === m && c.change)) {
            of(m, c.list).changed = ++clock;
            c.settle(null);
          }
          calls = calls.filter((c) => c.m !== m || !c.change);
        }
        up.set(new Set(on ? [...up(), m] : [...up()].filter((x) => x !== m)));
      } else if (op === "pick") {
        log.push(`pick ${m}`);
        active.set(m);
      } else if (calls.length) {
        const c = calls.splice(rng.int(0, calls.length - 1), 1)[0];
        const names = rng.int(0, 2) === 0 ? null : [`n${++lists}`];
        const s = of(c.m, c.list);
        log.push(`${names ?? "fail"} to ${c.change ? "a change of" : "read"} ${c.list} ${c.m}${c.change || s.newest === c ? "" : ", late"}`);
        if (c.change) s.changed = ++clock;
        else if (s.newest === c) {
          s.newest = null;
          const settles = c.at > s.changed;
          if (names) s.list = names;
          else if (s.changed && settles) s.list = null;
          if (settles) s.changed = 0;
        }
        c.settle(names);
      }
      for (let i = 0; i < 3; i++) await new Promise((done) => setTimeout(done, 0));
      const now = active();
      expect([log.join(), cat.workflows().map((w) => w.name), cat.agents().map((a) => a.decl.id)]).toEqual([log.join(), of(now, "workflows.list").list ?? [], of(now, "agents.list").list ?? []]);
      for (const x of MACHINES) expect([log.join(), cat.cachedWorkflows(x).map((w) => w.name)]).toEqual([log.join(), of(x, "workflows.list").list ?? []]);
    }
  });
}, 120_000);
