import { Canvas, token, type AnimatedNode, type AnimatedValue, type CanvasRenderingContext2D } from "nsh";

type Props = { testID?: string; width: number; height: number; r1: number; r2: number; reach: number; at: AnimatedValue };

const STOPS = 32;
/** How far the bridge spreads over the gap (0..1): higher pulls a thicker neck. */
const SPREAD = 0.55;
const KEYS = ["p1a", "c1a", "c2a", "p2a", "p2b", "c2b", "c1b", "p1b"] as const;
type Key = (typeof KEYS)[number];

/** The bridge between a circle of `r1` at x 0 and one of `r2` at `d`, as 4 points and 4 controls; none when apart or inside. */
function bridge(r1: number, r2: number, d: number): [number, number][] | null {
  const apart = (r1 + r2) * 2.05;
  if (d <= Math.abs(r1 - r2) || d >= apart) return null;
  const u1 = d < r1 + r2 ? Math.acos((r1 * r1 + d * d - r2 * r2) / (2 * r1 * d)) : 0;
  const u2 = d < r1 + r2 ? Math.acos((r2 * r2 + d * d - r1 * r1) / (2 * r2 * d)) : 0;
  const most = Math.acos((r1 - r2) / d);
  const a1 = u1 + (most - u1) * SPREAD;
  const a2 = Math.PI - u2 - (Math.PI - u2 - most) * SPREAD;
  const on = (cx: number, r: number, a: number): [number, number] => [cx + Math.cos(a) * r, Math.sin(a) * r];
  const [p1a, p1b, p2a, p2b] = [on(0, r1, a1), on(0, r1, -a1), on(d, r2, a2), on(d, r2, -a2)];
  const k = Math.min(SPREAD * 2.4, Math.hypot(p1a[0] - p2a[0], p1a[1] - p2a[1]) / (r1 + r2)) * Math.min(1, (d * 2) / (r1 + r2));
  const pull = (p: [number, number], a: number, r: number): [number, number] => [p[0] + Math.cos(a) * r * k, p[1] + Math.sin(a) * r * k];
  return [p1a, pull(p1a, a1 - Math.PI / 2, r1), pull(p2a, a2 + Math.PI / 2, r2), p2a, p2b, pull(p2b, -a2 - Math.PI / 2, r2), pull(p1b, -a1 + Math.PI / 2, r1), p1b];
}

/** Two drops of the accent joined by a liquid bridge that thins as `at` (0..reach points) pulls the small one away and snaps near the end. */
export function Liquid(props: Props) {
  const { r1, r2, reach, at, width, height } = props;
  const x1 = r1;
  const cy = height / 2;
  const stops = Array.from({ length: STOPS + 1 }, (_, i) => (i / STOPS) * reach);
  const curve = Object.fromEntries(KEYS.map((k) => [k, [[] as number[], [] as number[]]])) as Record<Key, [number[], number[]]>;
  for (const d of stops) {
    const points = bridge(r1, r2, d) ?? KEYS.map((): [number, number] => [d / 2, 0]);
    KEYS.forEach((k, i) => {
      curve[k][0].push(x1 + points[i][0]);
      curve[k][1].push(cy + points[i][1]);
    });
  }
  const along = (out: number[]) => at.interpolate({ inputRange: stops, outputRange: out });
  const x2 = at.interpolate({ inputRange: [0, reach], outputRange: [x1, x1 + reach], extrapolate: "extend" });
  const p = Object.fromEntries(KEYS.map((k) => [k, [along(curve[k][0]), along(curve[k][1])]])) as Record<Key, [AnimatedNode, AnimatedNode]>;
  const snap = (r1 + r2) * 2.05;
  const draw = (cx: CanvasRenderingContext2D) => {
    const ink = token("primary");
    cx.fillStyle = ink;
    cx.beginPath();
    cx.arc(x1, cy, r1, 0, Math.PI * 2);
    cx.fill();
    cx.beginPath();
    cx.arc(x2, cy, r2, 0, Math.PI * 2);
    cx.fill();
    cx.fillStyle = at.interpolate({ inputRange: [snap * 0.85, snap], outputRange: [ink, `${ink.slice(0, 7)}00`] });
    cx.beginPath();
    cx.moveTo(p.p1a[0], p.p1a[1]);
    cx.bezierCurveTo(p.c1a[0], p.c1a[1], p.c2a[0], p.c2a[1], p.p2a[0], p.p2a[1]);
    cx.lineTo(p.p2b[0], p.p2b[1]);
    cx.bezierCurveTo(p.c2b[0], p.c2b[1], p.c1b[0], p.c1b[1], p.p1b[0], p.p1b[1]);
    cx.closePath();
    cx.fill();
  };
  return <Canvas testID={props.testID} style={{ width, height }} draw={draw} />;
}
