import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { SkillEntry } from "../protocol/SkillEntry";
import { skillGroups } from "./SkillsPage";

const skills = (rng: Rng): SkillEntry[] =>
  Array.from({ length: rng.int(0, 8) }, (_, i) => {
    const folder = rng.pick([null, "/b", "/a", "/a/c"]);
    return { name: rng.pick(["x", "y", "z"]), description: "", path: `${folder ?? "/home"}/.agents/skills/${i}`, folder, enabled: rng.bool() };
  });

test("groups hold every skill once, the user's first, folders in path order, each in Core's order (T132)", async () => {
  await forAll(300, (rng, log) => {
    const all = skills(rng);
    log.push(JSON.stringify(all));
    const groups = skillGroups(all);
    expect(groups.flatMap((g) => g.skills).length).toBe(all.length);
    for (const g of groups) expect(g.skills).toEqual(all.filter((s) => (s.folder ?? null) === g.folder));
    const folders = groups.map((g) => g.folder);
    expect(new Set(folders).size).toBe(folders.length);
    expect(folders.filter((f) => f === null).length <= 1 && (folders.indexOf(null) <= 0)).toBe(true);
    const named = folders.filter((f): f is string => f !== null);
    expect(named).toEqual([...named].sort());
  });
});
