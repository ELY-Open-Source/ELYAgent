import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const MENUS = [{ id: "pick", items: 2, chosen: 1 }, { id: "composer-goal", items: 7, chosen: 5, fixed: true }, { id: "composer-swarm", items: 2, chosen: 0 }] as const satisfies { id: string; items: number; chosen: number; fixed?: boolean }[];
const START = { key: "a", online: true, off: false, full: true };
const label = (app: App) => app.accessibility("id:calls")!.label!;

test("I68 property: under reduced motion a menu that was chosen from or closed keeps its rows, its size and its button's width until its 75 ms fade ends, for the model picker and Swarm also when the list empties meanwhile, for Goal also when the pick drops the row of the limit before it, and takes no press on the way", async () => {
  const seen = tally("pick choose", "pick escape", "composer-goal choose", "composer-goal escape", "composer-swarm choose", "composer-swarm escape", "pick keeps its rows as its list empties", "composer-swarm keeps its rows as its list empties", "composer-goal keeps the row its pick drops");
  await forAll(24, async (rng, log) => {
    const app = await open("./Menus.props.fixture.tsx", { width: 1000, height: 700, platform: "windows", host: {}, clock: {}, reducedMotion: true });
    app.clock!.pause();
    const m = rng.pick(MENUS);
    const rows = () => Array.from({ length: m.items }, (_, i) => (app.count(`id:${m.id}:item:${i}`) ? app.accessibility(`id:${m.id}:item:${i}`)!.label : null));
    const size = () => {
      const [menu, button] = [app.layout(`id:${m.id}:menu`), app.layout(`id:${m.id}`)!];
      return [menu?.width, menu?.height, button.width];
    };
    await app.press(`id:${m.id}`);
    await app.clock!.runFor(300);
    const how = rng.pick(["choose", "choose", "escape"] as const);
    log.push(m.id, how);
    const before = [rows(), size()];
    const opened = label(app);
    if (how === "choose") await app.press(`id:${m.id}:item:${m.chosen}`);
    else await app.keyboard.press("escape");
    const calls = label(app);
    // Goal's rows are its own presets and the limit in force, which nothing empties.
    const empties = !("fixed" in m) && rng.bool();
    if (empties) {
      log.push("list empties");
      await app.host.send("at", { ...START, full: false });
    }
    for (let ms = 0; ms < 60; ) {
      const step = rng.pick([5, 10, 16]);
      expect([log.join(), ms, app.shows(`id:${m.id}:menu`), rows(), size()]).toEqual([log.join(), ms, true, ...before]);
      if (m.id !== "composer-goal") seen.saw(`${m.id} keeps its rows as its list empties`, app.accessibility("id:listed")!.label === "0" && rows().every(Boolean));
      else seen.saw("composer-goal keeps the row its pick drops", app.accessibility("id:limit")!.label === "50" && rows().includes("3 turns"));
      await app.press(`id:${m.id}:item:${rng.int(0, m.items - 1)}`).catch(() => {});
      expect([log.join(), ms, label(app)]).toEqual([log.join(), ms, calls]);
      await app.clock!.runFor(step);
      ms += step;
    }
    await app.clock!.runFor(300);
    expect([app.shows(`id:${m.id}:menu`), label(app)]).toEqual([false, calls]);
    const chose = calls !== opened;
    seen.saw(`${m.id} choose`, chose);
    seen.saw(`${m.id} escape`, !chose);
  });
  seen.all();
});
