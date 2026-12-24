import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import { createSettingsDoor } from "./settingsDoor";

test("I65 I67 property: Manage agents asks for the new session's machine, any close forgets the request, and no other page opens on it (B289, B300)", async () => {
  const seen = tally("a close forgets a request", "swiped away with a request", "toggled away with a request", "another page after a request was forgotten", "a request with no machine", "on a phone");
  await forAll(300, async (rng, log) => {
    let forgot = false;
    const machine = signal<string | null>("a");
    const desktop = rng.bool();
    const door = createSettingsDoor({ desktop, machine });
    let asked: string | null = null;
    let page = false;
    for (let step = 0; step < 20; step++) {
      const op = rng.pick(["agents", "close", "swiped", "toggle", "connection", "machine", "taken", "wait"] as const);
      log.push(op);
      if (op === "agents") {
        door.openAgentsSettings();
        asked = machine();
        forgot = false;
        expect([door.settings.wanted(), door.settings.tab()]).toEqual([true, "agents"]);
        seen.saw("a request with no machine", door.settingsMachine() === null);
      } else if (op === "close" || op === "swiped") {
        const request = door.settingsMachine();
        door.closeSettings(op === "close", op === "swiped");
        [asked, page] = [null, false];
        expect(door.settings.wanted()).toBe(false);
        const dropped = request !== null && door.settingsMachine() === null;
        seen.saw(op === "close" ? "a close forgets a request" : "swiped away with a request", dropped);
        forgot ||= dropped;
      } else if (op === "toggle") {
        const [open, request] = [door.settings.wanted(), door.settingsMachine()];
        door.toggleSettings();
        page = false;
        if (open) asked = null;
        expect(door.settings.wanted()).toBe(!open);
        const dropped = request !== null && door.settingsMachine() === null;
        seen.saw("toggled away with a request", dropped);
        forgot ||= dropped;
      } else if (op === "connection") {
        door.openConnectionSettings();
        if (!desktop) page = true;
        expect(door.settings.tab()).toBe("connection");
        seen.saw("another page after a request was forgotten", forgot && door.settingsMachine() === null);
        seen.saw("on a phone", door.settingsPageOpen());
      } else if (op === "machine") machine.set(rng.pick(["a", "b", null]));
      else if (op === "taken") {
        door.settingsMachine.set(null);
        asked = null;
      } else await new Promise((r) => setTimeout(r, 0));
      expect([door.settingsMachine(), door.settingsPageOpen()]).toEqual([asked, page]);
      if (!door.settings.wanted()) expect(door.settingsMachine()).toBeNull();
    }
  });
  seen.all();
});

test("I65 property: Escape forgets the machine request at any moment of the fades in and out, one made while Settings still fades out included (B300)", async () => {
  const seen = tally("escape as it fades in", "escape at rest", "asked again as it fades out", "under reduced motion", "in motion");
  await forAll(8, async (rng, log) => {
    const reduced = rng.bool();
    const app = await open("./settingsDoor.props.fixture.tsx", { width: 400, height: 300, platform: "windows", clock: {}, reducedMotion: reduced });
    await app.waitFor("text:asked:none open:false");
    app.clock!.pause();
    seen.saw("under reduced motion", app.shows("text:motion:reduced"));
    seen.saw("in motion", app.shows("text:motion:full"));
    let reads = 0;
    /** How far the sessions and Settings are shown now. */
    const fades = async () => {
      await app.host.send("fades", ++reads);
      await app.waitFor(`text:/^fades:${reads}:/`);
      return app.texts().find((t) => t.startsWith("fades:"))!.split(":").slice(2).map(Number);
    };
    for (let step = 0; step < 6; step++) {
      const id = rng.pick(["a", "b"]);
      const [, leaving] = await fades();
      await app.host.send("agents", id);
      expect(app.shows(`text:asked:${id} open:true`)).toBe(true);
      seen.saw("asked again as it fades out", leaving > 0);
      const up = rng.pick([0, 20, 60, 140, 400]);
      const down = rng.pick([0, 20, 60, 140, 400]);
      log.push(`agents ${id}, ${up} ms, escape, ${down} ms`);
      await app.clock!.runFor(up);
      const [tree, nav] = await fades();
      await app.keyboard.press("escape");
      expect(app.shows("text:asked:none open:false")).toBe(true);
      seen.saw("escape as it fades in", tree < 1 && nav < 1);
      seen.saw("escape at rest", tree === 0 && nav === 1);
      await app.clock!.runFor(down);
      expect(app.shows("text:asked:none open:false")).toBe(true);
    }
  });
  seen.all();
});
