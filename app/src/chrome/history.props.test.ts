import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import { createHistory, type Place } from "./history";

test("T224 property: Back and Forward step through the places seen as a browser does, passing over sessions and machines that are gone and repeats of the open one; a page of Settings comes back on the machine it was last on; from a draft Back goes to the place left for it, and going somewhere new drops what lay ahead", async () => {
  const seen = tally("back", "forward", "over a gone session", "back from a draft", "forward dropped", "nothing behind", "back on another machine's page", "over a page of a machine gone");
  await forAll(300, async (rng, log) => {
    const ids = ["a", "b", "c"];
    const all: Place[] = [...ids.map((session): Place => ({ at: "session", machine: "m", session })), { at: "automations" }, { at: "settings", tab: "general" }, { at: "settings", tab: "agents", machine: "m1" }, { at: "settings", tab: "agents", machine: "m2" }];
    const name = (p: Place | null) => (p === null ? "draft" : p.at === "session" ? p.session : p.at === "settings" ? (p.machine ? `${p.tab}@${p.machine}` : p.tab) : p.at);
    const page = (n: string | undefined) => n?.split("@")[0];
    const here = signal<Place | null>(null);
    const gone = new Set<string>();
    const can = (p: Place) => !gone.has(name(p));
    const history = createHistory({ here, can, go: (p) => here.set({ ...p }) });
    /** Where the model is: what was seen, and which of it was last shown. */
    let [places, now]: [string[], number] = [[], -1];
    await Promise.resolve();
    for (let i = 0; i < 16; i++) {
      const op = rng.pick(["go", "go", "back", "back", "forward", "draft", "lose", "lose machine"]);
      const cur = name(here());
      const next = (by: 1 | -1) => {
        let k = cur === "draft" && by < 0 ? now : now + by;
        while (k >= 0 && k < places.length && (gone.has(places[k]) || places[k] === cur)) k += by;
        return k >= 0 && k < places.length ? k : -1;
      };
      log.push(op);
      if (op === "go") {
        const to = rng.pick(all.filter(can));
        log.push(name(to));
        const ahead = places.length - 1 > now;
        here.set({ ...to });
        if (page(places[now]) === page(name(to))) places[now] = name(to);
        else {
          [places, now] = [[...places.slice(0, now + 1), name(to)], now + 1];
          seen.saw("forward dropped", ahead && !history.can(1));
        }
      } else if (op === "draft") here.set(null);
      else if (op === "lose machine") {
        const id = rng.pick(["agents@m1", "agents@m2"]);
        if (gone.has(id)) gone.delete(id);
        else if (id !== cur) gone.add(id);
        log.push(id);
      }
      else if (op === "lose") {
        const id = rng.pick(ids);
        if (gone.has(id)) gone.delete(id);
        else if (id !== cur) gone.add(id);
        log.push(id);
      } else {
        const by = op === "back" ? -1 : 1;
        const k = next(by);
        // What is gone is read as asked, so the model asks at the same moment.
        const passed = k >= 0 && places.slice(Math.min(now, k) + 1, Math.max(now, k)).some((p) => gone.has(p));
        const from = now;
        history.step(by);
        if (k >= 0) now = k;
        const at = name(here());
        expect([log.join(), at]).toEqual([log.join(), k < 0 ? cur : places[k]]);
        seen.saw(by < 0 ? "back" : "forward", at !== cur);
        const over = k < 0 ? [] : places.slice(Math.min(from, k) + 1, Math.max(from, k)).filter((p) => gone.has(p));
        seen.saw("over a gone session", at !== cur && passed);
        seen.saw("over a page of a machine gone", at !== cur && over.some((p) => p.includes("@")));
        seen.saw("back on another machine's page", at !== cur && at.includes("@") && places.some((p) => page(p) === page(at) && p !== at));
        seen.saw("back from a draft", op === "back" && cur === "draft" && at !== "draft");
        seen.saw("nothing behind", op === "back" && at === cur);
      }
      await Promise.resolve();
      const left = name(here());
      const reach = (by: 1 | -1) => {
        let k = left === "draft" && by < 0 ? now : now + by;
        while (k >= 0 && k < places.length && (gone.has(places[k]) || places[k] === left)) k += by;
        return k >= 0 && k < places.length;
      };
      expect([log.join(), history.can(-1), history.can(1)]).toEqual([log.join(), reach(-1), reach(1)]);
    }
  });
  seen.all();
});
