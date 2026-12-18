import { open, test } from "nsh/test";
import { forAll } from "../prop";

type Layer = { slot: number; text: boolean };

test("I68 property: out of a text field Escape closes the newest layer; in one it closes the newest layer that may close there, a layer under a newer non-text one only from its own field, and with none it leaves the field; refocusing never reorders layers", async () => {
  await forAll(60, async (rng, log) => {
    const app = await open("./escape.fixture.tsx", { width: 900, height: 600, platform: "windows" });
    await app.waitFor("id:fixture");
    let layers: Layer[] = [];
    let focus: string | null = null;
    const state = () => app.accessibility("id:state")!.label;
    const want = () => `${layers.map((l) => `${l.slot}${l.text ? "t" : "f"}`).join(",")}|${focus ?? "-"}`;
    for (let step = 0; step < 25; step++) {
      const op = focus !== null && rng.bool() ? 4 : rng.pick([0, 0, 0, 1, 2, 2, 2, 3, 4, 4]);
      if (op === 0) {
        const slot = rng.int(0, 3);
        const text = rng.bool();
        await app.press(`id:open-${slot}-${text}`);
        focus = null;
        if (!layers.some((l) => l.slot === slot)) layers = [...layers, { slot, text }];
        log.push(`open ${slot}${text ? "t" : "f"}`);
      } else if (op === 1 && layers.length) {
        const slot = rng.pick(layers).slot;
        await app.press(`id:close-${slot}`);
        focus = null;
        layers = layers.filter((l) => l.slot !== slot);
        log.push(`close ${slot}`);
      } else if (op === 2) {
        const field = rng.pick(["field-base", ...layers.map((l) => `field-${l.slot}`)]);
        await app.type(`id:${field}`, "x");
        focus = field;
        log.push(`focus ${field}`);
      } else if (op === 3) {
        await app.press("id:blur");
        focus = null;
        log.push("blur");
      } else {
        await app.keyboard.press("escape");
        log.push(`escape (${want()})`);
        if (focus === null) layers = layers.slice(0, -1);
        else {
          let covered = false;
          let shut: number | null = null;
          for (let i = layers.length - 1; i >= 0 && shut === null; i--) {
            if (!layers[i].text) covered = true;
            else if (!covered || focus === `field-${layers[i].slot}`) shut = layers[i].slot;
          }
          if (shut === null) focus = null;
          else if (shut !== null) layers = layers.filter((l) => l.slot !== shut);
        }
        if (focus !== null && focus !== "field-base" && !layers.some((l) => `field-${l.slot}` === focus)) focus = null;
      }
      await app.waitUntil(() => state() === want(), { timeout: 2000 }).catch((e: unknown) => {
        throw new Error(`state ${state()}, model ${want()}: ${e}`);
      });
    }
  });
}, 600_000);
