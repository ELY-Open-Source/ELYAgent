import { expect, open, test, type App } from "nsh/test";

const SETTLE = 1000;
const COLLECT = 2000;
const SHOTS = "../../.tmp/exp7-shots";

async function shot(app: App, name: string, selectors: string[]): Promise<void> {
  const boxes = Object.fromEntries(["id:scene-root", ...selectors].map((s) => [s, app.layout(s)]));
  await app.screenshot(`${SHOTS}/${name}.png`);
  console.log(`@@shot ${name} ${JSON.stringify(boxes)}`);
}

async function burst(app: App, name: string, step: Promise<void>): Promise<void> {
  const shots = (async () => {
    for (let i = 0; i < 6; i++) await shot(app, `${name}_${i}`, ["id:morph-stage"]);
  })();
  await Promise.all([step, shots]);
}

function rows(app: App): number {
  return Number((app.texts().find((t) => t.startsWith("ROWS:")) ?? "ROWS:0").slice(5));
}

test("list: 10000 rows auto-scroll while appending", async () => {
  const app = await open("./App.tsx", { storage: { scene: "list" }, width: 1024, height: 720 });
  await app.waitFor("ROWS:10000");
  await app.press("id:btn-append");
  await app.waitUntil(() => rows(app) >= 10_015);
  await app.wait(SETTLE);
  console.log("@@perf list_10k_append");
  await app.press("id:btn-scroll");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("SCROLL:")), { timeout: 8000 });
  console.log("@@perf -");
  const [offset, frames, rows0, rows1] = app.texts().find((t) => t.startsWith("SCROLL:"))!.slice(7).split(":").map(Number);
  const shown = app.texts().filter((t) => t.startsWith("Event #")).map((t) => Number(t.slice(7)));
  const top = Math.floor(offset / 48) + 1;
  const bottom = Math.min(Math.ceil((offset + app.layout("id:virtual-list").height) / 48), rows1);
  const visible = Array.from({ length: bottom - top + 1 }, (_, i) => top + i);
  console.log(`@@list offset=${offset} frames=${frames} rows=${rows0}->${rows1} shown=${Math.min(...shown)}..${Math.max(...shown)} visible=${top}..${top + visible.length - 1}`);
  expect(offset).toBeGreaterThan(4500);
  expect(rows1 - rows0).toBeGreaterThanOrEqual(60);
  expect(visible.length).toBeGreaterThan(10);
  expect(visible.every((n) => shown.includes(n))).toBe(true);
  await app.wait(COLLECT);
});

test("morph: button to panel, interrupted, dragged and released", async () => {
  const app = await open("./App.tsx", { storage: { scene: "morph" }, width: 1024, height: 720 });
  await app.waitFor("MORPH:CLOSED:0");
  await app.wait(SETTLE);
  await shot(app, "morph_closed", ["id:morph-stage", "id:morph-fab"]);
  console.log("@@perf morph_panel");
  await burst(app, "morph_opening", app.press("id:morph-fab"));
  await app.wait(800);
  await burst(app, "morph_closing", app.press("id:morph-toggle"));
  await app.wait(800);
  await burst(app, "morph_interrupt", app.press("id:morph-interrupt"));
  await app.waitFor("id:morph-fab");
  await app.wait(800);
  await app.press("id:morph-fab");
  await app.waitFor("id:morph-panel");
  await app.wait(800);
  await shot(app, "morph_open", ["id:morph-stage", "id:morph-panel"]);
  await app.dragAndHold("id:morph-panel", { y: 50 });
  await shot(app, "morph_drag", ["id:morph-stage"]);
  await app.drop();
  await app.wait(800);
  await shot(app, "morph_release", ["id:morph-stage"]);
  await app.drag("id:morph-panel", { y: 120 });
  await app.waitFor("id:morph-fab");
  console.log("@@perf -");
  await app.wait(COLLECT);
  await shot(app, "morph_closed_end", ["id:morph-stage", "id:morph-fab"]);
  expect(app.shows("MORPH:CLOSED:6")).toBe(true);
});

test("metaball: bridge drawn while stretched, gone when split", async () => {
  const app = await open("./App.tsx", { storage: { scene: "metaball" }, width: 1024, height: 720 });
  await app.waitFor("META:FUSED");
  await app.wait(SETTLE);
  await shot(app, "meta_fused", ["id:meta-surface"]);
  await app.dragAndHold("id:meta-surface", { x: 60 });
  await shot(app, "meta_bridge", ["id:meta-surface"]);
  await app.drop();
  await app.wait(900);
  console.log("@@perf metaball_bridge");
  await app.press("id:meta-split");
  await app.wait(180);
  await app.press("id:meta-fuse");
  await app.wait(180);
  await app.press("id:meta-split");
  await app.wait(450);
  await app.drag("id:meta-surface", { x: 90 });
  await app.wait(300);
  await app.press("id:meta-split");
  console.log("@@perf -");
  await app.wait(COLLECT);
  await shot(app, "meta_split", ["id:meta-surface"]);
  expect(app.shows("META:SPLIT")).toBe(true);
  await app.press("id:meta-fuse");
  await app.wait(900);
  expect(app.shows("META:FUSED")).toBe(true);
});
