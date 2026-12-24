import { expect, open, test } from "nsh/test";

const VIEW = { width: 1200, height: 760, platform: "windows" } as const;
// The week view reads the wall clock, so its tests run at a fixed local noon, far from midnight.
const NOON = { clock: { time: new Date(2026, 11, 21, 12, 0, 0) } };
const log = (app: Awaited<ReturnType<typeof open>>) => app.texts().find((s) => s.startsWith("log:"))!.slice(4).split("|").filter(Boolean);

test("the automations row sits under New session, marks unread and running runs, and runs stay out of the folder groups (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.waitFor("id:automations");
  const top = app.layout("id:new-session")!;
  expect(app.layout("id:automations")!.y).toBe(top.y + top.height);
  expect(app.accessibility("id:automations")!.label).toBe("Automations, 2 automations");
  expect(app.shows("id:session:local:p")).toBe(true);
  expect(app.count("id:session:local:r1")).toBe(0);
  expect(app.shows("id:automations-unread")).toBe(false);
  await app.host.send("run-status", "running");
  await app.waitFor("id:automations-breath");
  expect(app.accessibility("id:automations")!.label).toBe("Automations, 2 automations, Automation running");
  await app.host.send("run-status", "waiting");
  await app.host.send("run-ended");
  await app.waitFor("id:automations-unread");
  expect(app.shows("id:automations-breath")).toBe(false);
  expect(app.accessibility("id:automations")!.label).toBe("Automations, unread runs, 2 automations");
  await app.press("id:automations");
  await app.waitFor("id:automations-page");
  expect(app.accessibility("id:automations")!.selected).toBe(true);
});

/** The seconds row `id`'s countdown shows, read from its days, hours, minutes and seconds. */
const left = (app: Awaited<ReturnType<typeof open>>, id: string) => {
  const [d, h, m, s] = (app.accessibility(`id:automation-next:${id}`)?.name.match(/\d+/g) ?? []).map(Number);
  return ((d * 24 + h) * 60 + m) * 60 + s;
};

test("each automation is one row: agent and error marks, rule, folder, next run and its switch, which saves enabled (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.waitFor("id:automation:a1");
  expect(app.shows("id:automation:a1 >> text:Nightly tests")).toBe(true);
  expect([app.shows("id:automation:a1 >> text:Weekdays 09:00"), app.shows("id:automation:a1 >> text:· pay")]).toEqual([true, true]);
  expect(Math.round(left(app, "a1") / 60)).toBe(120);
  expect(app.count("id:automation-agent-mark:a1")).toBe(0);
  expect(app.accessibility("id:automation-agent-mark:a2")!.label).toBe("Created by agent");
  expect(app.accessibility("id:automation-error-mark:a2")!.label).toBe("Last run failed: agent exited");
  expect(app.shows("text:Not scheduled")).toBe(true);
  await app.press("id:automation-toggle:a2");
  await app.waitUntil(() => log(app).some((l) => l.startsWith("save:a2:Triage:true:")));
  await app.host.send("fail");
  await app.press("id:automation-toggle:a1");
  await app.waitFor("id:automation-switch-error:a1");
  expect(app.shows("text:Failed to save: a name is 1 to 100 characters")).toBe(true);
});

test("a row opens its editor in place: wrong fields are named before saving, Run now reports it started, Delete asks once more (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-editor");
  expect(log(app)).toContain("agents:local");
  await app.clear("id:automation-name");
  await app.press("id:automation-save");
  expect(app.shows("text:Enter a name")).toBe(true);
  await app.type("id:automation-name", "Morning tests");
  expect(app.count("id:automation-error")).toBe(0);
  await app.host.send("push");
  await app.waitUntil(() => Math.round(left(app, "a1") / 60) === 180);
  await app.press("id:automation-kind:every");
  await app.clear("id:automation-minutes");
  await app.type("id:automation-minutes", "3");
  await app.press("id:automation-save");
  expect(app.shows("text:Enter 5 to 525600 minutes")).toBe(true);
  await app.clear("id:automation-minutes");
  await app.type("id:automation-minutes", "45");
  await app.press("id:automation-run");
  await app.waitFor("id:automation-started");
  expect(log(app)).toContain("run:a1");
  await app.press("id:automation-delete");
  expect(app.accessibility("id:automation-delete")!.label).toBe("Confirm delete");
  expect(log(app).some((l) => l.startsWith("delete"))).toBe(false);
  await app.press("id:automation-save");
  await app.waitUntil(() => app.count("id:automation-editor") === 0);
  expect(log(app)).toContain('save:a1:Morning tests:true:{"kind":"every","minutes":45}:claude/-:auto:false');
});

