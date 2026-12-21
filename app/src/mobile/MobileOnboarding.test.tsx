import { expect, open, test, type App } from "nsh/test";

type MotionSample = { detailX: number; detailShown: number; chooseOpacity: number; exitX: number; exitShown: number; exitCover: number };

const HOST = {};

const PHONE = {
  width: 390,
  height: 844,
  platform: "ios" as const,
  safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
  host: HOST,
};

const COMPACT_ANDROID = {
  width: 320,
  height: 640,
  platform: "android" as const,
  safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
  host: HOST,
};

let motionSeq = 0;

async function readMotion(app: App): Promise<MotionSample> {
  const prev = app.texts().find((s) => s.startsWith("motion:")) ?? "";
  motionSeq += 1;
  await app.host.send("read-motion", motionSeq);
  await app.waitUntil(() => {
    const cur = app.texts().find((s) => s.startsWith("motion:")) ?? "";
    return cur.length > 0 && cur !== prev;
  });
  const line = app.texts().find((s) => s.startsWith("motion:"))!;
  return JSON.parse(line.slice(line.indexOf("{"))) as MotionSample;
}

test("MobileOnboarding starts on two-choice selector, respects safe areas, validates Cloudflare, and transitions to main workspace on success", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", PHONE);

  await app.waitFor("id:mobile-onboarding");
  await app.waitFor("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-choose-tailscale");
  expect(app.shows("id:onboarding-detail")).toBe(false);
  expect(app.layout("id:onboarding-title")!.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);

  // Tapping Cloudflare transitions into Step 2 with fixed method (no tab strip, no unlinked badge) and back button.
  await app.press("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-detail");
  await app.waitFor("id:connection-url");
  expect(app.shows("id:connection-method-cloudflare")).toBe(false);
  expect(app.shows("id:connection-method-tailscale")).toBe(false);
  expect(app.shows("text:Not connected")).toBe(false);
  expect(app.layout("id:onboarding-back")!.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);

  // Invalid pairing code shows error and keeps user on onboarding.
  await app.type("id:connection-url", "https://hub.example.com");
  await app.type("id:connection-code", "BD22-2222");
  await app.press("id:connection-submit");
  await app.waitFor("text:Pairing code is invalid or expired");
  expect(app.shows("id:mobile-onboarding")).toBe(true);

  // Valid pairing code completes onboarding and unmounts it.
  await app.clear("id:connection-code");
  await app.type("id:connection-code", "AB23-CD45");
  await app.press("id:connection-submit");
  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("text:revealing=true");
  expect(app.shows("text:done=true")).toBe(true);
  expect(app.shows("text:linked=1")).toBe(true);
  expect(app.shows("text:choice=cloudflare")).toBe(true);
});

test("MobileOnboarding opens Tailscale in-app WebView, stays until login finishes, and completes automatically when online", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", PHONE);

  await app.waitFor("id:onboarding-choose-tailscale");
  await app.press("id:onboarding-choose-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  expect(app.shows("id:connection-url")).toBe(false);

  // Tapping Sign in opens in-app WebView overlay and stays in onboarding until auth completes.
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:tailscale-auth-sheet");
  await app.waitFor("id:mock-onboarding-webview");
  expect(app.shows("text:https://login.tailscale.com/a/onboarding-1")).toBe(true);
  expect(app.shows("id:mobile-onboarding")).toBe(true);

  // Hardware back while auth overlay is open does not pop onboarding Step 2 underneath.
  await app.press("id:mock-webview-back");
  await app.waitFor("text:back=false");
  expect(app.shows("id:onboarding-detail")).toBe(true);

  // Closing the WebView keeps user on Tailscale step with open-link button; completing auth finishes onboarding.
  await app.press("id:tailscale-auth-close");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  await app.waitFor("id:connection-tailscale-open");
  expect(app.shows("id:mobile-onboarding")).toBe(true);

  await app.press("id:ctl-ts-online");
  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("text:revealing=true");
  expect(app.shows("text:done=true")).toBe(true);
});

