import { cleanup, mount, signal, Text, View, type ListRef } from "nsh";
import { Flow } from "../flow/Flow";
import { DockPanel } from "../panel/DockPanel";
import { DOCK, dockMax, dockWidth, type PanelMode } from "../panel/model";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { space, type } from "../ui/tokens";

function buildInitialEvents(turns: number): ThreadEvent[] {
  const events: ThreadEvent[] = [];
  let seq = 1;
  const base = 1_700_000_000_000;
  for (let i = 1; i <= turns; i++) {
    events.push({ seq: seq++, at: base + i * 1000, type: "user", text: `Turn ${i}: inspect module ${i} and verify streaming throughput.` });
    events.push({ seq: seq++, at: base + i * 1000 + 100, type: "status", status: "running" });
    events.push({
      seq: seq++,
      at: base + i * 1000 + 200,
      type: "text",
      text: `Verified module ${i} with clean layout, zero nested borders, and contiguous sequence ${seq}.`,
    });
    events.push({ seq: seq++, at: base + i * 1000 + 300, type: "status", status: "waiting" });
  }
  events.push({ seq: seq++, at: base + (turns + 1) * 1000, type: "user", text: "Stream live benchmark output while scrolling and opening the overlay." });
  events.push({ seq: seq++, at: base + (turns + 1) * 1000 + 50, type: "status", status: "running" });
  events.push({ seq: seq++, at: base + (turns + 1) * 1000 + 100, type: "text", text: "Streaming token batch 0." });
  return events;
}

const SCROLL_HALF_MS = 2250;
const SCROLL_DISTANCE = 3600;

