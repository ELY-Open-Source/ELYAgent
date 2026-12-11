import { expect, open, test, type App } from "nsh/test";

const CLOSED = { x: 24, y: 24, width: 320, height: 72 };
const OPEN = { x: 456, y: 24, width: 480, height: 592 };
/** The desktop sheet time from a pointer: 420 ms × 2/3. */
const MS = 280;

async function demo(reducedMotion = false): Promise<App> {
  const app = await open("./Motion.tsx", { width: 960, height: 640, platform: "windows", clock: {}, reducedMotion });
  await app.waitFor("id:card");
  app.clock!.pause();
  return app;
}

function frame(app: App) {
  const { x, y, width, height } = app.layout("id:card")!;
  return { x, y, width, height };
}

test("the card opens into the side panel and closes back into its place", async () => {
  const app = await demo();
  expect(frame(app)).toEqual(CLOSED);
  expect(app.accessibility("id:card")!.role).toBe("button");
  expect(app.accessibility("id:card")!.name).toBe("Fix token refresh");
  await app.press("id:card");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(OPEN);
  expect(app.viewStyle("id:body")!.effectiveOpacity).toBe(1);
  expect(app.accessibility("id:card")!.role ?? null).toBeNull();
  await app.press("id:close");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(CLOSED);
  expect(app.shows("id:body")).toBe(false);
  expect(app.accessibility("id:card")!.name).toBe("Fix token refresh");
});

test("a press mid-move takes over: no move blocks the next one", async () => {
  const app = await demo();
  await app.press("id:card");
  await app.press("id:close");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(CLOSED);
  await app.press("id:card");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(OPEN);
});

test("a slow short drag springs the panel back; a flick closes it", async () => {
  const app = await demo();
  await app.press("id:card");
  await app.clock!.runFor(MS);
  await app.dragAndHold("id:card", { y: 60 });
  await app.clock!.runFor(300);
  await app.drop();
  await app.clock!.runFor(1000);
  expect(frame(app)).toEqual(OPEN);
  await app.drag("id:card", { y: 160 });
  await app.clock!.runFor(1000);
  expect(frame(app)).toEqual(CLOSED);
});

test("with reduced motion the card fades out, takes its new place and fades back in", async () => {
  const app = await demo(true);
  await app.press("id:card");
  expect(frame(app)).toEqual(CLOSED);
  await app.clock!.runFor(150);
  expect(frame(app)).toEqual(OPEN);
  expect(app.viewStyle("id:card")!.opacity).toBe(1);
  expect(app.viewStyle("id:body")!.effectiveOpacity).toBe(1);
  await app.press("id:close");
  await app.clock!.runFor(150);
  expect(frame(app)).toEqual(CLOSED);
  expect(app.viewStyle("id:card")!.opacity).toBe(1);
});

test("the drop let go short of half way falls back, a flick pulls it out, a press toggles it", async () => {
  const app = await demo();
  await app.dragAndHold("id:drop", { x: 56 });
  await app.clock!.runFor(300);
  await app.drop();
  await app.clock!.runFor(1000);
  expect(app.accessibility("id:drop")!.expanded).toBe(false);
  await app.drag("id:drop", { x: 120 });
  await app.clock!.runFor(1000);
  expect(app.accessibility("id:drop")!.expanded).toBe(true);
  await app.press("id:drop");
  expect(app.accessibility("id:drop")!.expanded).toBe(false);
});

test("from the keyboard, focus goes to the heading and back to the card", async () => {
  const app = await demo();
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(OPEN);
  await app.keyboard.press("enter");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(OPEN);
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(CLOSED);
  await app.keyboard.press("enter");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(OPEN);
});

test("a pointer open puts the keyboard focus on the heading; a pointer close gives it to the card", async () => {
  const app = await demo();
  await app.press("id:card");
  await app.clock!.runFor(MS);
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(CLOSED);
  await app.press("id:card");
  await app.clock!.runFor(MS);
  await app.press("id:close");
  await app.clock!.runFor(MS);
  await app.keyboard.press("enter");
  await app.clock!.runFor(MS);
  expect(frame(app)).toEqual(OPEN);
});

test("with reduced motion a grab during the closing fade keeps the panel open and visible", async () => {
  const app = await demo(true);
  await app.press("id:card");
  await app.clock!.runFor(150);
  await app.press("id:close");
  await app.clock!.runFor(25);
  await app.dragAndHold("id:card", { y: 40 }, { hold: 0 });
  await app.clock!.runFor(300);
  expect(frame(app)).toEqual(OPEN);
  expect(app.viewStyle("id:card")!.opacity).toBe(1);
  await app.drop();
  await app.clock!.runFor(150);
  expect(frame(app)).toEqual(OPEN);
  expect(app.viewStyle("id:card")!.opacity).toBe(1);
});

test("with reduced motion the drop fades out, changes and fades back in", async () => {
  const app = await demo(true);
  await app.press("id:drop");
  expect(app.accessibility("id:drop")!.expanded).toBe(false);
  await app.clock!.runFor(150);
  expect(app.accessibility("id:drop")!.expanded).toBe(true);
  expect(app.viewStyle("id:drop")!.opacity).toBe(1);
});
