import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { OMARCHY_THEME, PrefsStore } from "./prefs";
import { tally } from "../tally";

const PALETTES = ["orthographic", "amber", "cobalt"];

test("I65 property: choosing the shown theme again touches no watch; leaving Omarchy applies the asked theme unless unfollowing throws, whatever it returns; the error shows exactly while the last choice was not applied", async () => {
  const seen = tally("the shown Omarchy again", "the shown palette again", "left though unfollow returned false", "leaving failed as unfollow threw", "a choice not applied");
  await forAll(400, async (rng, log) => {
    const calls: string[] = [];
    const kept: string[] = [];
    /** What the watch answered. */
    const gave: (boolean | "throw")[] = [];
    const answer = { follow: true as boolean | "throw", unfollow: true as boolean | "throw", set: true };
    const store = new PrefsStore({
      storage: { getItem: async () => null, setItem: async (_, v) => void kept.push(v) },
      themes: {
        list: () => PALETTES.map((id) => ({ id, name: id, zh: id })),
        set: async (id) => {
          calls.push(`set ${id}`);
          if (!answer.set) throw new Error("no such theme");
        },
        follow: (on) => {
          calls.push(on ? "follow" : "unfollow");
          const a = on ? answer.follow : answer.unfollow;
          gave.push(a);
          if (a === "throw") throw new Error("watch failed");
          return a;
        },
        hook: () => false,
      },
      os: "linux",
      currentLocale: () => "en",
      setLocale: () => {},
    });
    await store.restore();
    expect(store.theme()).toBe(OMARCHY_THEME);
    for (let step = 0; step < 14; step++) {
      const id = rng.pick([OMARCHY_THEME, OMARCHY_THEME, ...PALETTES]);
      const before = store.theme();
      const again = id === before && store.themeError() === null;
      Object.assign(answer, { follow: rng.pick([true, true, false, "throw"]), unfollow: rng.pick([true, false, "throw"]), set: rng.int(0, 3) > 0 });
      log.push(`${before} -> ${id} ${JSON.stringify(answer)}`);
      for (const list of [calls, kept, gave]) list.length = 0;
      await store.setTheme(id);
      if (again) {
        expect([calls, store.theme(), store.themeError()]).toEqual([[], before, null]);
        seen.saw("the shown Omarchy again", kept.join() === OMARCHY_THEME && calls.length === 0);
        seen.saw("the shown palette again", PALETTES.includes(kept.join()) && calls.length === 0);
        continue;
      }
      const applied = id === OMARCHY_THEME ? answer.follow === true : answer.unfollow !== "throw" && answer.set;
      expect(calls[0]).toBe(id === OMARCHY_THEME ? "follow" : "unfollow");
      expect(store.themeError()).toBe(applied ? null : "settings.appearance.failed");
      if (applied) expect(store.theme()).toBe(id);
      else if (id !== OMARCHY_THEME && answer.unfollow === "throw") expect(store.theme()).toBe(before);
      else expect(store.theme()).toBe(before === OMARCHY_THEME && answer.follow !== true ? "" : before);
      const leaves = before === OMARCHY_THEME && calls[0] === "unfollow";
      seen.saw("left though unfollow returned false", leaves && gave[0] === false && PALETTES.includes(store.theme()));
      seen.saw("leaving failed as unfollow threw", leaves && gave[0] === "throw" && store.theme() === OMARCHY_THEME && store.themeError());
      seen.saw("a choice not applied", store.themeError());
    }
  });
  seen.all();
});