test("Delete twice removes the automation; a new one from the title's New key saves daily on the days picked (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.press("id:automation-row:a2");
  await app.press("id:automation-delete");
  await app.press("id:automation-delete");
  await app.waitUntil(() => app.count("id:automation:a2") === 0);
  expect(log(app)).toContain("delete:a2");
  await app.press("id:automations-new");
  await app.waitFor("id:automation-new");
  await app.type("id:automation-name", "Standup notes");
  await app.type("id:automation-prompt", "summarize yesterday");
  await app.host.send("draft");
  await app.host.send("run-status", "running");
  await app.host.send("push");
  await app.press("id:automation-day:3");
  await app.press("id:automation-day:1");
  await app.press("id:automation-goal");
  await app.press("id:automation-permission:plan");
  await app.press("id:automation-save");
  await app.waitFor("id:automation:a3");
  const saved = log(app).find((l) => l.startsWith("save:new:"))!;
  expect(saved).toMatch(/^save:new:Standup notes:true:\{"kind":"daily","at":"\d\d:00","days":\[1,3\]\}:claude\/-:plan:true$/);
  expect(app.count("id:automation-new")).toBe(0);
});

test("a folder held by an automation's run names it in the input card with a link that opens the run (A84, T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.waitFor("id:composer");
  expect(app.count("id:composer-busy")).toBe(0);
  await app.host.send("busy");
  await app.waitFor("id:composer-busy");
  expect(app.count("id:composer-error")).toBe(0);
  expect(app.shows('text:Folder is busy with automation "Nightly tests"')).toBe(true);
  await app.press("id:composer-busy-open");
  expect(log(app)).toContain("open:r1");
});

test("as App makes it: the title's New key opens an editor seeded from the draft, its save reaches the machine's Core, and a machine gone fails the save with its reason, keeping the editor (T129)", async () => {
  const app = await open("./view.fixture.tsx", VIEW);
  await app.waitFor("id:automations-new");
  expect(app.shows("text:Automations")).toBe(true);
  expect(app.shows("id:automations-empty")).toBe(true);
  expect(log(app)).toContain("agents:m");
  await app.press("id:automations-new");
  await app.waitFor("id:automation-new");
  await app.type("id:automation-name", "Nightly");
  await app.type("id:automation-prompt", "test");
  await app.press("id:automation-save");
  await app.waitFor("id:automation:a1");
  const saved = log(app).find((l) => l.startsWith("automations.save:"))!;
  expect(saved).toContain('"dir":"/work/pay"');
  expect(saved).toContain('"agent":"claude"');
  expect(saved).toContain('"id":""');
  await app.press("id:automations-new");
  await app.type("id:automation-name", "Later");
  await app.type("id:automation-prompt", "test");
  await app.host.send("drop");
  await app.press("id:automation-save");
  await app.waitFor("text:Failed to save: machine m offline");
  expect(app.shows("id:automation-new")).toBe(true);
});

test("while a row's save is in flight the other rows, its rule and permission keys and its switch stay still; the outcome lands in that editor (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-editor");
  expect(app.accessibility("id:automation-toggle:a1")!.disabled).toBe(true);
  await app.host.send("hold");
  await app.host.send("fail");
  await app.press("id:automation-save");
  await app.waitUntil(() => app.accessibility("id:automation-row:a2")!.disabled === true);
  expect(app.accessibility("id:automation-row:a1")!.disabled).toBe(true);
  expect(app.accessibility("id:automation-kind:every")!.disabled).toBe(true);
  expect(app.accessibility("id:automation-permission:ask")!.disabled).toBe(true);
  await app.host.send("release");
  await app.waitFor("text:Failed to save: a name is 1 to 100 characters");
  expect(app.shows("id:automation-editor")).toBe(true);
  expect(app.accessibility("id:automation-row:a2")!.disabled).toBe(false);
});

