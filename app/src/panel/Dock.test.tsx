import { expect, open, test } from "nsh/test";
import { latestTurn } from "../net/core";
import type { Worker } from "../protocol/Worker";
import { workerState } from "./model";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

test("the dock spans the row's height at 420, its left edge drags or steps it between 240 and half the row, and Escape closes it", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.waitFor("id:dock-panel");
  const row = app.layout("id:row")!;
  const dock = app.layout("id:dock-panel")!;
  expect([dock.width, dock.height, dock.x + dock.width]).toEqual([420, row.height, row.x + row.width]);
  expect(app.accessibility("id:panel-resize")!.label).toBe("Resize panel");

  await app.drag("id:panel-resize", { x: 60 });
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === 360);
  await app.drag("id:panel-resize", { x: -400 });
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === row.width / 2);
  await app.drag("id:panel-resize", { x: 600 });
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === 240);
  expect(app.viewStyle("id:panel-resize-guide")!.effectiveOpacity).toBe(0);

  // The focused edge steps 32 with the arrow keys: left widens, right narrows, never under 240.
  const rest = app.viewStyle("id:panel-resize")!.backgroundColor;
  for (let i = 0; i < 40 && app.viewStyle("id:panel-resize")!.backgroundColor === rest; i++) await app.keyboard.press("tab");
  expect(app.viewStyle("id:panel-resize")!.backgroundColor).not.toBe(rest);
  await app.keyboard.press("left");
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === 272);
  await app.keyboard.press("right");
  await app.keyboard.press("right");
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === 240);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:dock-panel"));
});

test("the four tabs share the header, name themselves when wide enough, and switch the body", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.waitFor("id:changes-turn");
  const modes = ["changes", "files", "workers", "followup"];
  expect(modes.map((m) => app.accessibility(`id:panel-tab-${m}`)!.label)).toEqual(["Changes", "Files", "Workers", "Follow-up"]);
  expect(modes.map((m) => app.accessibility(`id:panel-tab-${m}`)!.selected)).toEqual([true, false, false, false]);
  expect(app.shows("text:Changes")).toBe(true);
  const header = app.layout("id:panel-header")!;
  const tabs = app.layout("id:panel-tabs")!;
  expect(tabs.x + tabs.width).toBeLessThanOrEqual(header.x + header.width - 12);

  await app.press("id:panel-tab-files");
  await app.waitFor("id:slot-files");
  expect(app.shows("id:changes-panel")).toBe(false);
  expect(app.accessibility("id:panel-tab-files")!.selected).toBe(true);

  await app.drag("id:panel-resize", { x: 200 });
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === 240);
  expect(app.shows("text:Changes")).toBe(false);
  expect(app.accessibility("id:panel-tab-changes")!.label).toBe("Changes");
});

test("Changes reads the latest turn's diff, again when the turn ends and on Refresh, and shows empty, none and errors", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.waitFor("id:files-diff-file-src/auth.rs");
  expect(app.shows("text:Turn 1")).toBe(true);
  expect(app.accessibility("id:reads")!.label).toBe("1:false");

  await app.press("id:toggle-running");
  await app.waitUntil(() => app.accessibility("id:reads")!.label === "1:false,1:true");
  await app.press("id:changes-refresh");
  await app.waitUntil(() => app.accessibility("id:reads")!.label === "1:false,1:true,1:true");

  await app.press("id:turn-2");
  await app.waitFor("text:No files changed in this turn");
  await app.press("id:turn-3");
  await app.waitFor("id:changes-error");
  expect([app.count("text:Not a git repository"), app.count("id:changes-error-detail")]).toEqual([1, 0]);
  expect(app.spanStyle("text:Not a git repository").color).toBe(app.spanStyle("id:panel-tab-files >> text:Files").color);
  await app.press("id:turn-4");
  await app.waitFor("id:changes-error-detail");
  expect(app.shows("text:turn 4 has no checkpoint")).toBe(true);
  await app.press("id:turn-none");
  await app.waitFor("text:No turns yet");
});

test("offline Changes waits, and reads once it is back; with earlier pages unread it reads them for the turn", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.waitFor("id:files-diff-file-src/auth.rs");
  await app.press("id:toggle-online");
  await app.press("id:turn-2");
  await app.wait(100);
  expect(app.accessibility("id:reads")!.label).toBe("1:false");
  expect(app.enabled("id:changes-refresh")).toBe(false);
  await app.press("id:toggle-online");
  await app.waitUntil(() => app.accessibility("id:reads")!.label === "1:false,2:false");

  await app.press("id:turn-none");
  await app.press("id:toggle-more");
  await app.waitUntil(() => app.accessibility("id:older")!.label === "1");
  await app.waitFor("text:No turns yet");
});

