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

function parseScrollState(app: App): { start: number; mid: number; end: number } | null {
  for (const s of app.texts()) {
    const err = /^scroll:err:(.+)$/.exec(s);
    if (err) throw new Error(`perf: scroll measurement failed: ${err[1]}`);
    const ok = /^scroll:done:(\d+):(\d+):(\d+)$/.exec(s);
    if (ok) return { start: Number(ok[1]), mid: Number(ok[2]), end: Number(ok[3]) };
  }
  return null;
}

test(
  "acceptance 22: streaming conversation flow continuous round-trip scroll and FloatPanel open/expand/tab/close frame cost",
  async () => {
    const app = await open("./t46_perf_omarchy.fixture.tsx", { width: 1024, height: 720 });
    await app.waitFor("id:perf-start", { timeout: 15000 });
    await app.waitFor("id:perf-scroll", { timeout: 15000 });
    await app.waitFor("id:panel-toggle", { timeout: 15000 });

    // Start live 20 Hz streaming into the conversation flow and verify Flow itself renders live tokens.
    await app.press("id:perf-start");
    await app.waitUntil(() => (renderedFlowToken(app) ?? 0) >= 3, { timeout: 10000 });
    const n0 = requireRenderedFlowToken(app);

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
    await app.waitUntil(() => (renderedFlowToken(app) ?? 0) >= n0 + 30, { timeout: 10000 });
    const n1 = requireRenderedFlowToken(app);
    expect(n1 - n0).toBeGreaterThanOrEqual(30);
    // Let the trailing 1-second nsh::fps window flush cleanly before starting the next @@perf scenario.
    await app.wait(1100);

    // Scenario 2: FloatPanel open, expand/restore, tab switch, and close cycles while Flow keeps rendering live tokens.
    console.log("@@perf stream_panel");
    let prevToken = requireRenderedFlowToken(app);
    for (let cycle = 0; cycle < 2; cycle++) {
      await app.press("id:panel-toggle");
      await app.waitFor("id:panel-close", { timeout: 5000 });
      const beforeBox = app.layout("id:float-panel");
      expect(beforeBox).not.toBeNull();
      const beforeW = beforeBox!.width;
      await app.press("id:panel-size");
      await app.waitUntil(() => Math.abs((app.layout("id:float-panel")?.width ?? beforeW) - beforeW) > 20, { timeout: 5000 });
      await app.press("id:panel-tab-files");
      await app.waitFor("id:perf-files", { timeout: 5000 });
      await app.press("id:panel-tab-followup");
      await app.waitFor("id:perf-followup", { timeout: 5000 });
      await app.press("id:panel-close");
      await app.waitUntil(() => !app.shows("id:panel-close") && app.shows("id:panel-toggle"), { timeout: 5000 });
      await app.waitUntil(() => (renderedFlowToken(app) ?? 0) >= prevToken + 10, { timeout: 10000 });
      prevToken = requireRenderedFlowToken(app);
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