test("a switch in flight keeps its row from opening and switching again; a run that fails after one that started shows only the failure (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.host.send("hold");
  await app.press("id:automation-toggle:a2");
  await app.waitUntil(() => app.accessibility("id:automation-toggle:a2")!.busy === true);
  expect(app.accessibility("id:automation-row:a2")!.busy).toBe(true);
  await app.press("id:automation-row:a2");
  expect(app.shows("id:automation-editor")).toBe(false);
  await app.host.send("release");
  await app.waitUntil(() => app.accessibility("id:automation-toggle:a2")!.busy === false);
  await app.press("id:automation-row:a1");
  await app.press("id:automation-run");
  await app.waitFor("id:automation-started");
  await app.host.send("run-fail");
  await app.press("id:automation-run");
  await app.waitFor("text:Failed to run: folder busy");
  expect(app.count("id:automation-started")).toBe(0);
});

test("with no agents listed the editor still shows the saved agent, and pressing the empty menu asks for agents again (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.host.send("no-agents");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-editor");
  expect(app.shows("id:automation-agent >> text:claude")).toBe(true);
  const before = log(app).filter((l) => l === "agents:local").length;
  await app.press("id:automation-agent");
  await app.waitUntil(() => log(app).filter((l) => l === "agents:local").length > before);
});

test("a new automation's editor stays on the machine New was pressed for: it outlives that machine going away and another coming, and saves there once back (T129)", async () => {
  const app = await open("./view.fixture.tsx", VIEW);
  await app.host.send("second");
  await app.press("id:automations-new");
  await app.type("id:automation-name", "Keep");
  await app.type("id:automation-prompt", "test");
  await app.host.send("offline");
  await app.waitUntil(() => app.accessibility("id:automation-save")!.disabled === true);
  expect(app.shows("id:automation-new")).toBe(true);
  await app.host.send("online");
  await app.waitUntil(() => app.accessibility("id:automation-save")!.disabled === false);
  await app.press("id:automation-save");
  await app.waitFor("id:automation:a1");
  expect(log(app).find((l) => l.startsWith("automations.save:"))).toContain('"name":"Keep"');
});

test("a save that ends after its editor left the screen does not close the new editor opened since (T129)", async () => {
  const app = await open("./view.fixture.tsx", VIEW);
  await app.press("id:automations-new");
  await app.type("id:automation-name", "First");
  await app.type("id:automation-prompt", "test");
  await app.host.send("hold");
  await app.press("id:automation-save");
  await app.waitUntil(() => log(app).some((l) => l.startsWith("automations.save:")));
  await app.host.send("leave");
  await app.host.send("enter");
  await app.press("id:automations-new");
  await app.type("id:automation-name", "Second");
  await app.host.send("release");
  await app.waitFor("id:automation:a1");
  expect(app.shows("id:automation-new")).toBe(true);
});

test("when the machine's last agents.list failed, the editor offers no cached agents and shows the saved id (T129)", async () => {
  const app = await open("./view.fixture.tsx", VIEW);
  await app.press("id:automations-new");
  await app.waitFor("id:automation-agent >> text:Claude Code");
  await app.press("id:automation-cancel");
  await app.host.send("agents-fail");
  await app.press("id:automations-new");
  await app.waitFor("id:automation-agent >> text:claude");
  expect(app.shows("id:automation-agent >> text:Claude Code")).toBe(false);
});

test("a switch's failure clears once the row saves from its editor (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.host.send("fail");
  await app.press("id:automation-toggle:a2");
  await app.waitFor("id:automation-switch-error:a2");
  await app.host.send("ok");
  await app.press("id:automation-row:a2");
  await app.press("id:automation-save");
  await app.waitUntil(() => !app.shows("id:automation-editor"));
  expect(app.count("id:automation-switch-error:a2")).toBe(0);
});

