import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { tally } from "../tally";

test("I59 property: however much of a thread folds, once it stands still pages are read and rows dropped only a few times and then no more, and what is held stays within bounds but while it stands far up", async () => {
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
      // Scrolled up, all below stays held; the bound is on what stays above.
      if (what !== "scrolled up") most.set(height, Math.max(most.get(height)!, now[3] - now[2] + 1));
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

test("I59: rows that could not go while the viewport stood below a subagent's many calls go once it is scrolled on, without a new event", async () => {
  const app = await open("./Quiet.props.fixture.tsx", { width: 900, height: 700, platform: "windows", reducedMotion: true });
  const event = (seq: number): ThreadEvent => ({ seq, at: 0, ...(seq === 1 ? { type: "user", text: "go", turn: 1 } : seq <= 612 ? { type: "tool", id: `t${seq}`, title: `Read ${seq}`, kind: "read", status: "completed", ...(seq > 2 ? { parent: "t2" } : {}) } : { type: "user", text: `line ${seq}`, turn: seq }) }) as ThreadEvent;
  await app.host.send("open", Array.from({ length: 1400 }, (_, i) => event(i + 1)));
  await app.waitFor("id:flow");
  const first = () => Number(app.accessibility("id:counts")!.label!.split(" ")[2]);
  for (let i = 0; i < 100 && first() > 1; i++) {
    await app.wheel("id:flow", { y: -3_000 }).catch(() => {});
    await app.wait(40);
  }
  expect(first()).toBe(1);
  for (let i = 0; i < 20; i++) await app.wheel("id:flow", { y: -3_000 }).catch(() => {});
  for (let i = 0; i < 6; i++) {
    await app.wheel("id:flow", { y: 1_000 });
    await app.wait(100);
  }
  // The start and its message may go; the call and the 610 under it stay.
  expect(first() <= 2).toBe(true);
  for (let i = 0; i < 30; i++) await app.wheel("id:flow", { y: 1_000 }).catch(() => {});
  await app.waitUntil(() => first() > 612);
}, 60_000);

test("I59: scrolling at the top reads on to the thread's start though each page folds into a few low rows, which leave the list near its start all along", async () => {
  const app = await open("./Quiet.props.fixture.tsx", { width: 900, height: 700, platform: "windows", reducedMotion: true });
  const event = (seq: number): ThreadEvent => ({ seq, at: 0, ...(seq > 1 && seq <= 1_000 ? { type: "tool", id: `t${seq}`, title: `Read ${seq}`, kind: "read", status: "completed" } : { type: "user", text: `line ${seq}`, turn: seq }) }) as ThreadEvent;
  await app.host.send("open", Array.from({ length: 1_400 }, (_, i) => event(i + 1)));
  await app.waitFor("id:flow");
  const first = () => Number(app.accessibility("id:counts")!.label!.split(" ")[2]);
  for (let i = 0; i < 80 && first() > 1; i++) {
    await app.wheel("id:flow", { y: -3_000 }).catch(() => {});
    await app.wait(40);
  }
  expect(first()).toBe(1);
}, 60_000);

/** A thread whose last `tail` events are messages, with calls that fold before them back to its first message. */
const folded = (length: number, tail: number) => Array.from({ length }, (_, i) => ({ seq: i + 1, at: 0, ...(i > 0 && i < length - tail ? { type: "tool", id: `t${i + 1}`, title: `Read ${i + 1}`, kind: "read", status: "completed" } : { type: "user", text: `line ${i + 1}`, turn: i + 1 }) }) as ThreadEvent);
const told = (app: App) => {
  const [reads, , first, , waiting, online, measuring] = app.accessibility("id:counts")!.label!.split(" ").map(Number);
  return { reads, first, waiting, online: online === 1, measuring: measuring === 1 };
};

test("I59 (B762): a read near the start that fails with the connection is made again once Core is back, though the list has not moved, and once only while it goes on failing", async () => {
  const app = await open("./Quiet.props.fixture.tsx", { width: 900, height: 700, platform: "windows", reducedMotion: true });
  await app.host.send("takes", -1);
  await app.host.send("open", folded(1_000, 16));
  await app.waitFor("text:line 1000");
  await app.wait(200);
  // It may stand within reach of its start as it opens.
  if (!told(app).reads) await app.wheel("id:flow", { y: -200 });
  await app.waitUntil(() => told(app).reads === 1 && told(app).waiting === 0);
  await app.wait(300);
  for (const reads of [2, 3]) {
    await app.host.send("online", true);
    await app.waitUntil(() => told(app).reads === reads);
    await app.wait(300);
    expect(told(app)).toEqual({ reads, first: 801, waiting: 0, online: false, measuring: false });
  }
  await app.host.send("takes", 5);
  await app.host.send("online", true);
  await app.waitUntil(() => told(app).first < 801);
});

test("I59 (B762): a list that goes to its top in one move while the flow measures where it stood has the page before read once that is done, without moving again", async () => {
  const app = await open("./Quiet.props.fixture.tsx", { width: 900, height: 700, platform: "windows", reducedMotion: true });
  await app.host.send("open", folded(1_000, 999));
  await app.waitFor("text:line 1000");
  await app.wait(200);
  await app.host.send("online", false);
  await app.host.send("hold");
  await app.host.send("online", true);
  await app.waitUntil(() => told(app).measuring);
  await app.host.send("top");
  await app.waitFor("text:line 801");
  await app.wait(200);
  expect(told(app)).toEqual({ reads: 0, first: 801, waiting: 0, online: true, measuring: true });
  await app.host.send("release");
  await app.waitUntil(() => told(app).first < 801);
});

test("I59 (B762) property: however reads fail, Core goes away and comes back, rows come and the list is scrolled at the same time, a list that then stands at the top of what is held has the page before it read, without being scrolled again", async () => {
  const seen = tally("a read failed", "scrolled as rows came", "scrolled while a read was on its way", "scrolled while Core was away", "at the top as Core came back", "a page folded into a few rows", "a page of messages");
  await forAll(24, async (rng, log) => {
    const app = await open("./Quiet.props.fixture.tsx", { width: 900, height: 700, platform: "windows", reducedMotion: true });
    const calls = rng.int(0, 2) > 0;
    // Calls fold, so that near the top ten pages of them may be read at a time.
    const length = calls ? 9_000 : 1_600;
    let all = calls ? folded(length, rng.pick([12, 16, 60])) : folded(length, length - 1);
    await app.host.send("open", all);
    await app.waitFor(`text:line ${length}`);
    let up = true;
    const top = () => app.wheel("id:flow", { y: -20_000 }).catch(() => {});
    for (let step = 0; step < 14; step++) {
      const op = rng.pick(["wheel", "wheel", "both", "takes", "online", "wait"] as const);
      const takes = rng.pick([-1, 5, 400]);
      log.push(op === "takes" ? `takes ${takes}` : op);
      const was = told(app);
      if (op === "takes") await app.host.send("takes", takes);
      if (op === "online") await app.host.send("online", (up = !up));
      if (op === "wait") await app.wait(rng.int(1, 80));
      const y = -rng.pick([60, 400, 3_000]);
      if (op === "wheel") await app.wheel("id:flow", { y }).catch(() => {});
      if (op === "both") {
        const more = [{ seq: all.length + 1, at: 0, type: "user", text: `line ${all.length + 1}`, turn: all.length + 1 } as ThreadEvent];
        all = [...all, ...more];
        await Promise.all([app.host.send("append", more), app.wheel("id:flow", { y }).catch(() => {})]);
        seen.saw("scrolled as rows came", true);
      }
      seen.saw("scrolled while a read was on its way", op === "wheel" && was.waiting > 0);
      seen.saw("scrolled while Core was away", op === "wheel" && !was.online);
      if (op !== "online" && was.online && !told(app).online) {
        up = false;
        seen.saw("a read failed", true);
      }
    }
    // At the top while Core is away, then back: nothing but the connection moves.
    await app.host.send("online", false);
    await app.waitUntil(() => told(app).waiting === 0);
    for (let i = 0; i < 3; i++) await top();
    await app.host.send("takes", 5);
    await app.wait(50);
    const first = told(app).first;
    if (first === 1) return;
    await app.host.send("online", true);
    await app.waitUntil(() => told(app).first < first);
    seen.saw("at the top as Core came back", true);
    // On to the start, a wheel at a time, each of which reads on from the top.
    for (let i = 0; i < 40 && told(app).first > 1; i++) {
      const { first } = told(app);
      await top();
      await app.waitUntil(() => told(app).first < first);
      await app.wait(60);
      seen.saw("a page folded into a few rows", calls);
      seen.saw("a page of messages", !calls);
    }
    expect(told(app).first).toBe(1);
  });
  seen.all();
}, 300_000);
