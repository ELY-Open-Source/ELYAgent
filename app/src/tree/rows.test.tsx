import { expect, open, test, type App } from "nsh/test";

const SIZE = { width: 960, height: 640, platform: "windows" } as const;
const PAY = "folder:local:/work/pay";

test("T223: the key beside the search groups the sessions by time and back, with Older folded until pressed, on a phone too; the search takes the key's place", async () => {
  for (const platform of ["windows", "ios"] as const) {
    const app = await open("./SessionTree.fixture.tsx", { width: platform === "ios" ? 390 : 900, height: 720, platform });
    await app.waitFor("id:session:local:older");
    const now = Date.now();
    const s = (id: string, days: number) => ({ id, title: id, dir: "/work/pay", agent: "claude", status: "waiting", goal: false, rev: 1, created: 0, active: now - days * 86_400_000 });
    await app.host.send("grid", [s("fresh", 0), s("days", 4), s("old", 30)]);
    await app.waitFor("id:session:local:old");
    expect(app.accessibility("id:tree-view")!.label).toBe("Sort by time");
    await app.press("id:tree-view");
    await app.waitFor("id:section:today");
    expect(app.shows("id:folder:local:/work/pay")).toBe(false);
    expect(["today", "week", "older"].map((k) => app.accessibility(`id:section:${k}`)!.label)).toEqual(["Today", "Previous 7 days", "Older"]);
    expect(["fresh", "days", "old"].map((id) => app.shows(`id:session:local:${id}`))).toEqual([true, true, false]);
    await app.press("id:section:older");
    await app.waitFor("id:session:local:old");
    const [search, key] = [app.layout("id:search")!, app.layout("id:tree-view")!];
    expect([key.x + key.width, key.y + key.height / 2]).toEqual([search.x + search.width, search.y + search.height / 2]);
    await app.press("id:search");
    await app.waitFor("id:search-input");
    expect(app.count("id:tree-view")).toBe(0);
    await app.keyboard.press("escape");
    await app.waitFor("id:tree-view");
    expect(app.accessibility("id:tree-view")!.label).toBe("Sort by folder");
    await app.press("id:tree-view");
    await app.waitFor("id:folder:local:/work/pay");
    expect(app.count("id:section:today")).toBe(0);
  }
});

test("T223: Ctrl and Shift presses pick several sessions, which the bar under the list archives and deletes one by one; what fails stays picked and is named, a folded row does not count until it shows again", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("id:session:local:pinme");
  const ids = ["ask", "goal", "plan", "fresh", "pinme"];
  const picked = () => ids.filter((id) => app.count(`id:picked:local:${id}`) === 1);
  const click = async (keys: string | null, id: string) => {
    if (keys) await app.keyboard.down(keys);
    await app.press(`id:session:local:${id}`);
    if (keys) await app.keyboard.up(keys);
  };
  await click("mod", "goal");
  expect([picked(), app.shows("text:1 session selected"), app.texts().includes("none")]).toEqual([["goal"], true, true]);
  expect(app.accessibility("id:session:local:goal")!.selected).toBe(true);
  await click("shift", "fresh");
  expect([picked(), app.shows("text:3 sessions selected")]).toEqual([["goal", "plan", "fresh"], true]);
  await click("mod", "plan");
  await click("mod", "pinme");
  expect(picked()).toEqual(["goal", "fresh", "pinme"]);
  const [bar, list] = [app.layout("id:picked-bar")!, app.layout("id:session-list")!];
  expect(bar.y).toBeGreaterThanOrEqual(list.y + list.height);

  await app.press(`id:${PAY}:toggle`);
  expect(app.shows("text:1 session selected")).toBe(true);
  await app.press(`id:${PAY}:toggle`);
  await app.waitFor("text:3 sessions selected");

  await app.host.send("refuse", ["fresh"]);
  await app.press("id:picked-archive");
  await app.waitFor("text:1 session selected");
  expect(app.texts()).toContain('updates:goal:{"archived":true}|fresh:{"archived":true}|pinme:{"archived":true}');
  expect(picked()).toEqual(["fresh"]);
  expect(app.accessibility("id:tree-update-error") !== null && app.texts().some((x) => x.includes("未读回复") && x.includes("machine offline"))).toBe(true);

  await click("mod", "ask");
  await click("mod", "plan");
  // The first of them fails, and the rest are deleted all the same.
  await app.host.send("refuse", ["ask"]);
  await app.press("id:picked-delete");
  await app.waitFor("text:DELETE 3 SESSIONS?");
  expect(app.shows("text:Conversations and checkpoints will be deleted and cannot be undone")).toBe(true);
  expect(app.count("id:session:local:ask")).toBe(1);
  await app.press("id:delete-session-confirm");
  await app.waitFor("id:delete-session-error");
  expect([app.count("id:session:local:ask"), app.count("id:session:local:plan"), app.count("id:session:local:fresh")]).toEqual([1, 0, 0]);
  expect(app.shows("text:DELETE 1 SESSION?")).toBe(true);
  await app.host.send("refuse", []);
  await app.press("id:delete-session-confirm");
  await app.waitUntil(() => app.count("id:delete-session-dialog") === 0);
  await app.waitUntil(() => app.count("id:session:local:ask") === 0);
  expect(app.count("id:picked-bar")).toBe(0);
});

