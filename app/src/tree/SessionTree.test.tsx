import { expect, open, test, type App, type LayoutTreeNode } from "nsh/test";

const SIZE = { width: 960, height: 640, platform: "windows" } as const;
const PAY = "folder:local:/work/pay";
const TOOLS = "folder:local:/work/tools";
const PLAY = "folder:local:/play/pay";

test("sessions sit under their folders, newest first; same-named folders show their parent; a row ends in how long ago it was active", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");

  expect(app.accessibility(`id:${PAY}:toggle`)!.label).toBe("work/pay");
  expect(app.accessibility(`id:${TOOLS}:toggle`)!.label).toBe("tools");
  expect(app.accessibility(`id:${PLAY}:toggle`)!.label).toBe("play/pay");
  expect(app.shows("id:machine:local")).toBe(false);

  // Rows are 28 high with 8 above a later folder: the highlight's geometry is this layout.
  const top = app.layout("id:session-rows")!.y;
  const order = [PAY, "session:local:swarm", "session:local:older", TOOLS, "session:local:done-goal-off", PLAY, "session:local:dup"];
  expect(order.map((id) => app.layout(`id:${id}`)!.y - top)).toEqual([0, 28, 56, 92, 120, 156, 184]);
  expect(order.map((id) => app.layout(`id:${id}`)!.height)).toEqual([28, 28, 28, 28, 28, 28, 28]);

  expect(app.accessibility("id:session:local:swarm")!.label).toBe("Waiting, 123456789012345678901234567890, now");
  expect(app.accessibility("id:session:local:older")!.label).toBe("Waiting, Login timeout fix, now");
  expect(app.accessibility("id:session:local:done-goal-off")!.label).toBe("Done, Upgrade toolchain, 3h");
  expect(app.accessibility("id:session:local:dup")!.label).toBe("Waiting, Pay sandbox, 2d");
  expect(app.layout("id:sidebar")!.width).toBe(280);
});

test("A104: New session is a plain row like Automations': its icon and label start where theirs do, in the text's color", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.host.send("chrome");
  await app.waitFor("id:automations-icon");
  expect(app.layout("id:new-session-icon")!.x).toBe(app.layout("id:automations-icon")!.x);
  expect(app.layout("id:new-session-label")!.x).toBe(app.layout("id:automations >> text:Automations")!.x);
  expect(app.spanStyle("text:New session").color).toBe(app.spanStyle("id:automations >> text:Automations").color);
  expect(app.viewStyle("id:new-session")!.backgroundColor ?? null).toBeNull();
});

test("Workers show under the selected session only, and a press on one opens its thread", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  expect(app.shows("id:worker:local:swarm:advisor")).toBe(false);

  await app.press("id:session:local:swarm");
  await app.waitFor("text:local:swarm:main");
  await app.waitFor("id:worker:local:swarm:reviewer");
  expect(app.accessibility("id:session:local:swarm")!.selected).toBe(true);
  const swarm = app.layout("id:session:local:swarm")!.y;
  expect(app.layout("id:worker:local:swarm:advisor")!.y).toBe(swarm + 28);
  expect(app.layout("id:worker:local:swarm:reviewer")!.y).toBe(swarm + 56);
  expect(app.layout("id:session:local:older")!.y).toBe(swarm + 84);

  await app.press("id:worker:local:swarm:reviewer");
  await app.waitFor("text:local:swarm:reviewer");
  expect(app.accessibility("id:worker:local:swarm:reviewer")!.selected).toBe(true);

  await app.press("id:session:local:older");
  await app.waitFor("text:local:older:main");
  await app.waitUntil(() => !app.shows("id:worker:local:swarm:advisor"));

  await app.press("id:new-session");
  await app.waitFor("text:new:1:none");
});

test("a folder collapses and expands from its row and keeps the selection inside it", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  await app.press("id:session:local:swarm");
  await app.waitFor("id:worker:local:swarm:advisor");

  await app.press(`id:${PAY}:toggle`);
  await app.waitUntil(() => !app.shows("id:session:local:swarm") && !app.shows("id:worker:local:swarm:advisor") && !app.shows("id:session:local:older"));
  expect(app.accessibility(`id:${PAY}:toggle`)!.expanded).toBe(false);
  expect(app.shows("text:local:swarm:main")).toBe(true);
  expect(app.layout(`id:${TOOLS}`)!.y - app.layout("id:session-rows")!.y).toBe(36);

  await app.press(`id:${PAY}:toggle`);
  await app.waitFor("id:worker:local:swarm:reviewer");
  expect(app.accessibility(`id:${PAY}:toggle`)!.expanded).toBe(true);
  expect(app.accessibility("id:session:local:swarm")!.selected).toBe(true);
});

test("rows a change takes out leave at once and the rest close up in the same frame, so no two rows ever share a place", async () => {
  for (const reducedMotion of [false, true]) {
    const app = await open("./SessionTree.fixture.tsx", { ...SIZE, clock: {}, reducedMotion, storage: { scenario: "single" } });
    await app.waitFor("id:session:local:swarm");
    const top = app.layout("id:session-rows")!.y;
    app.clock!.pause();
    await app.press(`id:${PAY}:toggle`);
    expect(app.shows("id:session:local:swarm")).toBe(false);
    expect(app.shows("id:session:local:older")).toBe(false);
    expect(app.layout(`id:${TOOLS}`)!.y - top).toBe(36);
  }
});

