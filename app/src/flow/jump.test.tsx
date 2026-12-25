import { expect, open, test, type App } from "nsh/test";

const SIZE = { width: 900, height: 700, platform: "windows", reducedMotion: true } as const;
/** 300 messages, a mark's place for the `n`th. */
const place = (n: number) => ({ position: { x: 10, y: 4 + ((n - 1) * 320) / 299 } });
/** How far below the conversation's top a message stands. */
const below = (app: App, n: number) => app.layout(`text:question ${n}`)!.y - app.layout("id:flow")!.y;
const inView = (app: App, n: number) => app.shows(`text:question ${n}`) && below(app, n) > -5 && below(app, n) < 200;

async function opened() {
  const app = await open("./Jumps.fixture.tsx", SIZE);
  await app.waitFor("id:timeline");
  await app.waitFor("id:timeline-now:299");
  await app.waitUntil(() => app.shows("text:question 300"));
  return app;
}

test("T230: pressing a mark goes to a message held, and to one far back that is not, which then stands at the top and stays there while the rest is read on after it; the marks follow", async () => {
  const app = await opened();
  await app.press("id:timeline", place(295));
  await app.waitUntil(() => inView(app, 295));
  await app.waitFor("id:timeline-now:294");
  expect(app.shows("id:held:5801-6000")).toBe(true);
  await app.host.send("hold", true);
  await app.press("id:timeline", place(20));
  await app.host.send("hold", 1);
  await app.waitFor("id:held:181-580");
  await app.waitUntil(() => inView(app, 20));
  await app.waitFor("id:timeline-now:19");
  const at = below(app, 20);
  await app.host.send("hold", false);
  await app.waitUntil(() => !app.shows("id:held:181-580") && !app.shows("id:held:381-580"));
  await app.wait(500);
  expect([Math.abs(below(app, 20) - at) < 2, app.shows("id:timeline-now:19"), app.accessibility("id:flow-latest")!.disabled]).toEqual([true, true, false]);
});

test("T230: from far back the key at the end brings the thread's latest again, while the rest is still being read and once it was, and the list follows new events there", async () => {
  for (const early of [true, false]) {
    const app = await opened();
    if (early) await app.host.send("hold", true);
    await app.press("id:timeline", place(20));
    if (early) await app.host.send("hold", 1);
    await app.waitUntil(() => inView(app, 20));
    if (!early) await app.waitUntil(() => app.shows("id:timeline-now:19") && !app.shows("id:held:181-580") && !app.shows("id:held:381-580"));
    await app.press("id:flow-latest");
    if (early) await app.host.send("hold", false);
    await app.waitUntil(() => app.shows("text:question 300"));
    await app.waitFor("id:timeline-now:299");
    await app.host.send("grow", 6_021);
    await app.waitUntil(() => app.shows("text:question 302"));
    await app.waitFor("id:timeline-now:301");
  }
});

test("T230: a message whose page folds into less than the window stays in view while what follows is read, more than the window holds", async () => {
  const app = await open("./Jumps.fixture.tsx", { ...SIZE, storage: { calls: "1" } });
  await app.waitFor("id:timeline-now:19");
  await app.host.send("hold", true);
  await app.press("id:timeline", { position: { x: 10, y: 4 + 2 * 7 } });
  await app.host.send("hold", 1);
  await app.waitFor("text:question 3");
  const shown = (n: number) => app.shows(`text:question ${n}`) && below(app, n) >= 0 && below(app, n) < 680;
  await app.waitUntil(() => shown(3));
  await app.host.send("hold", false);
  await app.waitUntil(() => app.shows("id:last:6000"));
  await app.wait(500);
  expect([shown(3), shown(20)]).toEqual([true, false]);
});

test("T230: asked for the latest while a far message is on its way, the list goes there and stays", async () => {
  const app = await opened();
  await app.press("id:timeline", place(295));
  await app.waitUntil(() => inView(app, 295));
  await app.host.send("hold", true);
  await app.press("id:timeline", place(20));
  await app.press("id:flow-latest");
  await app.host.send("hold", false);
  await app.wait(500);
  expect([app.shows("text:question 300"), app.shows("text:question 20"), app.shows("id:held:5801-6000"), app.shows("id:restarts:0"), app.shows("id:timeline-now:299")]).toEqual([true, false, true, true, true]);
});

test("T230: a message already read whose rest fits the window stays in view while the thread, let go of far above its end, is read on", async () => {
  const app = await opened();
  await app.host.send("hold", true);
  await app.press("id:timeline", place(20));
  await app.host.send("hold", 1);
  await app.waitUntil(() => inView(app, 20));
  await app.press("id:timeline", place(29));
  await app.waitFor("text:question 29");
  await app.wait(300);
  await app.host.send("hold", false);
  await app.waitFor("id:last:6000");
  await app.wait(300);
  expect([app.shows("text:question 29"), app.shows("text:question 300"), app.shows("id:restarts:0"), app.shows("id:timeline-now:28")]).toEqual([true, false, true, true]);
});