test("finishing onboarding fades its content out before its background, so the workspace never shows through it (T77 (2))", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, clock: {} });
  await app.waitFor("id:onboarding-choose-tailscale");
  await app.press("id:onboarding-choose-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:tailscale-auth-sheet");
  await app.press("id:tailscale-auth-close");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  app.clock!.pause();
  await app.press("id:ctl-ts-online");
  let covered = false;
  for (let i = 0; i < 80 && app.shows("id:mobile-onboarding"); i++) {
    await app.clock!.runFor(16);
    if (!app.shows("id:mobile-onboarding")) break;
    const m = await readMotion(app);
    if (m.exitCover < 1) {
      covered = true;
      expect(m.exitShown).toBe(0);
    }
  }
  expect([covered, app.shows("id:mobile-onboarding")]).toEqual([true, false]);
});

test("MobileOnboarding completes immediately when Tailscale is already authenticated on sign-in", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", PHONE);

  await app.waitFor("id:onboarding-choose-tailscale");
  await app.press("id:ctl-mode-instant");
  await app.press("id:onboarding-choose-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");

  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  expect(app.shows("id:tailscale-auth-sheet")).toBe(false);
  await app.waitFor("text:revealing=true");
  expect(app.shows("text:done=true")).toBe(true);
  expect(app.shows("text:linked=1")).toBe(true);
  expect(app.shows("text:choice=tailscale")).toBe(true);
});

test("MobileOnboarding supports back button, predictive back, in-flight lock, and switching from Tailscale to Cloudflare", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", COMPACT_ANDROID);

  await app.waitFor("id:onboarding-choose-tailscale");
  // Step 1 does not swallow hardware back.
  await app.press("id:ctl-back-press");
  await app.waitFor("text:back=false");

  // Open Tailscale -> start sign-in -> close WebView -> go back via back button -> switch to Cloudflare.
  await app.press("id:onboarding-choose-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:tailscale-auth-sheet");
  await app.press("id:tailscale-auth-close");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));

  await app.press("id:onboarding-back");
  await app.waitUntil(() => !app.shows("id:onboarding-detail"));
  await app.waitFor("id:onboarding-choose-cloudflare");

  // Open Cloudflare -> test Android predictive back gesture -> returns to Step 1.
  await app.press("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-detail");
  await app.press("id:ctl-predictive-start");
  await app.press("id:ctl-predictive-end");
  await app.waitUntil(() => !app.shows("id:onboarding-detail"));
  await app.waitFor("text:back=true");

  // Re-open Cloudflare in slow-save mode -> hardware back is blocked while pairing is in flight.
  await app.press("id:ctl-mode-slow");
  await app.press("id:onboarding-choose-cloudflare");
  await app.waitFor("id:connection-url");
  await app.type("id:connection-url", "https://hub.example.com");
  await app.type("id:connection-code", "AB23-CD45");
  await app.press("id:connection-submit");
  await app.waitFor("text:Connecting");

  await app.press("id:ctl-back-press");
  await app.waitFor("text:back=true");
  expect(app.shows("id:onboarding-detail")).toBe(true);

  // Resolving in-flight Cloudflare pairing completes onboarding cleanly.
  await app.press("id:ctl-resolve-slow");
  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("text:revealing=true");
  expect(app.shows("text:done=true")).toBe(true);
});

test("Tailscale completing while a swipe-back spring is in flight still finishes onDone and unlocks main workspace", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, clock: {} });

  await app.waitFor("id:onboarding-choose-tailscale");
  await app.press("id:onboarding-choose-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:tailscale-auth-sheet");
  await app.press("id:tailscale-auth-close");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));

  // Pause clock, drag left edge past halfway and release so swipe-back spring is mid-flight, then finish Tailscale auth.
  app.clock!.pause();
  await app.dragAndHold("id:onboarding-edge", { x: 240 });
  expect((await readMotion(app)).detailX).toBeGreaterThan(180);
  await app.drop();
  await app.host.send("ts-online", true);
  // Advance past poll (40ms) and exit animation (560ms): onboarding must unmount and main workspace must be pressable.
  await app.clock!.runFor(80);
  await app.clock!.runFor(700);
  app.clock!.resume();

  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("text:done=true");
  await app.press("id:fixture-main-ping");
  await app.waitFor("text:pings=1");
});