test("T223: Escape, the bar's key and a plain press each let the picked sessions go, the press opening its own; on the narrowest sidebar the bar fits", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "inbox" } });
  await app.waitFor("id:session:local:pinme");
  const pick = async (id: string) => {
    await app.keyboard.down("mod");
    await app.press(`id:session:local:${id}`);
    await app.keyboard.up("mod");
  };
  await app.host.send("side", 220);
  await pick("ask");
  await pick("plan");
  await app.waitFor("id:picked-bar");
  const bar = app.layout("id:picked-bar")!;
  for (const id of ["picked-count", "picked-clear", "picked-archive", "picked-delete"]) {
    const r = app.layout(`id:${id}`)!;
    expect([id, r.x >= bar.x && r.x + r.width <= bar.x + bar.width && r.y + r.height <= bar.y + bar.height]).toEqual([id, true]);
  }
  await app.keyboard.press("escape");
  expect(app.count("id:picked-bar")).toBe(0);
  await pick("ask");
  await app.press("id:picked-clear");
  expect(app.count("id:picked-bar")).toBe(0);
  expect(app.texts()).toContain("none");
  await pick("ask");
  await app.press("id:session:local:plan");
  await app.waitFor("text:local:plan:main");
  expect(app.count("id:picked-bar")).toBe(0);
});

test("T223: on a phone a row dragged left bares Pin and Archive, one row at a time; a drag right, a press on any row, a scroll or a short drag puts it back and opens nothing, and a drag up scrolls the list", async () => {
  for (const reduce of [false, true]) {
    const app = await open("./SessionTree.fixture.tsx", { width: 390, height: 700, platform: "ios", reducedMotion: reduce });
    await app.waitFor("id:session:local:older");
    await app.host.send("grid", Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, title: `S ${i}`, dir: "/work/pay", agent: "claude", status: "waiting", goal: false, rev: 1, created: 0, active: Date.now() - i * 60_000 })));
    await app.waitFor("id:session:local:s3");
    const row = (n: number) => `id:swipe:local:s${n}`;
    const end = (n: number) => app.layout(row(n))!.x + app.layout(row(n))!.width;
    /** Whether the row's keys are in it, whole, and take a press. */
    const bared = (n: number) => app.count(`id:swipe-archive:local:s${n}`) === 1;
    await app.drag(row(1), { x: -120 });
    await app.waitUntil(() => bared(1));
    await app.wait(400);
    const keys = ["pin", "archive"].map((k) => app.layout(`id:swipe-${k}:local:s1`)!);
    expect([keys[0].width, keys[0].x + keys[0].width, keys[1].x + keys[1].width]).toEqual([80, keys[1].x, end(1)]);
    // The first one goes back as the drag of the second starts.
    await app.dragAndHold(row(2), { x: -120 });
    await app.waitUntil(() => bared(2) && !bared(1));
    await app.drop();
    await app.wait(400);
    await app.drag(row(2), { x: 120 });
    await app.waitUntil(() => !bared(2));
    await app.dragAndHold(row(2), { x: -30 });
    expect(app.count("id:swipe-archive:local:s2")).toBe(1);
    await app.wait(900);
    expect(app.count("id:session-action:archive")).toBe(0);
    await app.drop();
    await app.waitUntil(() => app.count("id:swipe-archive:local:s2") === 0);
    // A long press that then moves is the menu's alone.
    await app.dragAndHold(row(2), { x: -60 }, { hold: 700 });
    await app.waitFor("id:session-action:archive");
    expect(app.count("id:swipe-archive:local:s2")).toBe(0);
    await app.drop();
    await app.press("id:session-action:pin");
    await app.waitUntil(() => app.count("id:session-action:archive") === 0);
    await app.wait(400);
    await app.drag(row(2), { x: -120 });
    await app.waitUntil(() => bared(2));
    await app.press("id:session:local:s4");
    await app.waitUntil(() => !bared(2));
    expect(app.texts()).toContain("none");
    await app.drag(row(2), { x: -120 });
    await app.waitUntil(() => bared(2));
    await app.wait(400);
    const top = app.layout("id:session:local:s4")!.y;
    await app.drag(row(4), { y: -100 });
    await app.waitUntil(() => app.layout("id:session:local:s4")!.y < top && !bared(2));
    await app.dragAndHold(row(5), { x: 120 });
    expect(bared(5)).toBe(false);
    await app.drop();
    await app.wait(300);
    expect([bared(5), app.texts().includes("none")]).toEqual([false, true]);
    await app.drag(row(5), { x: -120 });
    await app.waitUntil(() => bared(5));
    await app.wait(400);
    await app.press("id:swipe-archive:local:s5");
    await app.waitFor('text:updates:s2:{"pinned":true}|s5:{"archived":true}');
    await app.waitUntil(() => !bared(5));
  }
});

