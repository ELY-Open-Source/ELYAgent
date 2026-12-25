import { expect, open, test } from "nsh/test";

test("a wide row keeps the dock beside the thread; a narrow one folds the sidebar away for it, and with the sidebar brought back lays it over the thread below the header, the toggle still pressable", async () => {
  const wide = await open("./DesktopLayout.fixture.tsx", { width: 1200, height: 600, platform: "windows" });
  expect(wide.shows("id:panel-toggle >> id:glyph-panel-right")).toBe(true);
  await wide.press("id:panel-toggle");
  await wide.waitFor("id:dock-panel");
  const row = wide.layout("id:thread-row")!;
  expect(wide.layout("id:dock-panel")!.width).toBe(420);
  expect(wide.layout("id:flow")!.width).toBe(row.width - 420);

  const narrow = await open("./DesktopLayout.fixture.tsx", { width: 720, height: 600, platform: "windows" });
  await narrow.press("id:panel-toggle");
  await narrow.waitFor("id:dock-panel");
  await narrow.waitUntil(() => !narrow.shows("id:sidebar") && narrow.layout("id:flow")!.width === 400 && narrow.layout("id:dock-panel")!.width === 320);
  await narrow.press("id:sidebar-toggle");
  await narrow.waitUntil(() => narrow.shows("id:sidebar") && narrow.layout("id:dock-panel")!.width === 240);
  const thread = narrow.layout("id:thread-row")!;
  const header = narrow.layout("id:header")!;
  const dock = narrow.layout("id:dock-panel")!;
  expect(thread.width).toBeLessThan(640);
  expect(narrow.layout("id:flow")!.width).toBe(thread.width);
  expect([dock.width, dock.y, dock.x + dock.width]).toEqual([240, header.y + header.height, thread.x + thread.width]);
  await narrow.press("id:panel-toggle");
  await narrow.waitUntil(() => !narrow.shows("id:dock-panel"));
});

test("two settings pages asked for while the sessions fade out open the second", async () => {
  const app = await open("./DesktopLayout.fixture.tsx", { width: 1200, height: 600, platform: "windows" });
  await app.waitFor("id:tree");
  await app.host.send("pages", ["connection", "general"]);
  await app.waitUntil(() => app.count("id:tree") === 0);
  expect(app.texts()).toContain("tab:general");
});