test("Search turns into a field in place and takes the top; matches by title in any case close up while the rest leave at once; Escape brings it all back and returns the focus", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, clock: {}, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  const head = app.layout("id:new-session")!.y;
  const rowsTop = app.layout("id:session-rows")!.y;
  expect(app.layout("id:search")!.y).toBe(head + 32);
  expect(app.accessibility("id:search")!.role).toBe("button");

  await app.press("id:search");
  await app.waitFor("id:search-input");
  expect(app.layout("id:search")!.y).toBe(head);
  expect(app.layout("id:session-rows")!.y).toBe(rowsTop - 32);
  expect(app.accessibility("id:new-session")).toBeNull();
  expect(app.accessibility("id:search-input")!.label).toBe("Search");

  const top = app.layout("id:session-rows")!.y;
  app.clock!.pause();
  await app.type("id:search-input", "SAND");
  expect(app.layout(`id:${PLAY}`)!.y - top).toBe(0);
  expect(app.layout("id:session:local:dup")!.y - top).toBe(28);
  expect(app.shows("id:session:local:older")).toBe(false);
  expect(app.shows(`id:${TOOLS}`)).toBe(false);
  expect(app.shows(`id:${PAY}`)).toBe(false);
  app.clock!.resume();

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
  expect(app.layout("id:search")!.y).toBe(head + 32);
  await app.waitFor("id:session:local:older");
  expect(app.layout("id:session:local:older")!.y - rowsTop).toBe(56);
  expect(app.accessibility("id:new-session")!.label).toBe("New session");
  await app.keyboard.press("enter");
  await app.waitFor("id:search-input");
});

test("a search left empty goes back when the field loses the focus; one with text stays, and folders folded before show their matches until it ends", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  await app.press("id:search");
  await app.waitFor("id:search-input");
  await app.press("id:session:local:older");
  await app.waitFor("text:local:older:main");
  await app.waitUntil(() => !app.shows("id:search-input"));
  expect(app.accessibility("id:new-session")!.label).toBe("New session");

  await app.press(`id:${PLAY}:toggle`);
  await app.waitUntil(() => !app.shows("id:session:local:dup"));
  await app.press("id:search");
  await app.type("id:search-input", "sand");
  await app.waitFor("id:session:local:dup");
  expect(app.accessibility(`id:${PLAY}:toggle`)!.expanded).toBe(true);
  await app.press("id:session:local:dup");
  await app.waitFor("text:local:dup:main");
  expect(app.shows("id:search-input")).toBe(true);
  await app.waitUntil(() => !app.shows("id:session:local:older"));

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
  await app.waitFor("id:session:local:older");
  expect(app.accessibility(`id:${PLAY}:toggle`)!.expanded).toBe(false);
  await app.waitUntil(() => !app.shows("id:session:local:dup"));
});

test("Escape closes the newest open layer from any text field: the docked panel opened over the search first, then the search, which returns the focus to its row", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  await app.press("id:search");
  await app.type("id:search-input", "sand");
  await app.waitUntil(() => !app.shows("id:session:local:older"));
  await app.press("id:panel-toggle");
  await app.waitUntil(() => app.shows("id:dock-panel"));

  // Typing puts the focus back in the search field.
  await app.type("id:search-input", "b");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:dock-panel"));
  expect(app.shows("id:search-input")).toBe(true);
  expect(app.shows("id:session:local:dup")).toBe(true);

  await app.type("id:note", "n");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
  await app.waitFor("id:session:local:older");
  await app.keyboard.press("enter");
  await app.waitFor("id:search-input");
});

test("Settings opened over the search takes Escape until it closes: a text field outside the search keeps it, the search's own field still closes the search", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  await app.press("id:search");
  await app.type("id:search-input", "sand");
  await app.press("id:open-settings");
  await app.waitFor("text:settings:true");

  await app.type("id:note", "n");
  await app.keyboard.press("escape");
  expect(app.shows("id:search-input")).toBe(true);
  expect(app.shows("text:settings:true")).toBe(true);

  await app.type("id:search-input", "b");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
  expect(app.shows("text:settings:true")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("text:settings:false");
});

type Layer = "settings" | "panel" | "search";
/** Every order the three layers can open in, oldest first: Settings locks the sidebar, so the search opens only before it. */
const ORDERS: Layer[][] = [
  ["panel", "search", "settings"],
  ["search", "settings", "panel"],
  ["search", "panel", "settings"],
];

/** The fixture with Settings, the docked panel and a search for "san" opened in `order`. */
async function layered(order: Layer[]) {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  for (const layer of order) {
    if (layer === "settings") {
      await app.press("id:open-settings");
      await app.waitFor("text:settings:true");
    } else if (layer === "panel") {
      await app.press("id:panel-toggle");
      await app.waitUntil(() => app.shows("id:dock-panel"));
    } else {
      await app.press("id:search");
      await app.type("id:search-input", "san");
      await app.waitUntil(() => !app.shows("id:session:local:older"));
    }
  }
  return app;
}

const opened = (app: App) => ({
  settings: app.shows("text:settings:true"),
  panel: app.shows("id:dock-panel"),
  search: app.shows("id:search-input"),
});

