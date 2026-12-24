import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { spotOf } from "./Picker";
import { tally } from "../tally";

test("I63 property: however measures of the button interleave with sessions switched, menus closed and opened again, a menu is placed and opened in one step and only by the latest ask, and no measure begun before the last switch moves it", async () => {
  const seen = tally("placed and opened", "switched as the measure lands", "a measure from before the last switch or open");
  await forAll(500, async (rng, log) => {
    type Laid = { pagePosition: { x: number; y: number }; bounds: { size: { width: number; height: number } } };
    const measures: { ask: number; opens: boolean; x: number; done: (l: Laid) => void }[] = [];
    let asks = 0;
    let made = 0;
    let ask = 0;
    let opening = false;
    const s = spotOf(() => ({ measure: () => new Promise((done) => measures.push({ ask, opens: opening, x: ++made, done: done as (l: Laid) => void })) }) as never);
    let at = 0;
    let opened: number[] = [];
    const want: number[] = [];
    let alive = true;
    for (let step = 0; step < 20; step++) {
      const op = rng.pick(["open", "open", "move", "switch", "settle", "settle", "settle"]);
      if (op === "open") {
        const mine = (ask = ++asks);
        log.push(`open ${mine}`);
        opening = true;
        void s.locate(() => opened.push(mine));
        opening = false;
      } else if (op === "move") {
        log.push("move");
        void s.reposition();
      } else if (op === "switch") {
        log.push("switch");
        ask = ++asks;
        s.cancel();
      } else if (measures.length) {
        const m = measures.splice(rng.int(0, measures.length - 1), 1)[0];
        const inTime = alive && m.ask === ask;
        // A switch may come between the measure's answer and what follows it.
        const cut = rng.int(0, 2) === 0;
        log.push(`measure ${m.x} of ${m.ask}${cut ? ", switched at once" : ""}`);
        const [was, before] = [at, opened.length];
        m.done({ pagePosition: { x: m.x, y: 0 }, bounds: { size: { width: 10, height: 10 } } });
        if (cut) {
          ask = ++asks;
          s.cancel();
        }
        for (let i = 0; i < 6; i++) {
          await Promise.resolve();
          // Placed and opened are one step: no switch fits between them.
          if (m.opens && inTime && !cut) expect([log.join(), opened.includes(m.ask)]).toEqual([log.join(), s.spot().x === m.x]);
        }
        if (inTime && !cut) {
          at = m.x;
          if (m.opens) want.push(m.ask);
        } else expect([log.join(), s.spot().x, opened.length]).toEqual([log.join(), was, before]);
        const [placed, more] = [s.spot().x === m.x, opened.length > before];
        seen.saw("placed and opened", placed && more);
        seen.saw("switched as the measure lands", inTime && !placed && !more);
        seen.saw("a measure from before the last switch or open", !inTime && !placed && !more);
      }
      await Promise.resolve();
      expect([log.join(), s.spot().x, opened]).toEqual([log.join(), at, want]);
    }
    alive = false;
    s.dispose();
    for (const m of measures) m.done({ pagePosition: { x: 999, y: 0 }, bounds: { size: { width: 10, height: 10 } } });
    opened = [...opened];
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect([s.spot().x, opened]).toEqual([at, want]);
  });
  seen.all();
});
