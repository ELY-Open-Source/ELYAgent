import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { tally } from "../tally";

test("I59 property: however much of a thread folds, once it stands still pages are read and rows dropped only a few times and then no more, and what is held stays within bounds", async () => {
  const seen = tally("calls alone", "calls between replies", "replies alone", "rows were dropped", "rows were dropped as it grew", "pages were read", "stood far up");
  const most = new Map([[700, 0], [1600, 0]]);
  await forAll(12, async (rng, log) => {
    const height = rng.pick([700, 1600]);
    const app = await open("./Quiet.props.fixture.tsx", { width: 900, height, platform: "windows", reducedMotion: true });
    const run = rng.pick([400, 40, 0]);
    const event = (seq: number): ThreadEvent => ({ seq, at: 0, ...(run && seq % run ? { type: "tool", id: `t${seq}`, title: `Read ${seq}`, kind: "read", status: "completed" } : { type: seq % 2 ? "user" : "text", text: `line ${seq}` }) }) as ThreadEvent;
    const length = 20_000;
    await app.host.send("open", Array.from({ length }, (_, i) => event(i + 1)));
    await app.waitFor("id:flow");
    const counts = () => app.accessibility("id:counts")!.label!.split(" ").map(Number);
    const still = async (what: string) => {
      const [reads, trims] = counts();
      let was = "";
      let steps = 0;
      for (; counts().join() !== was && steps < 60; steps++) {
        was = counts().join();
        await app.wait(300);
      }
      const now = counts();
      log.push(`run ${run} ${what}: read ${now[0] - reads}, dropped ${now[1] - trims}, held ${now[2]}-${now[3]}`);
      expect([what, steps < 60, now[1] - trims <= 2, now[0] - reads <= 60]).toEqual([what, true, true, true]);
      most.set(height, Math.max(most.get(height)!, now[3] - now[2] + 1));
      return now;
    };
    await still("opened");
    for (let i = rng.pick([0, 5, 80]); i > 0; i--) await app.wheel("id:flow", { y: -rng.pick([300, 4_000]) }).catch(() => {});
    const up = await still("scrolled up");
    for (let i = 0; i < 40; i++) await app.wheel("id:flow", { y: 4_000 }).catch(() => {});
    await still("scrolled down");
    let last = length;
    const trims = counts()[1];
    /** The pages read by the time rows were first dropped. */
    let reads: number | null = null;
    for (let k = 0; k < 40; k++) {
      await app.host.send("append", Array.from({ length: 50 }, () => event(++last)));
      await app.wait(30);
      if (counts()[1] > trims) reads ??= counts()[0];
    }
    const end = await still("grown");
    // Growing at its end it reads back nothing it dropped, and drops rows by the screen, or by the hundred, not with each new one.
    expect([run, end[0] - (reads ?? end[0]), end[1] - trims <= (run ? 8 : 20)]).toEqual([run, 0, true]);
    seen.saw("rows were dropped as it grew", reads !== null);
    seen.saw("calls alone", run === 400 && app.count("id:flow") > 0);
    seen.saw("calls between replies", run === 40 && app.count("id:flow") > 0);
    seen.saw("replies alone", run === 0 && app.count("id:flow") > 0);
    seen.saw("rows were dropped", end[1] > 0);
    seen.saw("pages were read", up[0] > 0);
    seen.saw("stood far up", up[2] < length - 2_000);
  });
  console.info(`held at most ${JSON.stringify([...most])} events by window height`);
  for (const [height, events] of most) expect([height, events > 0 && events < 15 * height]).toEqual([height, true]);
  seen.all();
}, 300_000);