/** Escape closes `layer` and nothing else, or nothing when `layer` is null. */
async function escapes(app: App, layer: Layer | null, order: Layer[]) {
  await app.keyboard.press("escape");
  if (layer) await app.waitUntil(() => !opened(app)[layer]);
  await app.wait(400);
  expect({ order, ...opened(app) }).toEqual({ order, settings: layer !== "settings", panel: layer !== "panel", search: layer !== "search" });
}

test("out of a text field Escape closes the newest of Settings, the docked panel and the search, whatever order they opened in", async () => {
  for (const order of ORDERS) {
    const app = await layered(order);
    await escapes(app, order[2], order);
  }
});

test("from the search field Escape closes the newest layer, and the search under a Settings opened after it", async () => {
  const closes: Layer[] = ["search", "panel", "search"];
  for (const [i, order] of ORDERS.entries()) {
    const app = await layered(order);
    await app.type("id:search-input", "d");
    await escapes(app, closes[i], order);
  }
});

test("from another text field Escape closes the newest layer above Settings; with none, it leaves the field and the next Escape closes Settings", async () => {
  const closes: (Layer | null)[] = [null, "panel", null];
  for (const [i, order] of ORDERS.entries()) {
    const app = await layered(order);
    await app.type("id:note", "n");
    await escapes(app, closes[i], order);
    if (!closes[i]) await escapes(app, "settings", order);
  }
});

test("Settings closed in between leaves the others in the order they opened in", async () => {
  const first = await layered(["search", "settings", "panel"]);
  await first.press("id:open-settings");
  await first.waitFor("text:settings:false");
  await first.keyboard.press("escape");
  await first.waitUntil(() => !first.shows("id:dock-panel"));
  expect(first.shows("id:search-input")).toBe(true);
  await first.keyboard.press("escape");
  await first.waitUntil(() => !first.shows("id:search-input"));

  const second = await layered(["search", "panel", "settings"]);
  await second.press("id:open-settings");
  await second.waitFor("text:settings:false");
  await second.keyboard.press("escape");
  await second.waitUntil(() => !second.shows("id:dock-panel"));
  expect(second.shows("id:search-input")).toBe(true);
  await second.keyboard.press("escape");
  await second.waitUntil(() => !second.shows("id:search-input"));
});

test("an open Settings locks the sidebar: the search does not open, no row or folder answers and the list takes no command, until it closes", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  await app.press("id:open-settings");
  await app.waitFor("text:settings:true");
  for (const id of ["id:search", "id:new-session", "id:session:local:dup", `id:${PLAY}:toggle`]) await app.press(id).catch(() => undefined);
  await app.host.send("ctl-search");
  await app.wait(400);
  expect([app.shows("id:search-input"), app.shows("text:new:0:none"), app.shows("text:none")]).toEqual([false, true, true]);

  await app.press("id:open-settings");
  await app.waitFor("text:settings:false");
  expect(app.accessibility(`id:${PLAY}:toggle`)!.expanded).toBe(true);
  await app.press("id:search");
  await app.waitFor("id:search-input");
});

test("a folder's ＋ shows on hover or keyboard focus and starts a session in that folder", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  expect(app.viewStyle(`id:${TOOLS}:new`)!.opacity).toBe(0);
  expect(app.accessibility(`id:${TOOLS}:new`)!.label).toBe("New session in tools");

  await app.hover(`id:${TOOLS}`);
  await app.waitUntil(() => app.viewStyle(`id:${TOOLS}:new`)!.opacity === 1);
  await app.press(`id:${TOOLS}:new`);
  await app.waitFor("text:new:1:local:/work/tools");
  expect(app.accessibility(`id:${TOOLS}:toggle`)!.expanded).toBe(true);

  await app.hover("id:sel");
  await app.waitUntil(() => app.viewStyle(`id:${TOOLS}:new`)!.opacity === 0);
  expect(app.viewStyle(`id:${PAY}:new`)!.opacity).toBe(0);
  // New session, Search, the grouping key, then the first folder.
  for (let i = 0; i < 4; i++) await app.keyboard.press("tab");
  await app.waitUntil(() => app.viewStyle(`id:${PAY}:new`)!.opacity === 1);
  expect(app.viewStyle(`id:${TOOLS}:new`)!.opacity).toBe(0);
});

test("with more machines each has a header in directory order; an offline machine's section is dimmed and does nothing", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "multi" } });
  await app.waitFor("id:session:mac:a");

  expect(app.accessibility("id:machine:mac")!.label).toBe("Mac-M4");
  expect(app.accessibility("id:machine:linux")!.label).toBe("Omarchy, Offline");
  expect(app.layout("id:machine:mac")!.y).toBeLessThan(app.layout("id:session:mac:a")!.y);
  expect(app.layout("id:session:mac:a")!.y).toBeLessThan(app.layout("id:machine:linux")!.y);
  expect(app.layout("id:machine:linux")!.y).toBeLessThan(app.layout("id:session:linux:b")!.y);

  for (const id of ["machine:linux", "folder:linux:/home/dev/csv", "session:linux:b"]) {
    expect(app.viewStyle(`id:${id}`)!.effectiveOpacity).toBeLessThan(0.6);
  }
  expect(app.viewStyle("id:session:mac:a")!.effectiveOpacity).toBe(1);
  expect(app.accessibility("id:session:linux:b")!.disabled).toBe(true);
  await expect(app.press("id:session:linux:b")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:folder:linux:/home/dev/csv:toggle")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:folder:linux:/home/dev/csv:new")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("text:none")).toBe(true);

  await app.press("id:session:mac:a");
  await app.press("id:worker:mac:a:reviewer");
  await app.waitFor("text:mac:a:reviewer");
  await app.press("id:new-session");
  await app.waitFor("text:new:1:none");
});

