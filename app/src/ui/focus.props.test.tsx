import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { HALF_FADE } from "../settings/SettingsNav";
import { tally } from "../tally";

const DESK = { width: 920, height: 640, platform: "windows", clock: {} } as const;

test("I68 property: with the search open under Settings, two Escapes any time apart close Settings, then the search, and leave the focus on the search row, with and without reduced motion", async () => {
  const seen = tally("reduced motion, while Settings fades", "reduced motion, once Settings is gone", "normal motion, while Settings fades", "normal motion, once Settings is gone");
  await forAll(24, async (rng, log) => {
    const reducedMotion = rng.int(0, 3) > 0;
    const app = await open("../settings/Settings.fixture.tsx", { ...DESK, reducedMotion });
    await app.waitFor("id:settings-screen");
    app.clock!.pause();
    /** Gives how long Settings stood. */
    const pass = async (ms: number) => {
      log.push(`+${ms}`);
      let stood = 0;
      for (let at = 0; at < ms; at += 10) {
        await app.clock!.runFor(10);
        if (app.shows("id:settings-screen")) stood = at + 10;
      }
      return stood;
    };
    log.push(reducedMotion ? "reduced" : "moving");
    await app.keyboard.press("escape");
    const quick = (await pass(600)) < HALF_FADE + 10;
    await app.press("id:search");
    await pass(rng.pick([0, 100, 400]));
    // A search left empty closes as Settings takes the focus, so there would be no second layer.
    await app.type("id:search-input", "x");
    await app.press("id:open-settings");
    await pass(600);
    expect(app.shows("id:settings-screen")).toBe(true);
    await app.keyboard.press("escape");
    const gap = rng.pick([0, 10, 40, 70, 80, 110, 150, 200, 400]);
    await pass(gap);
    const fading = app.shows("id:settings-screen");
    await app.keyboard.press("escape");
    await pass(600);
    expect([app.shows("id:settings-screen"), app.shows("id:search-input")]).toEqual([false, false]);
    await app.keyboard.press("enter");
    await pass(200);
    expect([app.shows("id:settings-screen"), app.shows("id:search-input")]).toEqual([false, true]);
    seen.saw("reduced motion, while Settings fades", quick && fading);
    seen.saw("reduced motion, once Settings is gone", quick && !fading);
    seen.saw("normal motion, while Settings fades", !quick && fading);
    seen.saw("normal motion, once Settings is gone", !quick && !fading);
  });
  seen.all();
}, 60_000);

test("I68 property: the search command leaves the focus in the search field, whether the search was shut, open, typed in or left for another field", async () => {
  const seen = tally("shut", "open, nothing typed", "typed in", "left for another field");
  await forAll(8, async (rng, log) => {
    const app = await open("../tree/SessionTree.fixture.tsx", { width: 960, height: 640, platform: "windows", storage: { scenario: "inbox" } });
    await app.waitFor("id:session:local:pinme");
    let text = "";
    let note = app.value("id:note") ?? "";
    for (let step = 0; step < 8; step++) {
      const was = app.value("id:note");
      const op = rng.pick(["note", "note", "escape", "search", "search"]);
      log.push(op);
      if (op === "note") {
        await app.type("id:note", "n");
        note += "n";
      } else if (op === "search") await app.host.send("ctl-search");
      else {
        await app.keyboard.press("escape");
        if (!app.shows("id:search-input")) text = "";
      }
      const found = { up: app.shows("id:search-input"), typed: app.value("id:search-input"), noted: app.value("id:note") !== was };
      await app.host.send("ctl-search");
      if (!app.shows("id:search-input")) throw new Error("the search is not open");
      await app.keyboard.press("z");
      text += "z";
      expect([app.value("id:search-input"), app.value("id:note") ?? ""]).toEqual([text, note]);
      seen.saw("shut", !found.up);
      seen.saw("open, nothing typed", found.up && !found.typed && !found.noted);
      seen.saw("typed in", found.up && found.typed && !found.noted);
      seen.saw("left for another field", found.up && found.noted);
    }
  });
  seen.all();
}, 60_000);
