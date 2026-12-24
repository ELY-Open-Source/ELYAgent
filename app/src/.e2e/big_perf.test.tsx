import { open, test, type App } from "nsh/test";

const press = (id: string) => (app: App) => app.press(`id:${id}`);
const wheel = (id: string) => (app: App) => app.wheel(`id:${id}`, { y: 400 });
/** What the driver does on a scene once its own changes are timed. */
const STEPS: Record<string, { name: string; times: number; run: (app: App) => Promise<unknown> }[]> = {
  "files:flat": [{ name: "wheel", times: 30, run: wheel("files-tree") }, { name: "refresh", times: 8, run: press("files-refresh") }],
  "files:deep": [
    { name: "fold", times: 20, run: press("files-row-t:dir00") },
    { name: "wheel", times: 30, run: wheel("files-tree") },
    { name: "refresh", times: 4, run: press("files-refresh") },
  ],
  "changes:files": [{ name: "wheel", times: 30, run: wheel("changes-list") }],
  "changes:lines": [{ name: "wheel", times: 30, run: wheel("changes-list") }],
  "card:": [{ name: "unfold", times: 6, run: press("changes-file:1:src/f0.ts") }],
  "tool:terminal": [{ name: "unfold", times: 8, run: press("tool:t") }],
  "tool:output": [{ name: "unfold", times: 8, run: press("tool:t") }],
  "answer:prose": [{ name: "wheel", times: 20, run: async (app) => app.wheel("id:scene", { y: -400 }) }],
  "skills:": [{ name: "wheel", times: 20, run: wheel("page") }],
  "models:": [{ name: "wheel", times: 20, run: wheel("page") }],
  "mcp:": [{ name: "wheel", times: 20, run: wheel("page") }],
  "workflows:": [{ name: "wheel", times: 20, run: wheel("page") }],
  "followups:": [{ name: "wheel", times: 20, run: async (app) => app.wheel("id:followup-list", { y: -400 }) }],
};

const ALL = [
  "composer:text:1000", "composer:text:10000", "composer:text:100000", "composer:text:1000000", "composer:at:1000", "composer:at:100000", "composer:at:1000000", "composer:slash:1000", "composer:slash:100000", "composer:slash:1000000",
  "composer:stored:1000", "composer:stored:1000000", "composer:queue:5", "composer:queue:200", "composer:attach:2", "composer:attach:50",
  "files:flat:100", "files:flat:5000", "files:flat:20000", "files:deep:1000", "files:deep:20000",
  "changes:files:10", "changes:files:500", "changes:lines:400", "changes:lines:20000", "card::10", "card::500",
  "answer:prose:10000", "answer:prose:1000000", "answer:code:10000", "answer:code:1000000", "answer:table:10000", "answer:table:1000000", "answer:list:10000", "answer:list:1000000",
  "tool:terminal:10000", "tool:terminal:1000000", "tool:output:1000000",
  "models::20", "models::500", "skills::20", "skills::500", "workflows::5", "workflows::100", "mcp::5", "mcp::100", "automations::10", "automations::200",
  "followups::10", "followups::500", "workers::5", "workers::50", "machines::2", "machines::20",
];

/** Run with `--release` on an idle machine; numbers are the middle and the 95th percentile, `busy` the longest the main thread was held. */
for (const perf of ALL) {
  test(`T214: large data: ${perf}`, async () => {
    const app = await open("./big_perf.fixture.tsx", { width: 1000, height: 800, platform: "linux", host: {}, reducedMotion: true, storage: { perf } });
    await app.waitUntil(() => app.texts().some((x) => x.startsWith("DONE")), { timeout: 170_000 });
    console.info(app.texts().find((x) => x.startsWith("DONE")));
    for (const step of STEPS[perf.slice(0, perf.lastIndexOf(":"))] ?? []) {
      await app.host.send("lap");
      for (let i = 0; i < step.times; i++) {
        await step.run(app);
        await app.wait(40);
        await app.host.send("lap");
      }
      await app.host.send("laps", step.name);
      await app.waitUntil(() => app.texts().some((x) => x.startsWith(`LAPS ${step.name}`)));
      console.info(perf, app.texts().find((x) => x.startsWith("LAPS")));
    }
  }, 180_000);
}