test("T223: picked sessions that a push folds under Needs attention's first three, or that go into the archive's fold, while the question whether to delete them is open are not deleted", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:older");
  const s = (id: string, active: number) => ({ id, title: `T-${id}`, dir: "/work/pay", agent: "claude", status: "waiting", attention: "failed", goal: false, rev: 1, created: 0, active });
  const abc = [s("a", 9), s("b", 8), s("c", 7)];
  await app.host.send("grid", abc);
  await app.waitFor("id:session:local:c");
  await app.keyboard.down("mod");
  await app.press("id:session:local:a");
  await app.press("id:session:local:c");
  await app.keyboard.up("mod");
  await app.press("id:picked-delete");
  await app.waitFor("text:DELETE 2 SESSIONS?");
  await app.host.send("grid", [s("d", 10), ...abc]);
  await app.waitFor("text:DELETE 1 SESSION?");
  await app.host.send("grid", abc);
  await app.waitFor("id:session:local:c");
  expect(app.shows("text:DELETE 1 SESSION?")).toBe(true);
  await app.press("id:delete-session-confirm");
  await app.waitUntil(() => app.count("id:delete-session-dialog") === 0);
  expect(app.texts()).toContain("deleted:local:a");
});

test("T223: a row with its keys bared that leaves the list, its folder folded, its session deleted elsewhere or its title not searched for, lets go of them: the next press on another row opens it, and the row comes back closed", async () => {
  const s = (id: string, dir: string) => ({ id, title: `T-${id}`, dir, agent: "claude", status: "waiting", goal: false, rev: 1, created: 0, active: Date.now() });
  const both = [s("a", "/work/pay"), s("b", "/work/web")];
  const fold = (app: App) => app.press("id:folder:local:/work/pay:toggle");
  const ways: Record<string, [(app: App) => Promise<unknown>, (app: App) => Promise<unknown>]> = {
    folded: [fold, fold],
    deleted: [(app) => app.host.send("grid", [both[1]]), (app) => app.host.send("grid", both)],
    searched: [async (app) => (await app.press("id:search"), await app.waitFor("id:search-input"), await app.type("id:search-input", "T-b")), (app) => app.clear("id:search-input")],
  };
  for (const [way, [leave, back]] of Object.entries(ways)) {
    const app = await open("./SessionTree.fixture.tsx", { width: 390, height: 700, platform: "ios" });
    await app.waitFor("id:session:local:older");
    await app.host.send("grid", both);
    await app.waitFor("id:session:local:a");
    await app.drag("id:swipe:local:a", { x: -120 });
    await app.waitFor("id:swipe-archive:local:a");
    await app.wait(400);
    await leave(app);
    await app.waitUntil(() => app.count("id:session:local:a") === 0);
    await app.press("id:session:local:b");
    expect([way, app.texts().includes("local:b:main")]).toEqual([way, true]);
    await back(app);
    await app.waitFor("id:session:local:a");
    await app.wait(400);
    expect([way, app.count("id:swipe-archive:local:a")]).toEqual([way, 0]);
  }
});

test("T231: Needs attention's arrow points right while a press lists all of it and down while a press goes back to three; with three or fewer, or the open session past the third, there is nothing to fold and no arrow", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  const at = Date.now();
  const asks = (n: number) => app.host.send("grid", Array.from({ length: n }, (_, i) => ({ id: `ask${i}`, dir: "/work/pay", agent: "claude", title: `ask${i}`, status: "waiting", goal: false, permits: ["p"], created: at, active: at - i * 1000, rev: 1 })));
  const head = () => [app.accessibility("id:section:inbox")!.role, app.accessibility("id:section:inbox")!.expanded ?? null, app.shows("id:session:local:ask4")];
  await asks(5);
  await app.waitFor("id:section:more");
  expect(head()).toEqual(["button", false, false]);
  await app.press("id:section:inbox");
  await app.waitFor("id:session:local:ask4");
  expect(head()).toEqual(["button", true, true]);
  await app.press("id:section:inbox");
  await app.waitFor("id:section:more");
  expect(head()).toEqual(["button", false, false]);
  await app.press("id:section:more");
  await app.press("id:session:local:ask4");
  await app.waitUntil(() => app.accessibility("id:session:local:ask4")!.selected === true);
  expect(head()).toEqual(["header", null, true]);
  await app.press("id:session:local:ask0");
  await app.waitUntil(() => head()[0] === "button");
  expect(head()).toEqual(["button", true, true]);
  await asks(3);
  await app.waitUntil(() => head()[0] === "header");
  expect(head()).toEqual(["header", null, false]);
});
