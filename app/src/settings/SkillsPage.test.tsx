import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 820, platform: "windows" } as const;
type App = Awaited<ReturnType<typeof open>>;
const log = (app: App) => app.texts().find((s) => s.startsWith("log:"))!;
/** Whether the view `id` shows the text `text`. */
const says = (app: App, id: string, text: string) => {
  if (app.count(`id:${id} >> text:${text}`) > 0) return true;
  const at = app.layout(`id:${id}`);
  return at !== null && JSON.stringify(at) === JSON.stringify(app.layout(`text:${text}`));
};
const USER_REVIEW = "/home/me/.agents/skills/review";
const APP_REVIEW = "/work/app/.agents/skills/review";
const on = (app: App, path: string) => app.accessibility(`id:skill-toggle:${path}`)!.checked;
const ready = async () => {
  const app = await open("./SkillsPage.fixture.tsx", VIEW);
  await app.waitFor(`id:skill:${USER_REVIEW}`);
  return app;
};

/** The skill's switch takes a press: it is neither off nor waiting for Core. */
const can = (app: App, path: string) => {
  const at = app.accessibility(`id:skill-toggle:${path}`)!;
  return !at.disabled && !at.busy;
};

test("skills group by source, the user's first and then each folder, with name, problem and switch; only a folder has a heading (T132, T192)", async () => {
  const app = await ready();
  const top = (id: string) => app.layout(`id:${id}`)!.y;
  expect(top("skills-group:user")).toBeLessThan(top("skills-group:/work/api"));
  expect(top("skills-group:/work/api")).toBeLessThan(top("skills-group:/work/app"));
  const shown = app.texts();
  expect(shown.slice(shown.indexOf("Claude Code") + 1, shown.indexOf("/work/api"))).toEqual(["broken", "Unusable: SKILL.md has no name", "review"]);
  expect(shown.indexOf("/work/api")).toBeLessThan(shown.indexOf("/work/app"));
  expect(says(app, "skill-problem:/home/me/.agents/skills/broken", "Unusable: SKILL.md has no name")).toBe(true);
  expect(app.shows("id:skill-toggle:/home/me/.agents/skills/broken")).toBe(false);
  expect(on(app, "/work/app/.agents/skills/deploy")).toBe("false");
  expect(app.accessibility(`id:skill-toggle:${APP_REVIEW}`)!.label).toBe("Enable review");
});

test("a switch reads the list again once Core answers; until then the row stays and every switch waits (T132)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.press(`id:skill-toggle:${APP_REVIEW}`);
  await app.wait(100);
  expect(on(app, APP_REVIEW)).toBe("true");
  expect(can(app, "/work/api/.agents/skills/lint")).toBe(false);
  await app.host.send("release");
  await app.waitUntil(() => on(app, USER_REVIEW) === "false");
  expect(on(app, APP_REVIEW)).toBe("false");
  expect(on(app, "/work/api/.agents/skills/lint")).toBe("true");
  expect(log(app)).toBe("log:list:local|switch:local:review:false|list:local");
  await app.press(`id:skill-toggle:${USER_REVIEW}`);
  await app.waitUntil(() => on(app, APP_REVIEW) === "true");
});

test("a failed switch says why on its row, through the list read after it, until that row switches again (T132)", async () => {
  const app = await ready();
  const LINT = "/work/api/.agents/skills/lint";
  await app.host.send("fail");
  await app.press(`id:skill-toggle:${LINT}`);
  await app.waitFor(`id:skill-error:${LINT}`);
  await app.waitUntil(() => log(app) === "log:list:local|switch:local:lint:false|list:local");
  await app.waitUntil(() => can(app, `${LINT}`));
  expect(app.count(`id:skill-error:${LINT} >> text:write skills.json: disk full`)).toBe(1);
  expect(app.count(`id:skill-error:${LINT} >> text:Request failed`)).toBe(1);
  expect(on(app, LINT)).toBe("true");
  await app.press(`id:skill-toggle:${LINT}`);
  await app.waitUntil(() => on(app, LINT) === "false");
  expect(app.shows(`id:skill-error:${LINT}`)).toBe(false);
});