test("New session is disabled when every machine is offline; Settings sits at the bottom and shows when it is open", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "all-offline" } });
  await app.waitFor("id:session:linux:off");
  await expect(app.press("id:new-session")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("text:new:0:none")).toBe(true);

  const sidebar = app.layout("id:sidebar")!;
  const settings = app.layout("id:open-settings")!;
  expect(settings.y + settings.height).toBe(sidebar.y + sidebar.height - 16);
  await app.press("id:open-settings");
  await app.waitFor("text:settings:true");
  expect(app.accessibility("id:open-settings")!.selected).toBe(true);
});

test("a row with the keyboard focus keeps it while another session's activity moves above it", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  // New session, Search, the grouping key, the folder, its ＋, then the first session.
  for (let i = 0; i < 6; i++) await app.keyboard.press("tab");
  await app.host.send("bump");
  await app.waitUntil(() => app.layout("id:session:local:older")!.y < app.layout("id:session:local:swarm")!.y);
  await app.keyboard.press("enter");
  await app.waitFor("text:local:swarm:main");
});

test("how long ago a session was active moves on every minute", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, clock: {}, storage: { scenario: "single" } });
  const older = () => app.accessibility("id:session:local:older")?.label ?? "";
  await app.waitUntil(() => older() === "Waiting, Login timeout fix, now");
  await app.clock!.runFor(60_000);
  await app.waitUntil(() => older() === "Waiting, Login timeout fix, 1m");
  expect(app.accessibility("id:session:local:done-goal-off")!.label).toBe("Done, Upgrade toolchain, 3h");
  await app.clock!.fastForward(59 * 60_000);
  await app.waitUntil(() => older() === "Waiting, Login timeout fix, 1h");
});

test("desktop session row reveals delete on hover or keyboard focus, confirms deletion via dialog, surfaces failures, and scopes Escape over search", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:older");
  expect(app.viewStyle("id:session-delete:local:older")!.opacity).toBe(0);
  expect(app.viewStyle("id:trail:local:older")!.opacity).toBe(1);

  // Hover swaps trailing timestamp with delete icon without colliding with the title.
  await app.hover("id:session:local:older");
  await app.waitUntil(() => app.viewStyle("id:session-delete:local:older")!.opacity === 1);
  expect(app.viewStyle("id:trail:local:older")!.opacity).toBe(0);
  const titleBox = app.layout("id:title:local:older")!;
  const trashBox = app.layout("id:session-delete:local:older")!;
  expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(trashBox.x);

  // Leave hides delete again.
  await app.hover("id:sel");
  await app.waitUntil(() => app.viewStyle("id:session-delete:local:older")!.opacity === 0);
  expect(app.viewStyle("id:trail:local:older")!.opacity).toBe(1);

  // Keyboard Tab onto the first session reveals delete; next Tab + Enter opens modal with Cancel focused.
  for (let i = 0; i < 6; i++) await app.keyboard.press("tab");
  await app.waitUntil(() => app.viewStyle("id:session-delete:local:swarm")!.opacity === 1);
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor("id:delete-session-dialog");
  expect(app.shows("id:delete-session-dialog >> text:123456789012345678901234567890")).toBe(true);
  // Pressing Enter immediately hits the focused Cancel button without deleting.
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:delete-session-dialog"));
  expect(app.shows("id:session:local:swarm")).toBe(true);

  // Open search underneath, trigger delete, and confirm Escape closes the delete dialog first.
  await app.press("id:search");
  await app.type("id:search-input", "Login");
  await app.waitFor("id:session:local:older");
  await app.hover("id:session:local:older");
  await app.waitUntil(() => app.viewStyle("id:session-delete:local:older")!.opacity === 1);
  await app.press("id:session-delete:local:older");
  await app.waitFor("id:delete-session-dialog");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:delete-session-dialog"));
  expect(app.shows("id:search-input")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));

  // Select older session, inject a failure, verify error is shown without closing, then retry and succeed.
  await app.press("id:session:local:older");
  await app.waitFor("text:local:older:main");
  await app.host.send("fail-delete", true);
  await app.hover("id:session:local:older");
  await app.waitUntil(() => app.viewStyle("id:session-delete:local:older")!.opacity === 1);
  await app.press("id:session-delete:local:older");
  await app.waitFor("id:delete-session-dialog");
  await app.press("id:delete-session-confirm");
  await app.waitFor("id:delete-session-error");
  expect(app.shows("text:Failed to delete session")).toBe(true);
  expect(app.shows("id:delete-session-dialog")).toBe(true);

  await app.host.send("fail-delete", false);
  await app.press("id:delete-session-confirm");
  await app.waitUntil(() => !app.shows("id:delete-session-dialog"));
  await app.waitUntil(() => !app.shows("id:session:local:older"));
  expect(app.shows("text:deleted:local:older")).toBe(true);
  expect(app.shows("text:none")).toBe(true);
});