test("an automation is saved with full access, also for an agent without a plan mode (T202)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.host.send("no-plan");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-editor");
  await app.press("id:automation-permission:full");
  await app.press("id:automation-save");
  await app.waitUntil(() => log(app).some((l) => l.startsWith("save:a1:")));
  expect(log(app).find((l) => l.startsWith("save:a1:"))).toContain("claude/-:full:");
});

test("a saved Plan is sent as auto for an agent known without a plan mode, and kept while the agent is unknown (T129)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.host.send("plan-saved");
  await app.host.send("no-plan");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-editor");
  expect(app.count("id:automation-permission:plan")).toBe(0);
  await app.press("id:automation-save");
  await app.waitUntil(() => log(app).some((l) => l.startsWith("save:a1:")));
  expect(log(app).find((l) => l.startsWith("save:a1:"))).toContain("claude/-:auto:");
  await app.host.send("no-agents");
  await app.host.send("plan-saved");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-editor");
  expect(app.accessibility("id:automation-permission:plan")!.selected).toBe(true);
  await app.press("id:automation-save");
  await app.waitUntil(() => log(app).filter((l) => l.startsWith("save:a1:")).length === 2);
  expect(log(app).filter((l) => l.startsWith("save:a1:"))[1]).toContain("claude/-:plan:");
});

test("an open automation lists its runs with title, state and unread dot; one opens its session (T130)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.press("id:automation-row:a2");
  await app.waitFor("id:automation-runs-empty");
  await app.press("id:automation-cancel");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-run:r1");
  expect(app.accessibility("id:automation-run:r1")!.label).toContain("Nightly tests run");
  expect(app.count("id:automation-run-unread:r1")).toBe(0);
  await app.host.send("run-ended");
  await app.waitFor("id:automation-run-unread:r1");
  await app.host.send("run-status", "running");
  await app.waitUntil(() => (app.accessibility("id:automation-run:r1")!.label ?? "").includes("Running"));
  await app.press("id:automation-run:r1");
  await app.waitUntil(() => log(app).includes("open:local:r1"));
  expect(app.shows("id:automations-page")).toBe(false);
});

test("an offline machine's runs are listed greyed and do not open (T130)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-run:r1");
  await app.host.send("offline");
  await app.waitUntil(() => app.accessibility("id:automation-run:r1")!.disabled === true);
  expect(app.accessibility("id:automation-run:r1")!.label).toContain("Offline");
});

test("a run opened from the page stays selected in the sidebar but its row is not lit (T130)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.host.send("run-status", "stuck");
  await app.waitFor("id:session:local:r1");
  await app.host.send("pick-run");
  await app.waitUntil(() => app.accessibility("id:session:local:r1")!.selected === false);
  await app.host.send("lit");
  await app.waitUntil(() => app.accessibility("id:session:local:r1")!.selected === true);
});

test("a paused scheduler shows why at the top of its machine's automations and the line goes when it resumes (T153)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.waitFor("id:automations-page");
  expect(app.shows("id:automations-halted:local")).toBe(false);
  await app.host.send("halt", "write automations.json: Access is denied. (os error 5)");
  await app.waitFor("id:automations-halted:local");
  expect(app.count("text:Automation scheduling paused, retrying: write automations.json: Access is denied. (os error 5)")).toBe(1);
  expect(app.accessibility("id:automations-halted:local")!.role).toBe("alert");
  await app.host.send("halt", null);
  await app.waitUntil(() => !app.shows("id:automations-halted:local"));
});

/** The labels of the week view's blocks, in its order. */
const blocks = (app: Awaited<ReturnType<typeof open>>) => {
  const out: string[] = [];
  const walk = (n: { role?: string | null; label?: string | null; children?: unknown[] | null }) => {
    if (n.role === "button" && n.label) out.push(n.label);
    for (const c of n.children ?? []) walk(c as typeof n);
  };
  const root = app.accessibility("id:automations-week");
  if (root) walk(root);
  return out;
};