test("a failed list says why and leaves the switches off (T132)", async () => {
  const app = await ready();
  await app.host.send("fail-list");
  await app.host.send("offline");
  expect(says(app, "skills-offline", "Machine offline")).toBe(true);
  expect(can(app, `${APP_REVIEW}`)).toBe(false);
  await app.host.send("online");
  await app.waitFor("id:skills-error");
  expect(app.count("id:skills-error >> text:read skills.json: denied")).toBe(1);
  expect(can(app, `${APP_REVIEW}`)).toBe(false);
});

test("coming back online reads the list again (T132)", async () => {
  const app = await ready();
  await app.host.send("offline");
  await app.host.send("added");
  await app.host.send("online");
  await app.waitFor("id:skill:/work/app/.agents/skills/new");
  expect(log(app)).toBe("log:list:local|list:local");
});

test("a machine with no skills says it has none (T132)", async () => {
  const app = await ready();
  await app.host.send("none");
  await app.host.send("offline");
  await app.host.send("online");
  await app.waitFor("id:skills-empty");
  expect(says(app, "skills-empty", "No skills")).toBe(true);
});

test("a switch that lands after the page moved to another machine changes nothing there; back on the first machine, the row shows Core's value (T132)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.press(`id:skill-toggle:${APP_REVIEW}`);
  await app.host.send("remote");
  await app.host.send("release-one");
  await app.waitFor("id:skill:/home/far/.agents/skills/review");
  await app.host.send("release");
  await app.waitUntil(() => log(app) === "log:list:local|list:remote|switch:local:review:false");
  expect(on(app, "/home/far/.agents/skills/review")).toBe("true");
  await app.host.send("local");
  await app.waitFor(`id:skill:${APP_REVIEW}`);
  await app.waitUntil(() => can(app, `${APP_REVIEW}`));
  expect(on(app, APP_REVIEW)).toBe("false");
});

test("leaving the page or the machine while a switch is in flight and coming back reads the list after it lands (T132)", async () => {
  for (const [away, back] of [["remote", "local"], ["hide", "show"]]) {
    const app = await ready();
    await app.host.send("hold");
    await app.press(`id:skill-toggle:${APP_REVIEW}`);
    await app.host.send(away);
    await app.host.send(back);
    await app.host.send("release");
    await app.waitUntil(() => log(app).endsWith("list:local") && log(app).indexOf("switch:local:review:false") < log(app).lastIndexOf("list:local"));
    await app.waitUntil(() => can(app, `${APP_REVIEW}`));
    expect(on(app, APP_REVIEW)).toBe("false");
  }
});

test("a switch cut off by a disconnect fails on its row, reads nothing on the dead link and reads once after the reconnect (T132)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.press(`id:skill-toggle:${APP_REVIEW}`);
  await app.host.send("offline");
  await app.waitFor(`id:skill-error:${APP_REVIEW}`);
  await app.host.send("release");
  await app.wait(100);
  expect(log(app)).toBe("log:list:local|switch:local:review:false");
  await app.host.send("online");
  await app.waitUntil(() => log(app) === "log:list:local|switch:local:review:false|list:local");
  await app.waitUntil(() => on(app, APP_REVIEW) === "false");
  expect(app.count(`id:skill-error:${APP_REVIEW} >> text:core: connection closed`)).toBe(1);
});

test("after a reconnect the switches wait for the new list (T132)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.host.send("offline");
  await app.host.send("online");
  await app.wait(100);
  expect(can(app, `${APP_REVIEW}`)).toBe(false);
  await app.host.send("release");
  await app.waitUntil(() => can(app, `${APP_REVIEW}`));
  expect(on(app, APP_REVIEW)).toBe("true");
});

test("of two lists read across reconnects, only the later one shows, whatever order they land in (T132)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.host.send("offline");
  await app.host.send("online");
  await app.host.send("added");
  await app.host.send("offline");
  await app.host.send("online");
  await app.host.send("release-one");
  await app.waitFor("id:skill:/work/app/.agents/skills/new");
  await app.host.send("release");
  await app.wait(100);
  expect(app.shows("id:skill:/work/app/.agents/skills/new")).toBe(true);
});

