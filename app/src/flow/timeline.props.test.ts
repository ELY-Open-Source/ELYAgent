import { expect, open, test } from "nsh/test";
import { forAll, Rng } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { tally } from "../tally";
import { indexAt, spread } from "./Timeline";

const SIZE = { width: 900, height: 700, reducedMotion: true };

test("T230 property: the marks are at most 320 tall and 4 apart, the first and last message have one each, up to 40 messages every one, and pointing where a message stands gives it", async () => {
  await forAll(300, (rng) => {
    const count = rng.pick([rng.int(1, 60), rng.int(60, 100), rng.int(100, 100_000)]);
    const room = rng.int(100, 900);
    const s = spread(count, room);
    expect([s.height <= 320, s.height <= room, s.marks[0], Math.abs(s.marks.at(-1)! - s.at(count - 1)) < 1e-6]).toEqual([true, true, 0, true]);
    expect(s.marks.every((m, i) => i === 0 || m - s.marks[i - 1] >= 4 - 1e-6)).toBe(true);
    if (count <= 40 && room >= 320) expect(s.marks.map(s.near)).toEqual(Array.from({ length: count }, (_, i) => i));
    for (const i of [0, count - 1, rng.int(0, count - 1)]) expect(s.near(s.at(i))).toBe(i);
    expect([s.near(-50), s.near(5_000)]).toEqual([0, count - 1]);
    const turns = Array.from({ length: Math.min(count, 50) }, (_, i) => ({ seq: i * 3 + 2, at: 0, text: "" }));
    const seq = rng.int(0, 160);
    expect(indexAt(turns, seq)).toBe(Math.max(0, turns.findLastIndex((t) => t.seq <= seq)));
  });
});

/** `count` messages, two other events after each. */
const thread = (count: number): ThreadEvent[] =>
  Array.from({ length: count * 3 }, (_, i) => ({ seq: i + 1, at: 0, ...(i % 3 === 0 ? { type: "user", text: `\n question ${i / 3 + 1} \nmore`, files: [] } : { type: "text", text: "x" }) }) as ThreadEvent);

test("T230: past five messages each has a mark; pointing at one shows its first line, pressing goes to it, and the one read stands out; a small conversation and a phone show none", async () => {
  for (const [view, count, shown] of [[SIZE, 5, false], [SIZE, 6, true], [{ ...SIZE, width: 400 }, 6, false], [{ ...SIZE, height: 180 }, 6, false], [{ ...SIZE, platform: "ios" as const }, 6, false]] as const) {
    const app = await open("./Timeline.fixture.tsx", { platform: "windows", ...view });
    await app.host.send("thread", { thread: thread(count), held: 1 });
    await app.waitFor(`id:turns:${Array.from({ length: count }, (_, i) => i * 3 + 1).join(",")}`);
    expect([view.width, view.height, count, app.shows("id:timeline")]).toEqual([view.width, view.height, count, shown]);
    if (!shown) continue;
    const strip = app.layout("id:timeline")!;
    expect([strip.height, strip.x + strip.width]).toEqual([5 * 7 + 8, 900]);
    expect(app.shows("id:timeline-now:0")).toBe(true);
    await app.host.send("at", 12);
    await app.waitFor("id:timeline-now:3");
    expect(app.shows("id:timeline-card")).toBe(false);
    await app.hover("id:timeline");
    await app.waitFor("id:timeline-card");
    expect(app.shows("text:question 4") || app.shows("text:question 3")).toBe(true);
    await app.hover("id:area");
    await app.waitUntil(() => !app.shows("id:timeline-card"));
    for (const i of [0, 5]) await app.press("id:timeline", { position: { x: 10, y: 4 + i * 7 } });
    await app.waitFor("id:jumps:1,16");
    await app.hover("id:area");
    await app.waitUntil(() => !app.shows("id:timeline-card"));
  }
});

test("T230 property: whatever part of the thread is held, through growth, gaps, outages and a Core that refuses for a while, the marks end as the thread's messages, each once, and only a gap, an outage or a start reads Core's list", async () => {
  const count = tally("gap", "grown", "refused, then read on reconnecting");
  const rng = new Rng(7);
  for (let round = 0; round < 6; round++) {
    const app = await open("./Timeline.fixture.tsx", { ...SIZE, platform: "windows" });
    /** Core's list was read since `n` was the count. */
    const readSince = (n: number) => !app.shows(`id:reads:${n}`);
    let reads = 0;
    const counted = () => { while (readSince(reads)) if (++reads > 500) throw new Error("no count of reads on screen"); return reads; };
    let size = rng.int(1, 12);
    let held = rng.int(1, size * 3);
    const settled = () => app.waitFor(`id:turns:${Array.from({ length: size }, (_, i) => i * 3 + 1).join(",")}`);
    const refused = round % 2 === 1;
    if (refused) await app.host.send("refuse", true);
    await app.host.send("thread", { thread: thread(size), held });
    if (refused) {
      await app.waitFor("id:reads:1");
      expect(app.shows("id:turns:")).toBe(true);
      await app.host.send("online", false);
      await app.host.send("refuse", false);
      await app.host.send("online", true);
    }
    await settled();
    if (refused) count.saw("refused, then read on reconnecting", counted() > 1);
    for (let step = 0; step < 6; step++) {
      const [before, last] = [counted(), size * 3];
      size += rng.int(1, 5);
      const gap = rng.int(0, 1) === 1;
      held = gap ? rng.int(last + 2, size * 3) : rng.int(1, last + 1);
      await app.host.send("thread", { thread: thread(size), held });
      await settled();
      expect([gap, counted() > before]).toEqual([gap, gap]);
      count.saw(gap ? "gap" : "grown", app.shows("id:turns:") === false);
    }
  }
  count.all();
});

test("T230: pressing goes to the message its card shows, though others came since and moved the marks", async () => {
  const app = await open("./Timeline.fixture.tsx", { ...SIZE, platform: "windows" });
  await app.host.send("thread", { thread: thread(60), held: 1 });
  await app.waitFor("id:timeline");
  await app.hover("id:timeline");
  await app.waitFor("id:timeline-card");
  const shown = Array.from({ length: 60 }, (_, i) => i + 1).find((n) => app.shows(`text:question ${n}`))!;
  await app.host.send("thread", { thread: thread(90), held: 1 });
  await app.waitUntil(() => app.shows(`id:turns:${Array.from({ length: 90 }, (_, i) => i * 3 + 1).join(",")}`));
  expect(app.shows(`text:question ${shown}`)).toBe(true);
  await app.press("id:timeline");
  await app.waitFor(`id:jumps:${(shown - 1) * 3 + 1}`);
});

test("T230: a list of messages cut off by a lost connection is read again once it is back", async () => {
  for (const growing of [false, true]) {
    const app = await open("./Timeline.fixture.tsx", { ...SIZE, platform: "windows" });
    if (growing) {
      await app.host.send("thread", { thread: thread(6), held: 1 });
      await app.waitFor("id:turns:1,4,7,10,13,16");
    }
    await app.host.send("hold", true);
    await app.host.send("thread", { thread: thread(10), held: 28 });
    await app.host.send("online", false);
    await app.host.send("hold", false);
    await app.host.send("online", true);
    await app.waitFor(`id:turns:${Array.from({ length: 10 }, (_, i) => i * 3 + 1).join(",")}`);
  }
});
