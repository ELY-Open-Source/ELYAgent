import {
  Canvas,
  createAnimatedValue,
  List,
  mount,
  cleanup,
  signal,
  Storage,
  Text,
  View,
  type ListRef,
} from "nsh";
import { Tray, Window } from "nsh/desktop";
import trayIcon from "./tray.svg";

type Scene = "list" | "morph" | "metaball" | "tray";
type Row = { id: number; label: string };

const SPRING = { type: "spring", stiffness: 360, damping: 28, mass: 1 } as const;
const INITIAL_ROWS = 10_000;
const SCROLL_MS = 4000;
const SCROLL_SPEED = 1.2;

function makeRows(count: number): Row[] {
  const out: Row[] = new Array(count);
  for (let i = 0; i < count; i++) out[i] = { id: i + 1, label: `Event #${i + 1}` };
  return out;
}

function ListScene() {
  const rows = signal<Row[]>(makeRows(INITIAL_ROWS));
  const appending = signal(false);
  const scrolled = signal("");
  let list: ListRef | undefined;
  const autoScroll = () => {
    let start = -1;
    let frames = 0;
    const rows0 = rows().length;
    const step = (now: number) => {
      if (start < 0) start = now;
      const offset = (now - start) * SCROLL_SPEED;
      list!.scrollToOffset({ offset, animated: false });
      frames++;
      if (now - start < SCROLL_MS) requestAnimationFrame(step);
      else scrolled.set(`SCROLL:${Math.round(offset)}:${frames}:${rows0}:${rows().length}`);
    };
    requestAnimationFrame(step);
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  const startAppend = () => {
    if (timer) return;
    appending.set(true);
    timer = setInterval(() => {
      const cur = rows();
      const base = cur.length;
      const added: Row[] = new Array(5);
      for (let i = 0; i < 5; i++) added[i] = { id: base + i + 1, label: `Event #${base + i + 1}` };
      rows.set([...cur, ...added]);
    }, 250);
  };
  const stopAppend = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    appending.set(false);
  };
  cleanup(stopAppend);
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff" }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 12, borderBottomWidth: 1, borderBottomColor: "#e5e5e5" }}>
        <Text testID="row-count" style={{ fontSize: 14, fontWeight: "600", color: "#111111" }}>{`ROWS:${rows().length}`}</Text>
        <Text style={{ fontSize: 14, color: "#111111" }}>{scrolled()}</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View testID="btn-scroll" onPress={autoScroll} style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: "#444444" }}>
            <Text style={{ fontSize: 12, color: "#ffffff" }}>SCROLL</Text>
          </View>
          <View testID="btn-append" onPress={() => (appending() ? stopAppend() : startAppend())} style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: "#111111" }}>
            <Text style={{ fontSize: 12, color: "#ffffff" }}>{appending() ? "STOP" : "APPEND"}</Text>
          </View>
        </View>
      </View>
      <List
        testID="virtual-list"
        ref={(r: ListRef) => (list = r)}
        each={rows()}
        estimatedItemSize={48}
        keyExtractor={(r) => String(r.id)}
        style={{ flex: 1 }}
      >
        {(item) => (
          <View style={{ height: 48, justifyContent: "center", paddingHorizontal: 16, borderBottomWidth: 1, borderBottomColor: "#f0f0f0" }}>
            <Text style={{ fontSize: 14, color: "#222222" }}>{item().label}</Text>
          </View>
        )}
      </List>
    </View>
  );
}