test("of two lists of one machine on one link, only the later one shows, whatever order they land in (T132)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.host.send("remote");
  await app.host.send("local");
  await app.host.send("remote");
  await app.host.send("added");
  await app.host.send("local");
  await app.host.send("release-one");
  await app.waitFor("id:skill:/work/app/.agents/skills/new");
  await app.host.send("release");
  await app.waitUntil(() => log(app) === "log:list:local|list:local|list:remote|list:local|list:remote");
  expect(app.shows("id:skill:/work/app/.agents/skills/new")).toBe(true);
});

test("a switch that fails after the page was left shows its reason on the row when the page or the machine comes back (T132)", async () => {
  for (const [away, back] of [["hide", "show"], ["remote", "local"]]) {
    const app = await ready();
    await app.host.send("hold");
    await app.host.send("fail");
    await app.press(`id:skill-toggle:${APP_REVIEW}`);
    await app.host.send(away);
    await app.host.send(back);
    await app.host.send("release");
    await app.waitFor(`id:skill-error:${APP_REVIEW}`);
    await app.waitUntil(() => can(app, `${APP_REVIEW}`));
    expect(app.count(`id:skill-error:${APP_REVIEW} >> text:write skills.json: disk full`)).toBe(1);
    expect(on(app, APP_REVIEW)).toBe("true");
  }
});

test("one tab per enabled agent; a tab lists that agent's skills and says it has none when empty (T158)", async () => {
  const app = await ready();
  expect(app.count("id:skills-agent:codex")).toBe(1);
  expect(app.count("id:skills-agent:claude")).toBe(1);
  await app.press("id:skills-agent:claude");
  await app.waitFor("id:skill:/home/me/.claude/skills/draw");
  expect(app.count(`id:skill:${USER_REVIEW}`)).toBe(0);
  expect(log(app)).toContain("list:local:claude");
  await app.press("id:skills-agent:codex");
  await app.waitFor(`id:skill:${USER_REVIEW}`);
  expect(app.count("id:skill:/home/me/.claude/skills/draw")).toBe(0);
  await app.host.send("claude-none");
  await app.press("id:skills-agent:claude");
  await app.waitFor("id:skills-empty");
  expect(says(app, "skills-empty", "No skills")).toBe(true);
});

test("a disabled tab falls back to the first agent, and with none enabled the page says so (T158)", async () => {
  const app = await ready();
  await app.press("id:skills-agent:claude");
  await app.waitFor("id:skill:/home/me/.claude/skills/draw");
  await app.host.send("claude-off");
  await app.waitFor(`id:skill:${USER_REVIEW}`);
  expect(app.count("id:skills-agent:claude")).toBe(0);
  await app.host.send("no-agents");
  await app.waitFor("id:skills-no-agents");
  expect(says(app, "skills-no-agents", "No agents enabled.")).toBe(true);
  expect(app.count("id:skills-agent-pill")).toBe(0);
});

test("with ten agents on a narrow window every tab can be reached and picked (T158)", async () => {
  const app = await open("./SkillsPage.fixture.tsx", { width: 360, height: 700, platform: "windows" });
  await app.waitFor(`id:skill:${USER_REVIEW}`);
  await app.host.send("many");
  await app.waitFor("id:skills-agent:droid");
  const box = app.layout("id:skills-agents")!;
  const before = app.layout("id:skills-agent:droid")!;
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  expect(before.x).toBeGreaterThan(box.x + box.width);
  await app.scroll("id:skills-agents", before.x + before.width - box.x - box.width);
  await app.press("id:skills-agent:droid");
  await app.waitFor(`id:skill:${USER_REVIEW}`);
  const tab = app.layout("id:skills-agent:droid")!;
  expect(tab.x).toBeGreaterThanOrEqual(box.x);
  expect(tab.x + tab.width).toBeLessThanOrEqual(box.x + box.width + 1);
  expect(app.accessibility("id:skills-agent:droid")!.selected).toBe(true);
});

const expanded = (app: App, path: string) => app.accessibility(`id:skill-name:${path}`)!.expanded;

