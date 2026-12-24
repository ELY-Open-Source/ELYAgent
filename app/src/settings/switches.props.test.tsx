import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const REVIEW = "skill-toggle:/work/api/.agents/skills/lint" as const;
/** Each page's switch, what opens the page, and how many Tabs lead to the switch. */
const PAGES = [
  { entry: "./SkillsPage.fixture.tsx", id: REVIEW, first: null, tabs: 6 },
  { entry: "./McpPage.fixture.tsx", id: "mcp-toggle:docs", first: null, tabs: 7 },
  { entry: "../automations/Automations.fixture.tsx", id: "automation-toggle:a2", first: "automations", tabs: 14 },
] as const;

test("I65 property: a skill's, an MCP server's and an automation's switch each keep the keyboard focus while their change is on its way: Return meanwhile does nothing, and each Return after it switches once more", async () => {
  const seen = tally("skill-toggle:/work/api/.agents/skills/lint", "mcp-toggle:docs", "automation-toggle:a2", "Return meanwhile");
  await forAll(9, async (rng, log) => {
    const page = rng.pick(PAGES);
    log.push(page.id);
    const app = await open(page.entry, { width: 1100, height: 1000, platform: "windows" });
    if (page.first) await app.press(`id:${page.first}`);
    await app.waitFor(`id:${page.id}`);
    const now = () => app.accessibility(`id:${page.id}`)!;
    let on = String(now().checked);
    for (let i = 0; i < page.tabs; i++) await app.keyboard.press("tab");
    for (let round = 0; round < 5; round++) {
      await app.host.send("hold");
      await app.keyboard.press("enter");
      expect([log.join(), now().busy, now().disabled, now().checked]).toEqual([log.join(), true, false, on]);
      const extra = rng.int(0, 2);
      log.push(`${extra} meanwhile`);
      let ignored = 0;
      for (let i = 0; i < extra; i++) {
        const pressed = await app.keyboard.press("enter").then(() => true);
        expect([log.join(), now().busy, now().checked]).toEqual([log.join(), true, on]);
        if (pressed && now().busy && now().checked === on) ignored++;
      }
      await app.host.send("release");
      const was = on;
      on = on === "true" ? "false" : "true";
      await app.waitUntil(() => !now().busy && now().checked === on);
      seen.saw(page.id, now().checked !== was);
      seen.saw("Return meanwhile", ignored);
    }
  });
  seen.all();
});

test("I65: on a phone a skill's switch pressed again while its change is on its way sends nothing more, and says it is busy rather than off", async () => {
  for (const platform of ["ios", "android"] as const) {
    const app = await open("./SkillsPage.fixture.tsx", { width: 390, height: 844, platform });
    await app.waitFor(`id:${REVIEW}`);
    const now = () => app.accessibility(`id:${REVIEW}`)!;
    await app.host.send("hold");
    await app.press(`id:${REVIEW}`);
    expect([now().busy, now().disabled]).toEqual([true, false]);
    for (let i = 0; i < 3; i++) await app.press(`id:${REVIEW}`);
    await app.host.send("release");
    await app.waitUntil(() => !now().busy && now().checked === "false");
    expect(app.texts().find((x) => x.startsWith("log:"))!.split("|").filter((x) => x.startsWith("switch:")).length).toBe(1);
  }
});