test("Workers lists each role with its agent, and opens one's thread under a back row", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.press("id:panel-tab-workers");
  await app.waitFor("id:worker-open:reviewer");
  expect(app.shows("text:Codex · GPT 5")).toBe(true);
  expect(app.shows("text:claude")).toBe(true);

  // In the narrowest dock a long role shortens and keeps its agent and arrow inside the row.
  await app.drag("id:panel-resize", { x: 400 });
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === 240);
  const long = app.layout("id:worker-open:migration-compatibility-reviewer-1")!;
  const dock = app.layout("id:dock-panel")!;
  expect(long.x + long.width).toBeLessThanOrEqual(dock.x + dock.width - 12);
  expect(app.layout("id:worker-open:migration-compatibility-reviewer-1 >> text:gemini · gemini-2.5-pro")!.width).toBeGreaterThan(40);

  await app.press("id:worker-open:reviewer");
  await app.waitFor("text:flow:reviewer");
  expect(app.accessibility("id:workers-back")!.label).toBe("Back to Workers");
  await app.press("id:workers-back");
  await app.waitFor("id:worker-open:writer");

  await app.press("id:toggle-online");
  expect(app.enabled("id:worker-open:writer")).toBe(false);
});

test("T190: the Workers tab is there only with Workers; losing them on it opens Changes, and a first Worker brings the tab back without taking the open one", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.waitFor("id:changes-turn");
  const tabs = () => ["changes", "files", "workers", "followup"].filter((m) => app.shows(`id:panel-tab-${m}`));
  /** The underline rests at the open tab's place, and the tabs share the bar. */
  const settled = async (mode: string, count: number) => {
    await app.wait(400);
    await app.press("id:read-pill");
    await app.waitFor(`text:pill:${tabs().indexOf(mode)}`);
    const tab = app.layout(`id:panel-tab-${mode}`)!;
    const bar = app.layout("id:panel-tabs")!;
    expect(tab.width).toBe(Math.floor((420 - 1 - 24) / count));
    expect([bar.width, tab.x - bar.x]).toEqual([tab.width * count, tab.width * tabs().indexOf(mode)]);
    expect(app.accessibility(`id:panel-tab-${mode}`)!.selected).toBe(true);
  };

  await app.press("id:panel-tab-workers");
  await app.waitFor("id:workers-list");
  await settled("workers", 4);
  await app.press("id:toggle-workers");
  await app.waitFor("id:changes-panel");
  expect(tabs()).toEqual(["changes", "files", "followup"]);
  expect(app.shows("id:workers-panel")).toBe(false);
  await settled("changes", 3);

  await app.press("id:toggle-workers");
  await app.waitFor("id:panel-tab-workers");
  expect(app.shows("id:changes-panel")).toBe(true);
  await settled("changes", 4);

  await app.press("id:toggle-workers");
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:slot-followup");
  await settled("followup", 3);
  await app.press("id:toggle-workers");
  await app.waitFor("id:panel-tab-workers");
  expect(app.shows("id:slot-followup")).toBe(true);
  await settled("followup", 4);
});

test("latestTurn takes the last turn number from a user message or a running status, and none from threads without them", () => {
  const user = (seq: number, turn?: number) => ({ seq, at: 0, type: "user" as const, text: "", ...(turn ? { turn } : {}) });
  const running = (seq: number, turn?: number) => ({ seq, at: 0, type: "status" as const, status: "running" as const, ...(turn ? { turn } : {}) });
  expect(latestTurn([])).toBe(null);
  expect(latestTurn([user(1), running(2), { seq: 3, at: 0, type: "text", text: "x" }])).toBe(null);
  expect(latestTurn([user(1, 1), running(2, 1), user(3, 2), running(4, 2), { seq: 5, at: 0, type: "text", text: "x" }])).toBe(2);
  expect(latestTurn([user(1, 2), running(2, 3)])).toBe(3);
});

test("the git area under the changes takes at most half the panel and scrolls within it", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.waitFor("id:git-scroll");
  const panel = app.layout("id:changes-panel")!;
  const git = app.layout("id:git-scroll")!;
  expect(git.height).toBeLessThanOrEqual(panel.height / 2 + 1);
  expect(git.height).toBeGreaterThan(panel.height / 2 - 2);
  expect(app.layout("id:changes-turn")!.y).toBeLessThan(git.y);
});