test("normal-motion open lays the detail out over the whole screen at once and leaves the chosen row where it was", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, clock: {} });

  await app.waitFor("id:onboarding-choose-tailscale");
  const row = app.layout("id:onboarding-choose-tailscale")!;
  app.clock!.pause();
  await app.press("id:onboarding-choose-tailscale");
  await app.clock!.runFor(40);

  const detail = app.layout("id:onboarding-detail")!;
  expect([detail.x, detail.width, detail.height]).toEqual([0, PHONE.width, PHONE.height]);
  const still = app.layout("id:onboarding-choose-tailscale")!;
  expect([still.x, still.y, still.width, still.height]).toEqual([row.x, row.y, row.width, row.height]);

  await app.clock!.runFor(600);
  expect(app.viewStyle("id:onboarding-detail")!.opacity).toBe(1);
  app.clock!.resume();
  await app.waitFor("id:connection-tailscale-signin");
});

test("reduced-motion binds swipe fade to detail opacity, blocks closing-window input, and completes full cross-fade cleanly", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, reducedMotion: true, clock: {} });

  await app.waitFor("id:onboarding-choose-cloudflare");
  await app.press("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-detail");
  await app.waitFor("id:connection-url");
  await app.type("id:connection-url", "https://hub.example.com");
  await app.type("id:connection-code", "AB23-CD45");

  // Short left-edge drag under reduced motion fades detail out BEFORE snapping x back to 0.
  app.clock!.pause();
  await app.dragAndHold("id:onboarding-edge", { x: 50 });
  const held = await readMotion(app);
  expect(held.detailX).toBeGreaterThan(20);
  await app.drop();
  await app.clock!.runFor(35);
  const midStay = await readMotion(app);
  expect(midStay.detailShown).toBeLessThan(0.9);
  expect(midStay.detailX).toBeGreaterThan(20);
  await app.clock!.runFor(220);
  const afterStay = await readMotion(app);
  expect(afterStay.detailX).toBe(0);
  expect(afterStay.detailShown).toBe(1);

  // Back button starts 75ms fade-out: neither left-edge drag nor Connect press can hijack close or race in-flight pairing.
  await app.press("id:onboarding-back");
  await app.clock!.runFor(30);
  const midClose = await readMotion(app);
  expect(midClose.detailShown).toBeLessThan(0.9);
  await app.dragAndHold("id:onboarding-edge", { x: 40 });
  expect((await readMotion(app)).detailX).toBe(0);
  await app.drop();
  await app.press("id:connection-submit").catch(() => {});
  await app.clock!.runFor(220);
  app.clock!.resume();

  await app.waitUntil(() => !app.shows("id:onboarding-detail"));
  await app.waitFor("id:onboarding-choose-cloudflare");
  expect(app.shows("text:choice=none")).toBe(true);

  // Re-open Cloudflare and verify long swipe-back fades detail out before unmounting and back still works.
  await app.press("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-detail");
  app.clock!.pause();
  await app.dragAndHold("id:onboarding-edge", { x: 240 });
  expect((await readMotion(app)).detailX).toBeGreaterThan(180);
  await app.drop();
  await app.clock!.runFor(35);
  const midPop = await readMotion(app);
  expect(app.shows("id:onboarding-detail")).toBe(true);
  expect(midPop.detailShown).toBeLessThan(0.9);
  await app.clock!.runFor(220);
  app.clock!.resume();

  await app.waitUntil(() => !app.shows("id:onboarding-detail"));
  await app.waitFor("id:onboarding-choose-tailscale");

  // Complete via Tailscale instant sign-in under reduced motion.
  await app.press("id:ctl-mode-instant");
  await app.press("id:onboarding-choose-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");
  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("text:revealing=true");
  expect(app.shows("text:done=true")).toBe(true);
});

test("MobileOnboarding shrinks Scroll above 312pt soft keyboard on compact 320x640 phone so Cloudflare form stays reachable", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", COMPACT_ANDROID);

  await app.waitFor("id:onboarding-choose-cloudflare");
  await app.press("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-scroll");
  await app.waitFor("id:connection-submit");

  // Inject real 312pt soft keyboard on 320x640 phone (leaves 328pt above keyboard).
  await app.host.send("keyboard", 312);
  await app.waitUntil(() => {
    const box = app.layout("id:onboarding-scroll");
    return box !== null && box.y + box.height <= COMPACT_ANDROID.height - 312;
  });

  const backBox = app.layout("id:onboarding-back")!;
  const titleBox = app.layout("id:onboarding-detail-title")!;
  const scrollBox = app.layout("id:onboarding-scroll")!;
  expect(backBox.y).toBeGreaterThanOrEqual(COMPACT_ANDROID.safeArea.top);
  expect(titleBox.y).toBeGreaterThanOrEqual(backBox.y + backBox.height);
  expect(scrollBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
  expect(scrollBox.y + scrollBox.height).toBeLessThanOrEqual(COMPACT_ANDROID.height - 312);
  expect(scrollBox.height).toBeGreaterThan(100);

  // User can fill URL and code and submit while the 312pt soft keyboard remains open.
  await app.type("id:connection-url", "https://hub.example.com");
  await app.type("id:connection-code", "AB23-CD45");
  await app.drag("id:onboarding-scroll", { y: -120 });
  await app.press("id:connection-submit");
  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("text:done=true");
});

