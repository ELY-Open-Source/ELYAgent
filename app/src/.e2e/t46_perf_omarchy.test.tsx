import { expect, open, test, type App } from "nsh/test";

function requireStreamCount(app: App): number {
  for (const s of app.texts()) {
    const m = /^stream:(\d+)$/.exec(s);
    if (m) return Number(m[1]);
  }
  throw new Error("perf: stream:<n> counter not rendered");
}

function renderedFlowToken(app: App): number | null {
  let max: number | null = null;
  for (const s of app.texts()) {
    for (const m of s.matchAll(/\btoken-(\d+)\b/g)) {
      const n = Number(m[1]);
      if (max === null || n > max) max = n;
    }
  }
  return max;
}

function requireRenderedFlowToken(app: App): number {
  const n = renderedFlowToken(app);
  if (n === null) throw new Error("perf: no rendered token-<n> found in Flow");
  return n;
}

function dockSpan(app: App): { cycle: number; opened: number; closed: number } {
  for (const s of app.texts()) {
    const m = /^dock:(\d+):(\d+):(\d+)$/.exec(s);
    if (m) return { cycle: Number(m[1]), opened: Number(m[2]), closed: Number(m[3]) };
  }
  throw new Error("perf: dock:<cycle>:<opened>:<closed> not rendered");
}

function parseScrollState(app: App): { start: number; mid: number; end: number; s0: number; s1: number } | null {
  for (const s of app.texts()) {
    const err = /^scroll:err:(.+)$/.exec(s);
    if (err) throw new Error(`perf: scroll measurement failed: ${err[1]}`);
    const ok = /^scroll:done:(\d+):(\d+):(\d+):(\d+):(\d+)$/.exec(s);
    if (ok) return { start: Number(ok[1]), mid: Number(ok[2]), end: Number(ok[3]), s0: Number(ok[4]), s1: Number(ok[5]) };
  }
  return null;
}

test(
  "acceptance 22: streaming conversation flow continuous round-trip scroll and docked panel open/resize/tab/close frame cost",
  async () => {
    const app = await open("./t46_perf_omarchy.fixture.tsx", { width: 1024, height: 720 });
    await app.waitFor("id:perf-start", { timeout: 15000 });
    await app.waitFor("id:perf-scroll", { timeout: 15000 });
    await app.waitFor("id:panel-toggle", { timeout: 15000 });

    // Start live 20 Hz streaming into the conversation flow and verify Flow itself renders live tokens.
    await app.press("id:perf-start");
    await app.waitUntil(() => (renderedFlowToken(app) ?? 0) >= 3, { timeout: 10000 });

    // Scenario 1: continuous 4.5s vsync-driven round-trip scroll while live streaming keeps appending to Flow.
    await app.press("id:perf-scroll");
    await app.waitUntil(() => parseScrollState(app) !== null, { timeout: 20000 });
    const scrolled = parseScrollState(app)!;
    expect(scrolled.start).toBeGreaterThanOrEqual(0);
    expect(scrolled.mid).toBeGreaterThanOrEqual(0);
    expect(scrolled.end).toBeGreaterThanOrEqual(0);
    expect(scrolled.start - scrolled.mid).toBeGreaterThanOrEqual(20);
    expect(scrolled.end - scrolled.mid).toBeGreaterThanOrEqual(20);
    expect(Math.abs(scrolled.end - scrolled.start)).toBeLessThanOrEqual(8);
    // Tokens appended inside the scroll window are counted at its edges; Flow then has to render the last one.
    expect(scrolled.s1 - scrolled.s0).toBeGreaterThanOrEqual(30);
    await app.waitUntil(() => (renderedFlowToken(app) ?? 0) >= scrolled.s1, { timeout: 10000 });
    const n1 = scrolled.s1;
    // Let the trailing 1-second nsh::fps window flush cleanly before starting the next @@perf scenario.
    await app.wait(1100);

    // Scenario 2: docked panel open, resize, tab switch, and close cycles while Flow keeps rendering live tokens.
    console.log("@@perf stream_panel");
    for (let cycle = 1; cycle <= 2; cycle++) {
      await app.press("id:panel-toggle");
      await app.waitFor("id:dock-panel", { timeout: 5000 });
      const beforeW = app.layout("id:dock-panel")!.width;
      await app.drag("id:panel-resize", { x: -80 });
      await app.waitUntil(() => Math.abs((app.layout("id:dock-panel")?.width ?? beforeW) - beforeW) > 20, { timeout: 5000 });
      await app.press("id:panel-tab-files");
      await app.waitFor("id:perf-files", { timeout: 5000 });
      await app.press("id:panel-tab-followup");
      await app.waitFor("id:perf-followup", { timeout: 5000 });
      await app.press("id:panel-toggle");
      await app.waitUntil(() => !app.shows("id:dock-panel"), { timeout: 5000 });
      // The fixture counts tokens at the open and close presses, so the span holds only what streamed while the panel was up.
      await app.waitUntil(() => dockSpan(app).cycle === cycle, { timeout: 5000 });
      const { opened, closed } = dockSpan(app);
      expect(closed - opened).toBeGreaterThanOrEqual(10);
      await app.waitUntil(() => (renderedFlowToken(app) ?? 0) >= closed, { timeout: 10000 });
    }
    console.log("@@perf -");
    // Let the trailing 1-second nsh::fps window flush cleanly before stopping streaming.
    await app.wait(1100);

    await app.press("id:perf-stop");
    const finalStream = requireStreamCount(app);
    await app.waitUntil(() => renderedFlowToken(app) === finalStream, { timeout: 10000 });
    expect(requireRenderedFlowToken(app)).toBe(finalStream);
    expect(finalStream).toBeGreaterThanOrEqual(n1 + 20);
  },
  120_000,
);