test("offline machine disables session delete and phone omits desktop session delete controls", async () => {
  const multi = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "multi" } });
  await multi.waitFor("id:session:linux:b");
  expect(multi.accessibility("id:session-delete:linux:b")!.disabled).toBe(true);
  expect(multi.viewStyle("id:session-delete:linux:b")!.opacity).toBe(0);

  const phone = await open("./SessionTree.fixture.tsx", { width: 390, height: 844, platform: "ios", storage: { scenario: "single" } });
  await phone.waitFor("id:session:local:swarm");
  expect(phone.shows("id:session-delete:local:swarm")).toBe(false);
});

test("Needs attention holds approval and plan sessions on top with their state; Archived folds at the bottom; an unread reply shows a dot", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("id:section:inbox");
  const y = (id: string) => app.layout(`id:${id}`)!.y;
  expect(y("section:inbox")).toBeLessThan(y("session:local:ask"));
  expect(y("session:local:plan")).toBeLessThan(y("folder:local:/work/pay"));
  expect(app.shows("text:Approval")).toBe(true);
  expect(app.shows("text:Plan ready")).toBe(true);
  expect(app.accessibility("id:session:local:ask")!.label).toMatch(/^Approval, Needs approval, /);
  expect(app.shows("id:unread:local:fresh")).toBe(true);
  expect(app.accessibility("id:session:local:fresh")!.label).toMatch(/^Done, .*, Unread$/);
  // A long title shortens and leaves its unread dot inside the title box.
  const dot = app.layout("id:unread:local:fresh")!;
  const box = app.layout("id:title:local:fresh")!;
  expect(dot.x + dot.width).toBeLessThanOrEqual(box.x + box.width);
  expect(dot.width).toBe(6);
  expect(app.accessibility("id:session:local:goal")!.label).toBe("Approval, Goal asks, 3m");

  expect(app.accessibility("id:section:archived")!.label).toBe("Archived");
  expect(app.shows("id:session:local:shelf")).toBe(false);
  await app.press("id:section:archived");
  await app.waitFor("id:session:local:shelf");
  expect(y("section:archived")).toBeLessThan(y("session:local:shelf"));
});

test("only a running row has a mark before its title and only an unread one a dot after it; no row shows a bare count (T183)", async () => {
  for (const view of [SIZE, { width: 390, height: 844, platform: "ios" } as const]) {
    for (const [scenario, running, unread] of [["single", [], []], ["inbox", ["local:goal"], ["local:fresh"]], ["multi", [], []]] as const) {
      const app = await open("./SessionTree.fixture.tsx", { ...view, storage: { scenario } });
      await app.waitFor(scenario === "multi" ? "id:session:mac:a" : scenario === "inbox" ? "id:session:local:fresh" : "id:session:local:swarm");
      if (scenario === "inbox") await app.host.send("run-goal");
      const [marked, dotted, rows]: [string[], string[], string[]] = [[], [], []];
      const walk = (n: LayoutTreeNode) => {
        const id = /^session:(.+)$/.exec(n.testID ?? "")?.[1];
        if (id) {
          rows.push(id);
          if (n.children[0].children.some((c) => c.children.length > 0)) marked.push(id);
          if (app.count(`id:unread:${id}`) > 0) dotted.push(id);
        }
        n.children.forEach(walk);
      };
      app.layoutTree().forEach(walk);
      expect(rows.length).toBeGreaterThan(1);
      expect([marked, dotted]).toEqual([[...running], [...unread]]);
      expect(app.texts().filter((text) => /\d+\/\d+/.test(text))).toEqual([]);
    }
  }
});

test("the row's context menu pins, renames and archives through onUpdate; Escape cancels a rename and Core's error shows over the list", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("id:session:local:pinme");
  await app.rightClick("id:session:local:pinme");
  expect(app.menu()!.map((m) => m.label)).toEqual(["Pin", "Rename", "Archive", "Delete session"]);
  await app.chooseMenuItem("Pin");
  await app.waitFor("id:pinned:local:pinme");
  expect(app.accessibility("id:session:local:pinme")!.label).toContain("Pinned");
  const pay = app.layout("id:folder:local:/work/pay")!.y;
  expect(app.layout("id:session:local:pinme")!.y).toBe(pay + app.layout("id:folder:local:/work/pay")!.height);
  await app.rightClick("id:session:local:pinme");
  expect(app.menu()!.map((m) => m.label)[0]).toBe("Unpin");
  await app.closeMenu();

  await app.rightClick("id:session:local:pinme");
  await app.chooseMenuItem("Rename");
  await app.waitFor("id:rename:local:pinme");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:rename:local:pinme"));
  expect(app.shows("text:Pin me")).toBe(true);

  await app.rightClick("id:session:local:pinme");
  await app.chooseMenuItem("Rename");
  await app.clear("id:rename:local:pinme");
  await app.type("id:rename:local:pinme", "Renamed work");
  await app.keyboard.press("enter");
  await app.waitFor("text:Renamed work");

  await app.rightClick("id:session:local:pinme");
  await app.chooseMenuItem("Rename");
  await app.clear("id:rename:local:pinme");
  await app.type("id:rename:local:pinme", "boom");
  await app.keyboard.press("enter");
  await app.waitFor("id:tree-update-error");
  expect(app.shows("text:Failed to update session: a title has 1 to 80 characters, not 0")).toBe(true);

  await app.rightClick("id:session:local:pinme");
  await app.chooseMenuItem("Archive");
  await app.waitUntil(() => !app.shows("id:session:local:pinme"));
  expect(app.shows("id:tree-update-error")).toBe(false);
  expect(app.shows("text:updates:pinme:{\"pinned\":true}|pinme:{\"title\":\"Renamed work\"}|pinme:{\"title\":\"boom\"}|pinme:{\"archived\":true}")).toBe(true);
});