test("the week view shows each planned run as a block named by its automation, follows a push, opens the row when pressed, and goes when nothing is planned (T159, T185)", async () => {
  const app = await open("./Automations.fixture.tsx", { ...VIEW, ...NOON });
  await app.press("id:automations");
  await app.waitFor("id:automations-week");
  const first = blocks(app).find((l) => l.startsWith("Nightly tests "))!;
  expect(first).toMatch(/^Nightly tests \d\d:\d\d–\d\d:\d\d$/);
  expect(app.viewStyle("id:automations-week")!.borderWidths ?? null).toBeNull();
  await app.host.send("push");
  await app.waitUntil(() => !blocks(app).includes(first));
  const moved = blocks(app).find((l) => l.startsWith("Nightly tests "))!;
  await app.press(`label:${moved}`);
  await app.waitFor("id:automation-editor");
  expect(app.accessibility("id:automation-row:a1")!.expanded).toBe(true);
  await app.press("id:automation-cancel");
  await app.press("id:automation-toggle:a1");
  await app.waitUntil(() => app.count("id:automations-week") === 0);
  expect([app.count("id:automations-empty"), app.shows("id:automation-row:a1")]).toEqual([0, true]);
});

test("an every-N automation is one block a day however often it runs, and runs that overlap are one block naming them all (T159)", async () => {
  const app = await open("./Automations.fixture.tsx", { ...VIEW, ...NOON });
  await app.press("id:automations");
  await app.host.send("crowd");
  const both = () => blocks(app).filter((l) => l.includes("Crowd 1") && l.includes("Crowd 2"));
  await app.waitUntil(() => both().length === 7);
  expect(blocks(app).filter((l) => /^Crowd \d /.test(l))).toEqual([]);
  await app.press(`label:${both().find((l) => l.startsWith("Crowd 1"))!}`);
  await app.waitFor("id:automation-editor");
  expect(app.accessibility("id:automation-row:c1")!.expanded).toBe(true);
});

test("a scheduled row counts down to its next run; an unscheduled one says so (T159)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.waitFor("id:automation-next:a1");
  const timer = app.accessibility("id:automation-next:a1")!.children!.find((c) => c.role === "timer");
  expect(timer?.label).toBe("Next run");
  expect(app.accessibility("id:automation-next:a2")!.name).toBe("Not scheduled");
});

test("on a 320 pt screen a run five minutes away is a block within the screen (T159)", async () => {
  const app = await open("./view.fixture.tsx", { width: 320, height: 640, platform: "ios", ...NOON });
  await app.host.send("soon");
  await app.waitUntil(() => blocks(app).some((l) => l.startsWith("Soon ")));
  const week = app.layout("id:automations-week")!;
  expect(week.x).toBeGreaterThanOrEqual(0);
  expect(week.x + week.width).toBeLessThanOrEqual(320);
});

test("without automations the page is one line, with the page's only New key beside it on the desktop and none on a phone; no week and no machine names (A89, T185)", async () => {
  for (const [view, keys] of [[VIEW, 1], [{ width: 320, height: 640, platform: "ios" } as const, 0]] as const) {
    const app = await open("./view.fixture.tsx", view);
    await app.host.send("second");
    await app.waitFor("id:automations-empty");
    expect(app.texts().filter((text) => !text.startsWith("log:"))).toEqual(["Automations", "No automations"]);
    expect([app.count("id:automations-new"), app.count("id:automations-week")]).toEqual([keys, 0]);
    if (keys === 0) continue;
    const [line, key] = [app.layout("id:automations-empty")!, app.layout("id:automations-new")!];
    expect(key.x).toBeGreaterThan(line.x + line.width);
    expect(Math.abs(key.y + key.height / 2 - line.y - line.height / 2)).toBeLessThanOrEqual(1);
    await app.press("id:automations-new");
    await app.waitFor("id:automation-new");
    expect([app.count("id:automations-empty"), app.count("id:automations-new")]).toEqual([0, 0]);
  }
});

