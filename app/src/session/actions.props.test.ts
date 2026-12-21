import { expect, test } from "nsh/test";
import type { machineCatalogs } from "../net/catalog";
import type { Core } from "../net/core";
import { forAll } from "../prop";
import type { SkillEntry } from "../protocol/SkillEntry";
import { createMachineRpc } from "./actions";

test("I80 skills property: the / menu's skills are every page's enabled, usable skills, the first of each name, a draft without a folder keeping only the user's", async () => {
  await forAll(400, async (rng, log) => {
    const all: SkillEntry[] = Array.from({ length: rng.int(0, 9) }, (_, i) => ({
      name: rng.pick(["a", "b", "c"]),
      description: "",
      path: `/p${i}`,
      folder: rng.bool() ? "/f" : null,
      enabled: rng.bool(),
      problem: rng.int(0, 3) === 0 ? "bad" : null,
    }));
    const size = rng.int(1, 3);
    const folder = rng.bool() ? "/f" : null;
    log.push(JSON.stringify(all), String(size), String(folder));
    const asked: unknown[] = [];
    const core = {
      call: (method: string, params: { folder?: string; after?: string }) => {
        asked.push(params);
        expect(method).toBe("skills.list");
        const from = params.after === undefined ? 0 : all.findIndex((s) => s.path === params.after) + 1;
        return Promise.resolve({ skills: all.slice(from, from + size), more: from + size < all.length });
      },
    } as unknown as Core;
    const rpc = createMachineRpc(() => core, {} as ReturnType<typeof machineCatalogs>);
    const got = await rpc.listSkills("m", "codex", folder);
    const seen = new Set<string>();
    const want = all.filter((s) => s.enabled && !s.problem && (folder !== null || !s.folder) && !seen.has(s.name) && Boolean(seen.add(s.name)));
    expect(got).toEqual(want);
    expect((asked as { agent: string; folder?: string }[]).every((p) => p.agent === "codex" && p.folder === (folder ?? undefined))).toBe(true);
  });
});

test("per machine, a skills switch is in flight from its call until it settles, answered or failed (T132)", async () => {
  await forAll(200, async (rng, log) => {
    const settle: (() => void)[] = [];
    const core = { call: () => new Promise((done, fail) => settle.push(rng.bool() ? () => done(null) : () => fail(new Error("closed")))) } as unknown as Core;
    const rpc = createMachineRpc((m) => (m === "off" ? null : core), {} as ReturnType<typeof machineCatalogs>);
    const machines = ["a", "b", "off"];
    const flying = new Map(machines.map((m) => [m, 0]));
    const live: { machine: string; done: Promise<unknown> }[] = [];
    for (let step = 0; step < rng.int(1, 8); step++) {
      if (rng.bool() || settle.length === 0) {
        const machine = rng.pick(machines);
        log.push(`switch ${machine}`);
        const done = rpc.switchSkill(machine, { agent: "codex", name: "x", enabled: rng.bool() }).catch(() => undefined);
        if (machine === "off") await done;
        else (live.push({ machine, done }), flying.set(machine, flying.get(machine)! + 1));
      } else {
        const i = rng.int(0, settle.length - 1);
        log.push(`settle ${i}`);
        settle.splice(i, 1)[0]();
        const [{ machine, done }] = live.splice(i, 1);
        await done;
        flying.set(machine, flying.get(machine)! - 1);
      }
      for (const m of machines) expect(rpc.skillsSwitching(m)).toBe(flying.get(m)! > 0);
    }
  });
});

test("a skills list stops asking for pages once a switch on that machine is in flight (T132)", async () => {
  const asked: string[] = [];
  let first!: () => void;
  const core = {
    call: (method: string, params: { after?: string }) => {
      asked.push(`${method}${params.after ? `:${params.after}` : ""}`);
      if (method === "skills.update") return new Promise(() => undefined);
      return new Promise((done) => (first = () => done({ skills: [{ name: "a", description: "", path: "/a", enabled: true }], more: true })));
    },
  } as unknown as Core;
  const rpc = createMachineRpc(() => core, {} as ReturnType<typeof machineCatalogs>);
  const listed = rpc.listSkills("m", "codex", null);
  void rpc.switchSkill("m", { agent: "codex", name: "a", enabled: false });
  first();
  await expect(listed).rejects.toThrow("a skills switch is in flight");
  expect(asked).toEqual(["skills.list", "skills.update"]);
});