test("on a phone a held row opens a sheet with the same actions but Delete", async () => {
  const app = await open("./SessionTree.fixture.tsx", { width: 390, height: 844, platform: "android", storage: { scenario: "inbox" } });
  await app.waitFor("id:session:local:pinme");
  await app.longPress("id:session:local:pinme");
  await app.waitFor("id:session-action:archive");
  expect(["pin", "rename", "archive", "delete"].map((a) => app.shows(`id:session-action:${a}`))).toEqual([true, true, true, false]);
  await app.press("id:session-action:archive");
  await app.waitUntil(() => !app.shows("id:session:local:pinme"));
});

test("a menu item does what its label said when the menu opened, even after another client changed the session", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("id:session:local:pinme");
  await app.rightClick("id:session:local:pinme");
  expect(app.menu()!.map((m) => m.label).slice(0, 3)).toEqual(["Pin", "Rename", "Archive"]);
  await app.host.send("remote-pin");
  await app.chooseMenuItem("Pin");
  await app.waitFor("text:updates:pinme:{\"pinned\":true}");
});

test("a session with a pull request shows its number in the row and its state in the row's label", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("text:PR #12");
  expect(app.texts().filter((x) => x.startsWith("PR #"))).toEqual(["PR #12"]);
  expect(app.accessibility("id:session:local:pinme")!.label).toContain("PR #12 Merged");
});

test("the palette's rename keeps the typed title over pushes, needs the row on the list, and its search focuses the field again", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("id:session:local:pinme");
  await app.host.send("ctl-shows");
  await app.waitFor("text:shows:true");
  await app.host.send("ctl-rename");
  await app.waitFor("id:rename:local:pinme");
  await app.clear("id:rename:local:pinme");
  await app.type("id:rename:local:pinme", "Half typed");
  await app.host.send("touch-pinme");
  expect(app.value("id:rename:local:pinme")).toBe("Half typed");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:rename:local:pinme"));

  await app.host.send("ctl-search");
  await app.type("id:search-input", "zzz");
  await app.host.send("ctl-shows");
  await app.waitFor("text:shows:false");
  await app.type("id:note", "n");
  await app.host.send("ctl-search");
  await app.keyboard.press("y");
  expect(app.value("id:search-input")).toBe("zzzy");
  expect(app.value("id:note")).toBe("n");
});

test("T135a chrome: New session names its shortcut, Automations reads out its count, section heads are small and in the app type, the selected folder's rows carry the tree line, and the machine card shows its name and update, reads out link and Core, and opens", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:new-session");
  await app.host.send("chrome");
  await app.waitFor("id:machine-card");
  expect(app.accessibility("id:new-session")!.label).toBe("New session, Shortcut Ctrl+N");
  expect(app.shows("text:Ctrl+N")).toBe(true);
  expect(app.count("text:3")).toBe(0);
  expect(app.accessibility("id:automations")!.label).toBe("Automations, 3 automations");

  expect(app.count("id:stem:session:local:older")).toBe(0);
  await app.press("id:session:local:older");
  await app.waitFor("id:stem:session:local:older");
  const stems = ["id:stem:session:local:older", "id:stem:session:local:swarm"].filter((s) => app.count(s) === 1);
  expect(stems.length).toBe(2);
  const heights = stems.map((s) => app.layout(s)!.height).sort((a, b) => a - b);
  expect(heights[0] * 2).toBe(heights[1]);
  expect(app.count("id:stem:session:local:done-goal-off")).toBe(0);

  expect(app.accessibility("id:machine-card")!.label).toBe("RaidenMei, Local only · Core ready");
  expect(app.count("id:machine-update")).toBe(0);
  await app.host.send("card-link", "cloudflare");
  await app.host.send("card-core", "reconnecting");
  await app.host.send("card-update", "0.1.3");
  await app.waitUntil(() => app.accessibility("id:machine-card")!.label!.includes("Cloudflare · Reconnecting"));
  expect(app.shows("text:Update 0.1.3")).toBe(true);
  expect(app.accessibility("id:machine-card")!.label).toBe("RaidenMei, Cloudflare · Reconnecting, Update 0.1.3");
  await app.host.send("card-core", "open");
  await app.host.send("card-listed", false);
  await app.waitUntil(() => app.accessibility("id:machine-card")!.label!.includes("Cloudflare · Connecting"));
  await app.host.send("card-listed", true);
  await app.waitUntil(() => app.accessibility("id:machine-card")!.label!.includes("Cloudflare · Core ready"));
  await app.host.send("card-link", null);
  await app.host.send("card-core", "unreachable");
  await app.waitUntil(() => app.accessibility("id:machine-card")!.label! === "RaidenMei, Offline, Update 0.1.3");
  await app.press("id:machine-card");
  await app.waitFor("text:card:1");

  await app.host.send("side", 220);
  await app.host.send("new-key", "Ctrl+Alt+Shift+Backspace");
  await app.waitFor("text:Ctrl+Alt+Shift+Backspace");
  const key = app.layout("id:new-session")!;
  const title = app.layout("text:New session")!;
  const hint = app.layout("id:new-session-key")!;
  expect(title.width).toBeGreaterThan(40);
  expect(hint.x).toBeGreaterThanOrEqual(title.x + title.width);
  expect(hint.x + hint.width).toBeLessThanOrEqual(key.x + key.width);
});