test("T224: a tab tells its count after its name, whole beside it or beside the icon alone, 99+ at most and nothing for 0, and reads it out", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.waitFor("id:dock-panel");
  expect(app.count("id:panel-count-changes")).toBe(0);
  await app.host.send("counts", { changes: 12, workers: 2, files: 0, followup: 100 });
  const told = (m: string) => app.accessibility(`id:panel-count-${m}`)?.name;
  await app.waitUntil(() => told("changes") === "12");
  const inside = () => ["changes", "workers", "followup"].map((m) => {
    const [tab, n] = [app.layout(`id:panel-tab-${m}`)!, app.layout(`id:panel-count-${m}`)!];
    return !n.clipped && n.x >= tab.x && n.x + n.width <= tab.x + tab.width;
  });
  expect(inside()).toEqual([true, true, true]);
  expect([app.count("id:panel-count-files"), told("followup")]).toEqual([0, "99+"]);
  expect(["changes", "files", "workers"].map((m) => app.accessibility(`id:panel-tab-${m}`)!.label)).toEqual(["Changes, 12", "Files", "Workers, 2"]);
  await app.drag("id:panel-resize", { x: 600 });
  await app.waitUntil(() => app.layout("id:dock-panel")!.width === 240);
  expect([app.shows("text:Changes"), ...inside()]).toEqual([false, true, true, true]);
});

test("T223: a Worker's row says whether it runs or waits its turn, an idle one nothing, and reads it out", async () => {
  const app = await open("./Dock.fixture.tsx", VIEW);
  await app.press("id:panel-tab-workers");
  await app.waitFor("id:worker-open:reviewer");
  expect(app.count("id:worker-state:reviewer")).toBe(0);
  await app.host.send("states", ["running", "waiting"]);
  await app.waitFor("id:worker-state:reviewer");
  expect(["reviewer", "writer", "migration-compatibility-reviewer-1"].map((w) => app.accessibility(`id:worker-open:${w}`)!.label)).toEqual(["reviewer, Running", "writer, Waiting", "migration-compatibility-reviewer-1"]);
  expect([app.shows("id:worker-state:reviewer >> text:Running"), app.shows("id:worker-state:writer >> text:Waiting"), app.count("id:worker-state:migration-compatibility-reviewer-1")]).toEqual([true, true, 0]);
  const [row, state] = [app.layout("id:worker-open:reviewer")!, app.layout("id:worker-state:reviewer")!];
  expect(!state.clipped && state.x + state.width <= row.x + row.width).toBe(true);
  // Offline, what they do is not known.
  await app.press("id:toggle-online");
  await app.waitUntil(() => app.count("id:worker-state:reviewer") === 0);
  expect([app.count("id:worker-state:writer"), app.accessibility("id:worker-open:reviewer")!.label]).toEqual([0, "reviewer"]);
});

test("T223: what a Worker does is told only of one the session has, whose machine is online (every state)", () => {
  for (const online of [false, true])
    for (const state of [undefined, "running", "waiting"] as const)
      expect([online, state, workerState({ role: {}, state } as Worker, online)]).toEqual([online, state, online && state ? state : null]);
  expect(workerState(undefined, true)).toBe(null);
});

test("T224: a tab's name is whole or not there at any width of the panel, in either language, with counts and without", async () => {
  for (const locale of ["en-US", "zh-CN"]) {
    const app = await open("./Dock.fixture.tsx", { ...VIEW, width: 1100, locale });
    await app.waitFor("id:dock-panel");
    await app.drag("id:panel-resize", { x: -400 });
    const names = ["changes", "files", "workers", "followup"];
    const wide = names.map((m) => app.layout(`id:panel-name-${m}`)!.width);
    expect([locale, app.shows(locale === "en-US" ? "text:Changes" : "text:本轮改动")]).toEqual([locale, true]);
    let shown = 0;
    for (const counts of [{}, { changes: 2 }, { changes: 100, workers: 1 }]) {
      await app.host.send("counts", counts);
      for (let step = 0; step < 32; step++) {
        const at = names.map((m) => app.layout(`id:panel-name-${m}`)?.width ?? null);
        const dock = app.layout("id:dock-panel")!.width;
        // Layout rounds a box's edges, so its width may read one less.
        const whole = at.every((w) => w === null) || at.every((w, i) => w !== null && w >= wide[i] - 1);
        expect([locale, counts, dock, at, whole]).toEqual([locale, counts, dock, at, true]);
        shown += Number(at[0] !== null);
        await app.drag("id:panel-resize", { x: 10 });
      }
      expect(app.layout("id:dock-panel")!.width).toBe(240);
      expect(app.count("id:panel-name-changes")).toBe(0);
      await app.drag("id:panel-resize", { x: -400 });
    }
    expect(shown).toBeGreaterThan(20);
  }
});
