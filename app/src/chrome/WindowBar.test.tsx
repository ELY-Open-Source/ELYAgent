import { expect, open, test } from "nsh/test";

test("WindowBar dims ink and resets close hover on blur/press without mouse leave, and dispatches keyboard window actions", async () => {
  const app = await open("./WindowBar.fixture.tsx", { width: 900, height: 240, platform: "windows" });
  await app.waitFor("id:window-bar");

  const focusedColor = app.spanStyle("id:window-title >> text:ELY").color;
  expect(app.viewStyle("id:window-close")!.backgroundColor ?? null).toBeNull();

  // Tab order: minimize (1), maximize (2), close (3), btn-blur (4), btn-focus (5).
  for (let i = 0; i < 4; i++) await app.keyboard.press("tab");
  await app.hover("id:window-close");
  await app.waitUntil(() => Boolean(app.viewStyle("id:window-close")!.backgroundColor));

  // Trigger blur via keyboard while pointer remains over Close: hover background must clear and stay cleared after refocus.
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.spanStyle("id:window-title >> text:ELY").color !== focusedColor);
  expect(app.viewStyle("id:window-close")!.backgroundColor ?? null).toBeNull();

  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.spanStyle("id:window-title >> text:ELY").color === focusedColor);
  expect(app.viewStyle("id:window-close")!.backgroundColor ?? null).toBeNull();

  // Cycle back to the three caption controls via keyboard Tab and activate with Enter / Space.
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor("text:actions:minimize");

  await app.keyboard.press("tab");
  await app.keyboard.press("space");
  await app.waitUntil(() => app.accessibility("id:window-maximize")!.label === "Restore");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.accessibility("id:window-maximize")!.label === "Maximize");

  // Move pointer away and re-hover Close, then activate via keyboard Enter without moving pointer: hover background must reset and dispatch close.
  await app.keyboard.press("tab");
  await app.hover("id:window-title");
  await app.hover("id:window-close");
  await app.waitUntil(() => Boolean(app.viewStyle("id:window-close")!.backgroundColor));
  await app.keyboard.press("enter");
  await app.waitFor("text:actions:minimize,mode:maximized,mode:normal,close");
  expect(app.viewStyle("id:window-close")!.backgroundColor ?? null).toBeNull();
});

test("WindowBar clears macOS traffic-light left inset and Linux WM right inset without rendering Windows controls", async () => {
  const mac = await open("./WindowBar.fixture.tsx", {
    width: 900,
    height: 240,
    platform: "macos",
    storage: { insets: "38,78,0" },
  });
  await mac.waitFor("id:window-bar");
  await mac.waitUntil(() => mac.layout("id:window-bar")!.height === 38);
  expect(mac.shows("id:window-controls")).toBe(false);
  expect(mac.layout("id:window-title")!.x).toBeGreaterThanOrEqual(78 + 8);

  const linux = await open("./WindowBar.fixture.tsx", {
    width: 900,
    height: 240,
    platform: "linux",
    storage: { insets: "36,0,96" },
  });
  await linux.waitFor("id:window-bar");
  await linux.waitUntil(() => {
    const title = linux.layout("id:window-title");
    return title !== null && title.x + title.width <= 900 - (96 + 8);
  });
  expect(linux.layout("id:window-bar")!.height).toBe(36);
  expect(linux.shows("id:window-controls")).toBe(false);
  const title = linux.layout("id:window-title")!;
  expect(title.x + title.width).toBe(900 - (96 + 8));
});