test("a machine that fails or pauses and then goes offline with no automations leaves the one empty line, not a blank page (T185)", async () => {
  for (const [view, keys] of [[VIEW, 1], [{ width: 320, height: 640, platform: "ios" } as const, 0]] as const)
    for (const [send, line] of [["second-core", "id:automations-failed:l"], ["second-halted", "id:automations-halted:l"]] as const) {
      const app = await open("./view.fixture.tsx", view);
      await app.host.send("second");
      await app.host.send(send);
      await app.waitFor(line);
      expect([app.count("id:automations-empty"), app.count("id:automations-new")]).toEqual([0, keys]);
      await app.host.send("second-offline");
      await app.waitFor("id:automations-empty");
      expect([app.count(line), app.count("id:automations-new")]).toEqual([0, keys]);
    }
});

test("with several machines a row names its machine beside the folder and a failed list names it in its line; neither has a line of its own, and New is in the title (T185)", async () => {
  const app = await open("./view.fixture.tsx", VIEW);
  await app.host.send("weekly");
  await app.waitFor("id:automation-row:w");
  expect(app.count("id:automation-machine:w")).toBe(0);
  await app.host.send("second");
  await app.waitFor("id:automation-machine:w");
  await app.host.send("second-core");
  await app.waitFor("id:automations-failed:l");
  expect(app.accessibility("id:automations-failed:l")!.name).toBe("Local · Failed to load automations: timed out");
  expect(app.texts().filter((text) => text === "Mac" || text === "Local")).toEqual([]);
  expect([app.shows("text:· Mac"), app.count("id:automations-empty"), app.count("id:automations-new")]).toEqual([true, 0, 1]);
});

test("each row's mute key shows on hover or focus, stays shown while muted, and reports a failed save under the row (T168)", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  await app.waitFor("id:automation:a1");
  expect(app.viewStyle("id:automation-mute-key:a1")!.opacity).toBe(0);
  expect(app.viewStyle("id:automation-mute-key:a2")!.opacity).toBe(0);
  for (let i = 0; i < 60 && app.viewStyle("id:automation-mute-key:a2")!.opacity === 0; i++) await app.keyboard.press("tab");
  expect(app.viewStyle("id:automation-mute-key:a2")!.opacity).toBe(1);
  await app.keyboard.press("tab");
  expect(app.viewStyle("id:automation-mute-key:a2")!.opacity).toBe(1);
  await app.hover("id:automation-row:a1");
  await app.waitUntil(() => app.viewStyle("id:automation-mute-key:a1")!.opacity === 1);
  expect(app.accessibility("id:automation-mute:a1")!.label).toBe("Mute notifications for Nightly tests");
  await app.press("id:automation-mute:a1");
  await app.waitUntil(() => app.accessibility("id:automation-mute:a1")!.label === "Unmute notifications for Nightly tests");
  expect(log(app)).toContain("mute:a1:true");
  expect(app.shows("id:automation-editor")).toBe(false);
  await app.hover("id:automation-row:a2");
  await app.wait(300);
  expect(app.viewStyle("id:automation-mute-key:a1")!.opacity).toBe(1);
  expect(app.viewStyle("id:automation-mute-key:a2")!.opacity).toBe(1);
  await app.host.send("fail");
  await app.press("id:automation-mute:a2");
  await app.waitFor("id:automation-switch-error:a2");
  expect(app.shows("text:Failed to save mute setting: disk full")).toBe(true);
  expect(app.accessibility("id:automation-mute:a2")!.label).toBe("Mute notifications for Triage");
});

test("T208: opening a row reads the machine's agents once and closing it reads nothing; a phone, whose editor picks no agent, never reads them", async () => {
  const app = await open("./Automations.fixture.tsx", VIEW);
  await app.press("id:automations");
  const reads = (a: typeof app) => log(a).filter((s) => s === "agents:local").length;
  await app.press("id:automation-row:a1");
  await app.waitFor("id:automation-editor");
  expect(reads(app)).toBe(1);
  await app.press("id:automation-row:a1");
  await app.waitUntil(() => app.count("id:automation-editor") === 0);
  expect(reads(app)).toBe(1);

  const phone = await open("./view.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await phone.host.send("weekly");
  await phone.press("id:automation-row:w");
  await phone.waitFor("id:automation-editor");
  expect(log(phone).filter((s) => s.startsWith("agents:"))).toEqual([]);
});