for (const height of [520, 420, 340]) {
  test(`a 900x${height} window gives the queue and the attachments each a whole row or folds them to a count, and the conversation keeps 120 pt (T84 (1))`, async () => {
    const app = await open("./DesktopLayout.fixture.tsx", { width: 900, height, platform: "windows" });
    await app.host.send("real-composer");
    await app.waitFor("id:composer-input");
    await app.host.send("chips");
    await app.type("id:composer-input", Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n"));
    await app.wait(60);
    const header = app.layout("id:header")!;
    expect(app.layout("id:flow")!.height).toBeGreaterThanOrEqual(120);
    const chips = app.layout("id:composer-attachments");
    if (chips) expect([chips.height >= 32, chips.y + chips.height <= app.layout("id:composer-input")!.y]).toEqual([true, true]);
    else expect(app.accessibility("id:composer-attachments-count")?.label).toBe("2 attached");
    if (!app.shows("id:queue")) expect(app.accessibility("id:composer-queue-count")?.label).toBe("Queued (10)");
    if (height === 420) expect([app.shows("id:queue"), app.shows("id:composer-attachments")]).toEqual([true, false]);
    const ids = ["composer-send", "composer-stop", "composer-error", "composer-input", ...(chips ? [] : ["composer-attachments-count"]), ...(app.shows("id:queue") ? [] : ["composer-queue-count"])];
    for (const id of ids) {
      const box = app.layout(`id:${id}`)!;
      expect([id, box.clipped, box.y >= header.y + header.height + 120, box.y + box.height <= height]).toEqual([id, false, true, true]);
    }
  });
}

test("on a 900x520 window ten queued messages, ten input lines and an error leave 120 pt of conversation under the header and Send and Stop in the window (T84 (1))", async () => {
  const app = await open("./DesktopLayout.fixture.tsx", { width: 900, height: 520, platform: "windows" });
  await app.host.send("real-composer");
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n"));
  await app.wait(60);
  const header = app.layout("id:header")!;
  expect(app.layout("id:flow")!.height).toBeGreaterThanOrEqual(120);
  expect(app.layout("id:queue")!.y).toBeGreaterThanOrEqual(header.y + header.height + 120);
  for (const id of ["composer-send", "composer-stop", "composer-error"]) {
    const box = app.layout(`id:${id}`)!;
    expect([id, box.clipped]).toEqual([id, false]);
    expect(box.y + box.height).toBeLessThanOrEqual(520);
  }
});

test("T139a T124⑤: in a 720x480 window a queued message being edited, the @ menu and a two-line error together still leave 120 pt of conversation and Send in the window", async () => {
  const app = await open("./DesktopLayout.fixture.tsx", { width: 720, height: 480, platform: "windows" });
  await app.host.send("real-composer");
  await app.host.send("two-line-error");
  await app.waitFor("id:queue-edit:q0");
  await app.press("id:queue-edit:q0");
  await app.waitFor("id:queue-input:q0");
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:src/m0.rs");
  await app.wait(60);
  const header = app.layout("id:header")!;
  expect(app.layout("id:flow")!.height).toBeGreaterThanOrEqual(120);
  for (const id of ["composer-send", "composer-stop", "composer-error", "composer-input", "queue-input:q0", "suggest:src/m0.rs"]) {
    const box = app.layout(`id:${id}`)!;
    expect([id, box.y >= header.y + header.height + 120, box.y + box.height <= 480]).toEqual([id, true, true]);
  }
});

test("T135a resize: the sidebar starts 280 wide, a drag at its right edge or the arrow keys on its grip resize it within 220 to 420, and a double click puts it back", async () => {
  const app = await open("./DesktopLayout.fixture.tsx", { width: 1200, height: 600, platform: "windows" });
  await app.waitFor("id:tree");
  const width = () => app.layout("id:sidebar")!.width;
  expect(width()).toBe(280);
  expect(app.accessibility("id:sidebar-resize")!.label).toBe("Resize sidebar");
  await app.drag("id:sidebar-resize", { x: 60 });
  await app.waitUntil(() => width() === 340);
  await app.drag("id:sidebar-resize", { x: 400 });
  await app.waitUntil(() => width() === 420);
  await app.drag("id:sidebar-resize", { x: -600 });
  await app.waitUntil(() => width() === 220);
  expect(app.viewStyle("id:sidebar-resize-guide")!.effectiveOpacity).toBe(0);
  const rest = app.viewStyle("id:sidebar-resize")!.backgroundColor;
  for (let i = 0; i < 40 && app.viewStyle("id:sidebar-resize")!.backgroundColor === rest; i++) await app.keyboard.press("tab");
  await app.keyboard.press("right");
  await app.waitUntil(() => width() === 240);
  await app.keyboard.press("left");
  await app.keyboard.press("left");
  await app.waitUntil(() => width() === 220);
  await app.press("id:sidebar-resize");
  expect(width()).toBe(220);
  await app.press("id:sidebar-resize");
  await app.waitUntil(() => width() === 280);

  const small = await open("./DesktopLayout.fixture.tsx", { width: 720, height: 480, platform: "windows" });
  await small.waitFor("id:tree");
  await small.drag("id:sidebar-resize", { x: 400 });
  await small.waitUntil(() => small.layout("id:sidebar")!.width === 320);
  expect(small.layout("id:thread")!.width).toBeGreaterThanOrEqual(400);
});

test("T207: in a 720x480 window, where the pickers take two lines,, an edited queued message, the @ menu and a two-line error still leave 120 pt of conversation: the pickers go onto one", async () => {
  const app = await open("./DesktopLayout.fixture.tsx", { width: 720, height: 480, platform: "windows" });
  await app.host.send("full-row");
  await app.host.send("real-composer");
  await app.waitUntil(() => app.layout("id:composer-controls")?.height === 64);
  await app.host.send("two-line-error");
  await app.waitFor("id:queue-edit:q0");
  await app.press("id:queue-edit:q0");
  await app.waitFor("id:queue-input:q0");
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:src/m0.rs");
  await app.wait(60);
  const two = app.layout("id:composer-controls")!;
  expect(two.height).toBe(32);
  expect(app.layout("id:flow")!.height).toBeGreaterThanOrEqual(120);
});

test("T224: the sidebar's key and the panel give and take its room in one layout each; Settings shows its pages in it even when it is folded away, and the choice outlives the app", async () => {
  const app = await open("./DesktopLayout.fixture.tsx", { width: 1200, height: 600, platform: "windows", clock: {} });
  const row = () => app.layout("id:thread-row")!.width;
  const widths = async () => {
    await app.host.send("widths");
    await app.clock!.runFor(20);
    return app.accessibility("id:widths")!.label;
  };
  await app.waitFor("id:sidebar");
  expect(app.accessibility("id:sidebar-toggle")!.label).toBe("Toggle sidebar");
  expect(app.shows("id:sidebar-toggle >> id:glyph-panel-left")).toBe(true);
  await app.clock!.runFor(400);
  await widths();
  expect(row()).toBe(920);

  await app.press("id:sidebar-toggle");
  await app.clock!.runFor(400);
  expect([row(), app.shows("id:sidebar"), await widths()]).toEqual([1200, false, "1200"]);
  await app.press("id:sidebar-toggle");
  await app.clock!.runFor(400);
  expect([row(), app.viewStyle("id:sidebar")!.opacity, await widths()]).toEqual([920, 1, "920"]);

  await app.press("id:sidebar-toggle");
  await app.clock!.runFor(400);
  await app.host.send("pages", ["general"]);
  await app.clock!.runFor(600);
  expect([app.shows("id:sidebar"), app.enabled("id:sidebar-toggle")]).toEqual([true, false]);
  await app.host.send("settings-close");
  await app.clock!.runFor(600);
  expect([app.shows("id:sidebar"), row(), app.enabled("id:sidebar-toggle")]).toEqual([false, 1200, true]);

  // Between 860 and what all three want, the sidebar narrows so that the panel stays beside the thread.
  const tight = await open("./DesktopLayout.fixture.tsx", { width: 900, height: 600, platform: "windows" });
  await tight.press("id:panel-toggle");
  await tight.waitFor("id:dock-panel");
  await tight.waitUntil(() => tight.layout("id:sidebar")!.width === 260);
  expect([tight.layout("id:flow")!.width, tight.layout("id:dock-panel")!.width]).toEqual([400, 240]);

  const again = await open("./DesktopLayout.fixture.tsx", { width: 1200, height: 600, platform: "windows", storage: { "settings.sidebar.shown": "off" }, clock: {} });
  await again.host.send("restore");
  await again.clock!.runFor(400);
  expect([again.shows("id:sidebar"), again.layout("id:thread-row")!.width]).toEqual([false, 1200]);
});