function PerfWorkspace() {
  const area = signal({ width: 1200, height: 800 });
  const dock = signal(false);
  const dockMode = signal<PanelMode>("changes");
  const want = signal<number>(DOCK.initial);
  const initial = buildInitialEvents(120);
  const events = signal<ThreadEvent[]>(initial);
  const chunks = signal(0);
  const scrollState = signal("scroll:idle");
  const dockSpan = signal("dock:0:0:0");
  let dockCycles = 0;
  let dockOpenedAt = 0;
  const setDock = (open: boolean) => {
    if (open === dock()) return;
    if (open) dockOpenedAt = chunks();
    else dockSpan.set(`dock:${++dockCycles}:${dockOpenedAt}:${chunks()}`);
    dock.set(open);
  };
  let nextSeq = initial.length + 1;
  let timer: ReturnType<typeof setInterval> | null = null;
  let listRef: ListRef | undefined;
  let rafId: number | null = null;

  const startStreaming = () => {
    if (timer !== null) return;
    timer = setInterval(() => {
      const n = chunks() + 1;
      chunks.set(n);
      const ev: ThreadEvent = { seq: nextSeq++, at: Date.now(), type: "text", text: ` token-${n}` };
      events.set([...events(), ev]);
    }, 50);
  };

  const stopStreaming = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  // Continuous vsync-driven round-trip scroll on Flow's List so Omarchy measures sustained native-Hz scroll + streaming.
  const startScroll = () => {
    const list = listRef;
    if (!list || rafId !== null) return;
    scrollState.set("scroll:running");
    const fail = (stage: string, detail: unknown) => {
      const msg = String(detail);
      console.error(`perf: scroll measurement failed at ${stage}:`, msg);
      scrollState.set(`scroll:err:${stage}:${msg}`);
    };
    void list.measureScrollPosition().then((startPos) => {
      if (!startPos || startPos.index < 0) {
        fail("start", "null");
        return;
      }
      const startIdx = startPos.index;
      type MidResult = { ok: true; idx: number } | { ok: false; err: string };
      let midPromise: Promise<MidResult> | null = null;
      const t0 = performance.now();
      const s0 = chunks();
      console.log("@@perf stream_scroll");
      const step = (now: number) => {
        const dt = now - t0;
        if (dt < SCROLL_HALF_MS) {
          const p = dt / SCROLL_HALF_MS;
          list.scrollToIndex({ index: startIdx, viewOffset: p * SCROLL_DISTANCE, animated: false });
          rafId = requestAnimationFrame(step);
          return;
        }
        if (midPromise === null) {
          midPromise = list.measureScrollPosition().then(
            (pos): MidResult => (pos && pos.index >= 0 ? { ok: true, idx: pos.index } : { ok: false, err: "null" }),
            (err): MidResult => ({ ok: false, err: String(err) }),
          );
        }
        if (dt < SCROLL_HALF_MS * 2) {
          const p = (dt - SCROLL_HALF_MS) / SCROLL_HALF_MS;
          list.scrollToIndex({ index: startIdx, viewOffset: (1 - p) * SCROLL_DISTANCE, animated: false });
          rafId = requestAnimationFrame(step);
          return;
        }
        rafId = null;
        console.log("@@perf -");
        const s1 = chunks();
        const midCheck = midPromise ?? Promise.resolve<MidResult>({ ok: false, err: "missing" });
        void Promise.all([midCheck, list.measureScrollPosition()]).then(([midRes, endPos]) => {
          if (!midRes.ok) {
            fail("mid", midRes.err);
            return;
          }
          if (!endPos || endPos.index < 0) {
            fail("end", "null");
            return;
          }
          list.scrollToEnd({ animated: false });
          scrollState.set(`scroll:done:${startIdx}:${midRes.idx}:${endPos.index}:${s0}:${s1}`);
        }, (err) => fail("end", err));
      };
      rafId = requestAnimationFrame(step);
    }, (err) => fail("start", err));
  };

  cleanup(() => stopStreaming());

  return (
    <View testID="perf-root" class="flex-1 bg-background" style={{ position: "relative" }} onLayout={(e) => area.set(e.bounds.size)}>
      <View style={{ flexDirection: "row", gap: space(2), padding: space(2) }}>
        <View testID="perf-start" role="button" focusable onPress={startStreaming}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>{`stream:${chunks()}`}</Text>
        </View>
        <View testID="perf-scroll" role="button" focusable onPress={startScroll}>
          <Text testID="perf-scroll-state" class="text-foreground" style={{ fontSize: type.small.size }}>{scrollState()}</Text>
        </View>
        <View testID="perf-stop" role="button" focusable onPress={stopStreaming}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size }}>stop</Text>
        </View>
        <View testID="panel-toggle" role="button" focusable onPress={() => setDock(!dock())}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size }}>panel</Text>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size }}>{dockSpan()}</Text>
        </View>
      </View>
      <View class="flex-1 flex-row" style={{ minHeight: 0 }}>
        <View class="flex-1" style={{ minHeight: 0 }}>
          <Flow
            events={events}
            status={() => "running"}
            onOpen={() => {}}
            online={() => true}
            onContinue={() => {}}
            onOlder={async () => {}}
            more={() => false}
            listRef={(r) => (listRef = r)}
          />
        </View>
        {dock() ? (
          <DockPanel
            mode={dockMode}
            onMode={(m) => dockMode.set(m)}
            width={() => dockWidth(want(), area().width)}
            max={() => dockMax(area().width)}
            onWidth={(w) => want.set(dockWidth(w, area().width))}
            onClose={() => setDock(false)}
            body={(m) =>
              m === "followup" ? (
                <View testID="perf-followup" style={{ gap: space(2) }}>
                  <Text class="text-foreground" style={{ fontSize: type.body.size }}>Live follow-up view</Text>
                </View>
              ) : m === "files" ? (
                <View testID="perf-files" style={{ gap: space(2) }}>
                  <Text class="text-foreground" style={{ fontSize: type.body.size }}>src/App.tsx</Text>
                  <Text class="text-muted-foreground" style={{ fontSize: type.small.size }}>src/flow/Flow.tsx</Text>
                </View>
              ) : null
            }
          />
        ) : null}
      </View>
    </View>
  );
}

mount(() => <PerfWorkspace />);