test("Tailscale storage io error stays in onboarding, closes WebView to show error, and completes once storage recovers", async () => {
  const app = await open("./MobileOnboarding.fixture.tsx", PHONE);

  await app.waitFor("id:onboarding-choose-tailscale");
  await app.press("id:onboarding-choose-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:tailscale-auth-sheet");

  // Storage fails when Tailscale reaches online: WebView closes to expose error and onboarding does not finish.
  await app.host.send("storage-fail", true);
  await app.host.send("ts-online", true);
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  await app.waitFor("text:Request failed: save mobile link failed: disk full");
  expect(app.shows("id:mobile-onboarding")).toBe(true);
  expect(app.shows("text:done=false")).toBe(true);

  // Storage recovers: next poll succeeds and transitions cleanly out of onboarding.
  await app.host.send("storage-fail", false);
  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("text:done=true");
});

test("swipe-back blocks Connect during drag and pop exit (normal & reduced motion), while stay spring-back remains re-grabbable", async () => {
  // Normal motion: mid-drag blocks Connect, stay spring-back can be re-grabbed 1:1, and pop exit blocks Connect.
  const normal = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, clock: {} });
  await normal.waitFor("id:onboarding-choose-cloudflare");
  await normal.press("id:ctl-mode-slow");
  await normal.press("id:onboarding-choose-cloudflare");
  await normal.waitFor("id:connection-url");
  await normal.type("id:connection-url", "https://hub.example.com");
  await normal.type("id:connection-code", "AB23-CD45");

  normal.clock!.pause();
  await normal.dragAndHold("id:onboarding-edge", { x: 80 });
  expect((await readMotion(normal)).detailX).toBeGreaterThan(50);
  // Pressing Connect while dragging is blocked and cannot strand the sheet mid-screen.
  await normal.press("id:connection-submit").catch(() => {});
  expect(normal.shows("text:choice=none")).toBe(true);
  await normal.drop();
  // During stay spring-back, grabbing left edge again intercepts 1:1.
  await normal.clock!.runFor(30);
  await normal.dragAndHold("id:onboarding-edge", { x: 140 });
  expect((await readMotion(normal)).detailX).toBeGreaterThan(90);
  await normal.drop();
  await normal.clock!.runFor(1500);
  expect((await readMotion(normal)).detailX).toBe(0);

  // Drag past halfway (pop) -> release -> pressing Connect during spring exit is blocked and never calls setLink.
  await normal.dragAndHold("id:onboarding-edge", { x: 240 });
  await normal.drop();
  await normal.clock!.runFor(30);
  await normal.press("id:connection-submit").catch(() => {});
  await normal.clock!.runFor(700);
  normal.clock!.resume();

  await normal.waitUntil(() => !normal.shows("id:onboarding-detail"));
  expect(normal.shows("text:choice=none")).toBe(true);

  // Reduced motion: drag past halfway -> release -> pressing Connect during 75ms fade-out is blocked.
  const reduced = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, reducedMotion: true, clock: {} });
  await reduced.waitFor("id:onboarding-choose-cloudflare");
  await reduced.press("id:ctl-mode-slow");
  await reduced.press("id:onboarding-choose-cloudflare");
  await reduced.waitFor("id:connection-url");
  await reduced.type("id:connection-url", "https://hub.example.com");
  await reduced.type("id:connection-code", "AB23-CD45");

  reduced.clock!.pause();
  await reduced.dragAndHold("id:onboarding-edge", { x: 240 });
  await reduced.drop();
  await reduced.clock!.runFor(30);
  await reduced.press("id:connection-submit").catch(() => {});
  await reduced.clock!.runFor(220);
  reduced.clock!.resume();

  await reduced.waitUntil(() => !reduced.shows("id:onboarding-detail"));
  expect(reduced.shows("text:choice=none")).toBe(true);
});