function MorphScene() {
  const expanded = signal(false);
  const toggles = signal(0);
  const dragY = createAnimatedValue(0);
  const dragScale = dragY.interpolate({ inputRange: [0, 180], outputRange: [1, 0.82] });
  const toggle = () => {
    dragY.set(0);
    expanded.set(!expanded());
    toggles.set(toggles() + 1);
  };
  return (
    <View style={{ flex: 1, backgroundColor: "#f7f7f7", padding: 24 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text testID="morph-state" style={{ fontSize: 16, fontWeight: "600", color: "#111111" }}>
          {`MORPH:${expanded() ? "OPEN" : "CLOSED"}:${toggles()}`}
        </Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View testID="morph-interrupt" onPress={() => { toggle(); setTimeout(toggle, 120); }} style={{ paddingHorizontal: 16, paddingVertical: 8, backgroundColor: "#444444" }}>
            <Text style={{ fontSize: 14, color: "#ffffff" }}>INTERRUPT</Text>
          </View>
          <View testID="morph-toggle" onPress={toggle} style={{ paddingHorizontal: 16, paddingVertical: 8, backgroundColor: "#111111" }}>
            <Text style={{ fontSize: 14, color: "#ffffff" }}>TOGGLE</Text>
          </View>
        </View>
      </View>
      <View testID="morph-stage" style={{ flex: 1, justifyContent: "flex-end", alignItems: "flex-end" }}>
        {expanded() ? (
          <View
            testID="morph-panel"
            sharedBounds="exp7-morph"
            sharedTransition={SPRING}
            pan={{ y: dragY }}
            onPanEnd={(e) => {
              if (e.translation.y > 70 || e.velocity.y > 900) {
                toggle();
              } else {
                dragY.spring(0, { stiffness: 380, damping: 26, velocity: e.velocity.y });
              }
            }}
            style={{
              width: 340,
              height: 380,
              borderRadius: 8,
              backgroundColor: "#111111",
              padding: 24,
              justifyContent: "space-between",
              translate: [0, dragY],
              scale: dragScale,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={{ fontSize: 18, fontWeight: "700", color: "#ffffff" }}>PANEL</Text>
              <View testID="morph-close" onPress={toggle} style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: "#333333", borderRadius: 4 }}>
                <Text style={{ fontSize: 14, color: "#ffffff" }}>CLOSE</Text>
              </View>
            </View>
            <Text style={{ fontSize: 14, color: "#cccccc" }}>DRAG DOWN OR PRESS</Text>
          </View>
        ) : (
          <View
            testID="morph-fab"
            sharedBounds="exp7-morph"
            sharedTransition={SPRING}
            onPress={toggle}
            style={{
              width: 56,
              height: 56,
              borderRadius: 28,
              backgroundColor: "#111111",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ fontSize: 18, fontWeight: "700", color: "#ffffff" }}>+</Text>
          </View>
        )}
      </View>
    </View>
  );
}

type MetaballTable = {
  stops: number[];
  x2: number[];
  p1ax: number[]; p1ay: number[];
  c1ax: number[]; c1ay: number[];
  c2ax: number[]; c2ay: number[];
  p2ax: number[]; p2ay: number[];
  p2bx: number[]; p2by: number[];
  c2bx: number[]; c2by: number[];
  c1bx: number[]; c1by: number[];
  p1bx: number[]; p1by: number[];
};

function buildMetaballTable(x1: number, cy: number, r1: number, r2: number, dMin: number, dMax: number): MetaballTable {
  const N = 24;
  const maxD = (r1 + r2) * 2.05;
  const v = 0.55;
  const tbl: MetaballTable = {
    stops: [], x2: [],
    p1ax: [], p1ay: [], c1ax: [], c1ay: [], c2ax: [], c2ay: [], p2ax: [], p2ay: [],
    p2bx: [], p2by: [], c2bx: [], c2by: [], c1bx: [], c1by: [], p1bx: [], p1by: [],
  };
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const d = dMin + t * (dMax - dMin);
    const x2 = x1 + d;
    tbl.stops.push(t);
    tbl.x2.push(x2);
    if (d <= Math.abs(r1 - r2) || d >= maxD) {
      const mx = (x1 + x2) / 2;
      tbl.p1ax.push(mx); tbl.p1ay.push(cy);
      tbl.c1ax.push(mx); tbl.c1ay.push(cy);
      tbl.c2ax.push(mx); tbl.c2ay.push(cy);
      tbl.p2ax.push(mx); tbl.p2ay.push(cy);
      tbl.p2bx.push(mx); tbl.p2by.push(cy);
      tbl.c2bx.push(mx); tbl.c2by.push(cy);
      tbl.c1bx.push(mx); tbl.c1by.push(cy);
      tbl.p1bx.push(mx); tbl.p1by.push(cy);
      continue;
    }
    let u1 = 0;
    let u2 = 0;
    if (d < r1 + r2) {
      u1 = Math.acos((r1 * r1 + d * d - r2 * r2) / (2 * r1 * d));
      u2 = Math.acos((r2 * r2 + d * d - r1 * r1) / (2 * r2 * d));
    }
    const maxSpread = Math.acos((r1 - r2) / d);
    const a1a = u1 + (maxSpread - u1) * v;
    const a1b = -a1a;
    const a2a = Math.PI - u2 - (Math.PI - u2 - maxSpread) * v;
    const a2b = -a2a;
    const p1ax = x1 + Math.cos(a1a) * r1;
    const p1ay = cy + Math.sin(a1a) * r1;
    const p1bx = x1 + Math.cos(a1b) * r1;
    const p1by = cy + Math.sin(a1b) * r1;
    const p2ax = x2 + Math.cos(a2a) * r2;
    const p2ay = cy + Math.sin(a2a) * r2;
    const p2bx = x2 + Math.cos(a2b) * r2;
    const p2by = cy + Math.sin(a2b) * r2;
    const totalR = r1 + r2;
    const d2 = Math.min(v * 2.4, Math.hypot(p1ax - p2ax, p1ay - p2ay) / totalR) * Math.min(1, (d * 2) / totalR);
    const h1 = r1 * d2;
    const h2 = r2 * d2;
    tbl.p1ax.push(p1ax); tbl.p1ay.push(p1ay);
    tbl.c1ax.push(p1ax + Math.cos(a1a - Math.PI / 2) * h1); tbl.c1ay.push(p1ay + Math.sin(a1a - Math.PI / 2) * h1);
    tbl.c2ax.push(p2ax + Math.cos(a2a + Math.PI / 2) * h2); tbl.c2ay.push(p2ay + Math.sin(a2a + Math.PI / 2) * h2);
    tbl.p2ax.push(p2ax); tbl.p2ay.push(p2ay);
    tbl.p2bx.push(p2bx); tbl.p2by.push(p2by);
    tbl.c2bx.push(p2bx + Math.cos(a2b - Math.PI / 2) * h2); tbl.c2by.push(p2by + Math.sin(a2b - Math.PI / 2) * h2);
    tbl.c1bx.push(p1bx + Math.cos(a1b + Math.PI / 2) * h1); tbl.c1by.push(p1by + Math.sin(a1b + Math.PI / 2) * h1);
    tbl.p1bx.push(p1bx); tbl.p1by.push(p1by);
  }
  return tbl;
}

function MetaballScene() {
  const x1 = 96;
  const cy = 120;
  const r1 = 28;
  const r2 = 22;
  const tbl = buildMetaballTable(x1, cy, r1, r2, 24, 112);
  const t = createAnimatedValue(0);
  const dragX = createAnimatedValue(0);
  const u = t.add(dragX.div(120)).interpolate({ inputRange: [0, 1], outputRange: [0, 1] });
  const phase = signal("FUSED");
  const split = (velocity?: number) => {
    phase.set("SPLIT");
    t.spring(1, { stiffness: 260, damping: 18, mass: 1, ...(velocity !== undefined ? { velocity } : {}) });
  };
  const fuse = (velocity?: number) => {
    phase.set("FUSED");
    t.spring(0, { stiffness: 300, damping: 20, mass: 1, ...(velocity !== undefined ? { velocity } : {}) });
  };
  const interp = (out: number[]) => u.interpolate({ inputRange: tbl.stops, outputRange: out });
  const x2 = interp(tbl.x2);
  const p1ax = interp(tbl.p1ax), p1ay = interp(tbl.p1ay);
  const c1ax = interp(tbl.c1ax), c1ay = interp(tbl.c1ay);
  const c2ax = interp(tbl.c2ax), c2ay = interp(tbl.c2ay);
  const p2ax = interp(tbl.p2ax), p2ay = interp(tbl.p2ay);
  const p2bx = interp(tbl.p2bx), p2by = interp(tbl.p2by);
  const c2bx = interp(tbl.c2bx), c2by = interp(tbl.c2by);
  const c1bx = interp(tbl.c1bx), c1by = interp(tbl.c1by);
  const p1bx = interp(tbl.p1bx), p1by = interp(tbl.p1by);
  const bridgeFill = u.interpolate({ inputRange: [0.82, 0.9], outputRange: ["#111111", "rgba(17,17,17,0)"] });
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff", padding: 24, gap: 16 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text testID="meta-state" style={{ fontSize: 16, fontWeight: "600", color: "#111111" }}>{`META:${phase()}`}</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View testID="meta-split" onPress={() => split()} style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: "#111111" }}>
            <Text style={{ fontSize: 12, color: "#ffffff" }}>SPLIT</Text>
          </View>
          <View testID="meta-fuse" onPress={() => fuse()} style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: "#444444" }}>
            <Text style={{ fontSize: 12, color: "#ffffff" }}>FUSE</Text>
          </View>
        </View>
      </View>
      <View
        testID="meta-surface"
        pan={{ x: dragX }}
        onPanEnd={(e) => {
          const base = phase() === "SPLIT" ? 1 : 0;
          const next = Math.max(0, Math.min(1, base + e.translation.x / 120));
          dragX.set(0);
          t.set(next);
          if (next > 0.5 || e.velocity.x > 300) split(e.velocity.x / 120);
          else fuse(e.velocity.x / 120);
        }}
        style={{ width: 320, height: 240, borderWidth: 1, borderColor: "#e5e5e5" }}
      >
        <Canvas
          style={{ width: 320, height: 240 }}
          draw={(cx) => {
            cx.fillStyle = "#111111";
            cx.beginPath();
            cx.arc(x1, cy, r1, 0, Math.PI * 2);
            cx.fill();
            cx.beginPath();
            cx.arc(x2, cy, r2, 0, Math.PI * 2);
            cx.fill();
            cx.fillStyle = bridgeFill;
            cx.beginPath();
            cx.moveTo(p1ax, p1ay);
            cx.bezierCurveTo(c1ax, c1ay, c2ax, c2ay, p2ax, p2ay);
            cx.lineTo(p2bx, p2by);
            cx.bezierCurveTo(c2bx, c2by, c1bx, c1by, p1bx, p1by);
            cx.closePath();
            cx.fill();
          }}
        />
      </View>
    </View>
  );
}

function TrayScene() {
  const clicks = signal(0);
  Tray.set({
    icon: trayIcon,
    tooltip: "Ely Exp7",
    menu: [
      { label: "Open", onSelect: () => clicks.set(clicks() + 1) },
      { label: "Quit", role: "quit" },
    ],
    onClick: () => clicks.set(clicks() + 1),
  });
  cleanup(() => Tray.set(null));
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff", alignItems: "center", justifyContent: "center" }}>
      <Text testID="tray-status" style={{ fontSize: 16, fontWeight: "600", color: "#111111" }}>{`TRAY:READY:${clicks()}`}</Text>
    </View>
  );
}

function App() {
  const scene = signal<Scene>("tray");
  Storage.getItem("scene").then((v) => {
    if (v === "list" || v === "morph" || v === "metaball" || v === "tray") scene.set(v);
  });
  return (
    <View testID="scene-root" style={{ flex: 1 }}>
      {scene() === "list" ? <ListScene /> : scene() === "morph" ? <MorphScene /> : scene() === "metaball" ? <MetaballScene /> : <TrayScene />}
    </View>
  );
}

mount(() => (
  <Window id="main" title="Ely Exp7">
    <App />
  </Window>
));
