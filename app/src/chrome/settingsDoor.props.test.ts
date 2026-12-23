import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { createSettingsDoor } from "./settingsDoor";

test("I65 I67 property: Manage agents asks for the new session's machine, any close forgets the request, one pressed while Settings still fades out included, and no other page opens on it (B289, B300)", async () => {
  await forAll(300, async (rng, log) => {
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
        expect([door.settings.wanted(), door.settings.tab()]).toEqual([true, "agents"]);
      } else if (op === "close" || op === "swiped") {
        door.closeSettings(op === "close", op === "swiped");
        [asked, page] = [null, false];
        expect(door.settings.wanted()).toBe(false);
      } else if (op === "toggle") {
        const open = door.settings.wanted();
        door.toggleSettings();
        page = false;
        if (open) asked = null;
        expect(door.settings.wanted()).toBe(!open);
      } else if (op === "connection") {
        door.openConnectionSettings();
        if (!desktop) page = true;
        expect(door.settings.tab()).toBe("connection");
      } else if (op === "machine") machine.set(rng.pick(["a", "b", null]));
      else if (op === "taken") {
        door.settingsMachine.set(null);
        asked = null;
      } else await new Promise((r) => setTimeout(r, 0));
      expect([door.settingsMachine(), door.settingsPageOpen()]).toEqual([asked, page]);
      if (!door.settings.wanted()) expect(door.settingsMachine()).toBeNull();
    }
  });
});

test("I65 property: Escape forgets the machine request at any moment of the fades in and out (B300)", async () => {
  await forAll(8, async (rng, log) => {
    const app = await open("./settingsDoor.props.fixture.tsx", { width: 400, height: 300, platform: "windows", clock: {}, reducedMotion: rng.bool() });
    await app.waitFor("text:asked:none open:false");
    app.clock!.pause();
    for (let step = 0; step < 6; step++) {
      const id = rng.pick(["a", "b"]);
      await app.host.send("agents", id);
      expect(app.shows(`text:asked:${id} open:true`)).toBe(true);
      const up = rng.pick([0, 20, 60, 400]);
      const down = rng.pick([0, 20, 60, 400]);
      log.push(`agents ${id}, ${up} ms, escape, ${down} ms`);
      await app.clock!.runFor(up);
      await app.keyboard.press("escape");
      expect(app.shows("text:asked:none open:false")).toBe(true);
      await app.clock!.runFor(down);
      expect(app.shows("text:asked:none open:false")).toBe(true);
    }
  });
});
