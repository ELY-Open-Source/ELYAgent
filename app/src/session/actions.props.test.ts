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
    const got = await rpc.listSkills("m", folder);
    const seen = new Set<string>();
    const want = all.filter((s) => s.enabled && !s.problem && (folder !== null || !s.folder) && !seen.has(s.name) && Boolean(seen.add(s.name)));
    expect(got).toEqual(want);
    expect(asked.every((p) => (p as { folder?: string }).folder === (folder ?? undefined))).toBe(true);
  });
});