test("T178 heads: section heads are small text as written, in the app type", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("id:session:local:ask");
  for (const head of ["text:Needs attention", "text:Archived"]) {
    const style = app.spanStyle(head);
    expect([style.fontFamily, style.letterSpacing]).toEqual(["IBM Plex Sans SC", 0]);
  }
});

/** Every mix of pin, PR number, trail and title, as sessions of one folder, all running or none. */
function rowGrid(running: boolean) {
  const trails: Record<string, Record<string, unknown>> = {
    time: {},
    approval: { permits: ["p"] },
    input: { attention: "input" },
    failed: { attention: "failed" },
    plan: { attention: "plan" },
  };
  const titles = ["Fix", "把登录超时的重试逻辑改成按指数退避并记录每一次失败", "Rewrite the authentication retry loop with exponential backoff"];
  const now = Date.now();
  const out: Record<string, unknown>[] = [];
  for (const pinned of [false, true])
    for (const pr of [null, 1, 123456])
      for (const [trail, extra] of Object.entries(trails))
        titles.forEach((title, i) =>
          out.push({
            id: `g-${running ? "r" : "w"}-${pinned ? "p" : "u"}-${pr ?? 0}-${trail}-${i}`,
            title,
            dir: "/w/a",
            agent: "claude",
            status: running ? "running" : "waiting",
            goal: false,
            created: now - 36_000_000,
            active: now - 36_000_000,
            rev: 1,
            pinned,
            ...(pr === null ? {} : { pr: { number: pr, state: "open", url: `https://github.com/ely/app/pull/${pr}` } }),
            ...extra,
          }),
        );
  return out;
}

/** At 220, 221, 280 and 420 every row keeps its marks inside, its title at least 48, its PR number whole or gone, and its trail whole while a PR number or pin shows. */
async function rowFitCheck(locale: string, running: boolean) {
  // Tall enough for the whole grid: rows far out of view are not made.
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, height: 4000, locale, storage: { scenario: "single" } });
  await app.waitFor("id:new-session");
  const grid = rowGrid(running);
  await app.host.send("grid", grid);
  await app.press("id:section:more");
  await app.waitFor(`id:session:local:${grid[grid.length - 1].id}`);
  const natural = new Map<string, number>();
  const label = new Map<string, { width: number; height: number }>();
  let before = 0;
  for (const n of [1, 123456]) {
    await app.host.send("probe", `PR #${n}`);
    await app.waitUntil(() => app.layout("id:line-probe")!.width > before);
    const box = app.layout("id:line-probe")!;
    before = box.width;
    label.set(`PR #${n}`, { width: box.width, height: box.height });
  }
  for (const side of [420, 280, 221, 220]) {
    await app.host.send("side", side);
    await app.waitUntil(() => app.layout("id:sidebar")!.width === side);
    await app.wait(50);
    for (const g of grid) {
      await new Promise((next) => setTimeout(next, 0));
      const id = `local:${g.id}`;
      const row = app.layout(`id:session:${id}`)!;
      const at = `${side} ${g.id}`;
      const parts = ["title", "pr", "pinned", "trail"].filter((p) => app.count(`id:${p}:${id}`) === 1).map((p) => [p, app.layout(`id:${p}:${id}`)!] as const);
      for (const [p, box] of parts) if (box.x < row.x - 0.5 || box.x + box.width > row.x + row.width + 0.5) throw new Error(`${at}: ${p} outside the row`);
      const title = app.layout(`id:title:${id}`)!;
      if (title.width < 48 - 0.5) throw new Error(`${at}: title ${title.width}`);
      const trail = app.layout(`id:trail:${id}`)!.width;
      if (side === 420) natural.set(id, trail);
      const marked = parts.some(([p]) => p === "pr" || p === "pinned");
      if (marked && trail < natural.get(id)! - 0.5) throw new Error(`${at}: trail cut to ${trail} of ${natural.get(id)} while a mark shows`);
      const pr = app.count(`id:pr:${id}`) === 1 ? app.layout(`id:pr:${id}`)! : null;
      if (side === 420 && g.pr !== undefined && !pr) throw new Error(`${at}: PR number gone at the widest`);
      const whole = g.pr === undefined ? undefined : label.get(`PR #${(g.pr as { number: number }).number}`);
      if (pr && (Math.abs(pr.width - whole!.width) > 0.5 || Math.abs(pr.height - whole!.height) > 0.5)) throw new Error(`${at}: PR number ${pr.width}x${pr.height}, whole ${whole!.width}x${whole!.height}`);
    }
  }
}

