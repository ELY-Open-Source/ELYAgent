import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const TABS = ["connection", "agents", "workflows", "mcp", "skills"] as const;
type Tab = (typeof TABS)[number];
type Page = { tab: Tab; machine: string };

test("I65 property: whenever settings pages are asked for, picked and closed, also halfway through a fade, the last request is what rests on screen, alone and whole; a machine asked for counts for that opening only; the main column behind is never mounted again", async () => {
  let turn = 0;
  const seen = tally("asked for in the middle of a fade", "a machine asked for", "a machine picked by hand", "one asked for again after another was picked", "asked for as Settings leaves", "opened again after one was asked for", "closed by Escape", "closed by the app", "a page at rest", "the main column at rest", "under reduced motion", "in motion");
  await forAll(12, async (rng, log) => {
    const reducedMotion = turn++ % 2 === 1;
    const app = await open("./Nav.props.fixture.tsx", { width: 1000, height: 700, platform: "windows", host: {}, clock: {}, reducedMotion });
    await app.waitFor("id:main-state");
    app.clock!.pause();
    log.push(reducedMotion ? "reduced" : "moving");
    let byHand: string | null = null;
    /** The machine last asked for since Settings opened, and the one before they closed. */
    let [given, earlier] = [null as string | null, null as string | null];
    let presses = 0;
    const state = () => JSON.parse(app.accessibility("id:nav-state")!.label!) as { wanted: boolean; tab: Tab; still: boolean };
    /** The machine the page on screen is of; the connection page tells none. */
    const machine = () => up().map((t) => (t === "connection" ? null : (app.accessibility(`id:slot-${t}`)?.label ?? null)))[0] ?? null;
    const up = () => TABS.filter((t) => app.count(`id:slot-${t}`) > 0);
    /** The page that was up when the last request came. */
    let was: Tab[] = [];
    let named = "m2";
    /** What was last asked for; `machine` only since settings last closed for good. */
    let shown = null as Page | null;
    /** Settings are closing and have not gone yet. */
    let leaving = null as Page | null;
    for (let round = 0; round < 6; round++) {
      for (let i = rng.int(1, 6); i > 0; i--) {
        const wait = async (ms: number) => {
          log.push(`+${ms}`);
          for (let t = 0; t < ms; t += 16) {
            await app.clock!.runFor(16);
            const on = up();
            // A switch on its way may only end on the page last asked for, never pass one asked for in between.
            expect([log.join(), "in between", on.every((t) => t === shown?.tab || was.includes(t))]).toEqual([log.join(), "in between", true]);
          }
        };
        if (shown === null || rng.int(0, 3) !== 0) {
          const tab = rng.pick(TABS);
          const asked = rng.int(0, 2) === 0 ? rng.pick([named, named, "m2", "m3"]) : null;
          named = asked ?? named;
          log.push(`${tab}${asked ? ` of ${asked}` : ""}`);
          was = up();
          const [before, held] = [state(), machine()];
          await app.host.send("page", { tab, machine: asked });
          shown = { tab, machine: asked ?? (shown ?? leaving)?.machine ?? "m1" };
          leaving = null;
          const rest = rng.pick([0, 16, 40, 600]);
          await wait(rest);
          const now = machine();
          seen.saw("asked for in the middle of a fade", before.wanted && was[0] !== before.tab);
          seen.saw("asked for as Settings leaves", !before.wanted && was.length > 0 && state().wanted);
          seen.saw("a machine asked for", asked && now === asked && held !== asked);
          seen.saw("one asked for again after another was picked", asked && asked === given && held && held === byHand && now === asked && held !== asked);
          seen.saw("opened again after one was asked for", !before.wanted && was.length === 0 && earlier && now === "m1");
          given = asked ?? given;
          if (asked) byHand = null;
          if (tab !== "connection" && rng.int(0, 3) === 0) {
            // The user picks another machine by hand; a later request for the first must still count.
            await wait(900);
            const to = rng.int(0, 2);
            log.push(`by hand m${to + 1}`);
            const from = machine();
            await app.press("id:settings-machine-select");
            await wait(300);
            await app.press(`id:settings-machine-select:item:${to}`);
            await wait(600);
            shown = { tab, machine: `m${to + 1}` };
            expect([log.join(), machine()]).toEqual([log.join(), shown.machine]);
            seen.saw("a machine picked by hand", from && machine() !== from);
            byHand = machine();
            was = up();
          }
        } else {
          // Closed once it is up, so whether its page still stands when it is asked for again is known.
          await wait(600);
          log.push("close");
          was = up();
          const key = rng.bool();
          const open = state().wanted && was.length > 0;
          if (key) await app.keyboard.press("escape");
          else await app.host.send("close");
          const gone = rng.bool();
          leaving = gone ? null : shown;
          shown = null;
          await wait(gone ? 900 : 40);
          seen.saw("closed by Escape", key && open && !state().wanted);
          seen.saw("closed by the app", !key && open && !state().wanted);
          [earlier, given, byHand] = [given ?? earlier, null, null];
        }
      }
      await app.clock!.runFor(1200);
      if (shown === null) leaving = null;
      const pages = TABS.filter((t) => app.shows(`id:slot-${t}`));
      expect([log.join(), pages]).toEqual([log.join(), shown ? [shown.tab] : []]);
      if (shown) {
        expect([log.join(), "whole", app.viewStyle(`id:settings-page-${shown.tab}`)!.effectiveOpacity]).toEqual([log.join(), "whole", 1]);
        expect([log.join(), app.accessibility(`id:settings-tab-${shown.tab}`)!.selected]).toEqual([log.join(), true]);
        if (shown.tab !== "connection") expect([log.join(), app.accessibility(`id:slot-${shown.tab}`)!.label]).toEqual([log.join(), shown.machine]);
      } else {
        await app.press("id:main-state");
        presses++;
        expect([log.join(), app.accessibility("id:main-state")!.label]).toEqual([log.join(), `mount 1, presses ${presses}`]);
      }
      seen.saw("a page at rest", pages.length === 1 && state().wanted);
      seen.saw("the main column at rest", pages.length === 0 && app.shows("id:main-state"));
      seen.saw("under reduced motion", state().still);
      seen.saw("in motion", !state().still);
    }
    app.dispose();
  });
  seen.all();
}, 300_000);