test("a row holds back its description until its name is pressed, on the desktop and on a phone (T192)", async () => {
  for (const [platform, width] of [["windows", 1024], ["ios", 390]] as const) {
    const app = await open("./SkillsPage.fixture.tsx", { width, height: 820, platform });
    await app.waitFor(`id:skill:${APP_REVIEW}`);
    expect(app.count("role:switch")).toBe(4);
    expect(app.texts()).not.toContain("Review with the app's rules");
    expect(expanded(app, APP_REVIEW)).toBe(false);
    await app.press(`id:skill-name:${APP_REVIEW}`);
    expect(says(app, `skill-description:${APP_REVIEW}`, "Review with the app's rules")).toBe(true);
    expect(expanded(app, APP_REVIEW)).toBe(true);
    expect(app.shows(`id:skill-description:${USER_REVIEW}`)).toBe(false);
    await app.press(`id:skill-name:${APP_REVIEW}`);
    expect(app.shows(`id:skill-description:${APP_REVIEW}`)).toBe(false);
    expect(expanded(app, APP_REVIEW)).toBe(false);
    expect(log(app)).toBe("log:list:local");
  }
});

test("a skill without a description does not expand (T192)", async () => {
  const app = await ready();
  const name = app.accessibility("id:skill-name:/home/me/.agents/skills/broken");
  expect(name?.role === "button").toBe(false);
  expect(name?.expanded ?? null).toBe(null);
  expect(app.count("role:button[broken]")).toBe(0);
});

test("resting the pointer on a name shows its description, and an open row does not repeat it (T192)", async () => {
  const app = await ready();
  const times = () => app.texts().filter((s) => s === "Review with the app's rules").length;
  await app.hover(`id:skill-name:${APP_REVIEW}`);
  await app.waitUntil(() => times() === 1);
  expect(app.shows(`id:skill-description:${APP_REVIEW}`)).toBe(false);
  await app.press(`id:skill-name:${APP_REVIEW}`);
  await app.wait(1000);
  expect(times()).toBe(1);
  await app.hover("id:skill-name:/work/app/.agents/skills/deploy");
  const long = "text:Ship the app to staging, then to production after the checks pass, and post the release notes with links to every change since the last version";
  await app.waitFor(long);
  expect(app.layout(long)!.width).toBeLessThanOrEqual(360);
  expect(app.layout(long)!.height).toBeGreaterThan(16);
});

test("the keyboard reaches a name and opens and closes its description (T192)", async () => {
  const app = await ready();
  for (const _ of ["Codex", "Claude Code", "review"]) await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  expect(expanded(app, USER_REVIEW)).toBe(true);
  expect(says(app, `skill-description:${USER_REVIEW}`, "Review a diff")).toBe(true);
  await app.keyboard.press("enter");
  expect(expanded(app, USER_REVIEW)).toBe(false);
  expect(log(app)).toBe("log:list:local");
});

test("a phone switches a skill, which Core allows from afar (A89, T192)", async () => {
  const app = await open("./SkillsPage.fixture.tsx", { width: 390, height: 820, platform: "ios" });
  await app.waitFor(`id:skill:${APP_REVIEW}`);
  const toggle = "id:skill-toggle:/work/app/.agents/skills/deploy";
  expect(app.accessibility(toggle)!.checked).toBe("false");
  await app.press(toggle);
  await app.waitUntil(() => app.accessibility(toggle)!.checked === "true");
});

for (const view of [VIEW, { width: 390, height: 844, platform: "ios" } as const])
  test(`T207: on ${view.platform} the page says that the agents are being read, and that reading them failed, instead of staying blank`, async () => {
    const app = await open("./SkillsPage.fixture.tsx", view);
    await app.waitFor(`id:skill:${USER_REVIEW}`);
    await app.host.send("agents-loading");
    await app.waitFor("id:skills-loading");
    expect([app.accessibility("id:skills-loading")!.label, app.shows("id:skills-agents-error"), app.shows("id:skills-no-agents")]).toEqual(["Loading", false, false]);
    await app.host.send("agents-failed");
    await app.waitFor("id:skills-agents-error");
    expect([app.count("id:skills-agents-error >> text:Request failed"), app.shows("id:skills-loading")]).toEqual([1, false]);
    await app.host.send("offline");
    await app.waitFor("id:skills-offline");
    expect(app.shows("id:skills-agents-error")).toBe(false);
  });