for (const locale of ["en-US", "zh-CN"])
  for (const running of [false, true])
    test(`T135a row fit ${locale}: at the sidebar's edge widths every mix of marks fits a ${running ? "running" : "resting"} session's row`, () => rowFitCheck(locale, running));

test("T207: a push for one session and the pointer over one row render that row, not the other 39", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.host.send("counted");
  await app.waitFor("id:session:local:c39");
  let last = 0;
  const reads = async () => {
    await app.host.send("count");
    const now = Number(app.texts().find((s) => s.startsWith("online:"))!.slice(7));
    const since = now - last;
    last = now;
    return since;
  };
  await reads();
  await app.host.send("counted-push");
  await app.waitFor("text:Pushed");
  expect(await reads()).toBeLessThan(40);
  await app.hover("id:session:local:c7");
  await app.waitUntil(() => app.viewStyle("id:session-delete:local:c7")!.opacity === 1);
  expect(await reads()).toBeLessThan(40);
});

test("T223: Needs attention lists three until its line or head is pressed; scrolled past, its count floats over the list and brings it back, on a phone too; held digits stand in for the first nine rows' ages", async () => {
  const at = Date.now();
  const made = (id: string, over: object) => ({ id, dir: "/work/pay", agent: "claude", title: id, status: "waiting", goal: false, created: at, active: at, rev: 1, ...over });
  const grid = [
    ...Array.from({ length: 5 }, (_, i) => made(`ask${i}`, { permits: ["p"], active: at - i * 1000 })),
    made("busy", { status: "running" }),
    ...Array.from({ length: 40 }, (_, i) => made(`old${i}`, { active: at - 60_000 * (i + 2) })),
  ];
  for (const view of [SIZE, { width: 390, height: 844, platform: "ios" as const }]) {
    const app = await open("./SessionTree.fixture.tsx", { ...view, storage: { scenario: "single" } });
    await app.host.send("grid", grid);
    await app.waitFor("id:section:more");
    const list = app.layout("id:session-list")!;
    const trail = (id: string) => app.accessibility(`id:trail:local:${id}`)?.name;
    const y = (id: string) => app.layout(`id:${id}`)!.y;
    expect(["ask0", "ask2", "ask3"].map((id) => app.shows(`id:session:local:${id}`))).toEqual([true, true, false]);
    expect(app.shows("text:2 more")).toBe(true);
    expect([y("session:local:ask2") < y("section:more"), y("section:more") < y("section:running"), y("section:running") < y("session:local:busy"), y("session:local:busy") < y("folder:local:/work/pay")]).toEqual([true, true, true, true]);
    await app.press("id:section:more");
    await app.waitFor("id:session:local:ask4");
    expect(app.shows("id:section:more")).toBe(false);
    await app.press("id:section:inbox");
    await app.waitFor("id:section:more");

    expect(app.shows("id:needs-pill")).toBe(false);
    await app.wheel("id:session-list", { y: 500 });
    await app.waitFor("id:needs-pill");
    expect(app.accessibility("id:needs-pill")!.label).toBe("5 need attention");
    const pill = app.layout("id:needs-pill")!;
    expect([pill.y >= list.y, pill.x >= list.x, pill.x + pill.width <= list.x + list.width]).toEqual([true, true, true]);
    await app.press("id:needs-pill");
    await app.waitUntil(() => !app.shows("id:needs-pill") && Math.abs(y("section:inbox") - list.y) < 1);

    await app.host.send("numbered", true);
    await app.waitUntil(() => trail("ask0") === "1");
    expect(["ask2", "busy", "old0", "old4", "old5"].map(trail)).toEqual(["3", "4", "5", "9", "7m"]);
    await app.host.send("taken", 5);
    await app.waitUntil(() => trail("old0") === "2m");
    expect(["busy", "old1"].map(trail)).toEqual(["4", "6"]);
    await app.host.send("numbered", false);
    await app.waitUntil(() => trail("ask0") === "Approval");
  }
});

test("T223: under the open session a running Worker breathes, one waiting its turn says so, an idle one shows nothing; all read it out", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  const at = Date.now();
  const worker = (name: string, state?: string) => ({ role: { name, agent: "claude" }, state });
  await app.host.send("grid", [{ id: "s", dir: "/w/a", agent: "claude", title: "Swarm", status: "running", goal: false, created: at, active: at, rev: 1, workers: [worker("dev", "running"), worker("reviewer", "waiting"), worker("tester")] }]);
  await app.press("id:session:local:s");
  await app.waitFor("id:worker:local:s:dev");
  expect(["dev", "reviewer", "tester"].map((w) => app.accessibility(`id:worker:local:s:${w}`)!.label)).toEqual(["dev, Running", "reviewer, Waiting", "tester"]);
  expect(["dev", "reviewer", "tester"].map((w) => [app.count(`id:worker-breath:local:s:${w}`), app.shows(`id:worker:local:s:${w} >> text:Waiting`)])).toEqual([[1, false], [0, true], [0, false]]);
});
