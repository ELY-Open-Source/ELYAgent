import { expect, open, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { AnimatedValue } from "nsh";
import type { AccessibilityNode, SpanStyle } from "nsh/test";
import { NUDGE, nudge } from "./motion";

type App = Awaited<ReturnType<typeof open>>;
type Box = { x: number; y: number; width: number; height: number };

/** A new screen: its fixture, how to bring it up, the view that holds it, the views that tell its repeats apart (`parts`), the view it scrolls in, a view inside that which scrolls its own content (`inner`), the fixed or computed texts it must show uncut (`must`; headless each against `probe.fixture.tsx`), one of them checked against the fixture's own `line-probe` on real windows too (`line`), selectors whose text follows the clock (`ticks`; the test moves the app's manual clock by its waits), and whether only desktops have it. */
type Scene = { name: string; fixture: string; storage?: Record<string, string>; scope: string; parts?: string[]; scroll?: string; inner?: string; must: string[]; line?: string; ticks?: RegExp; desktop?: boolean; show: (app: App) => Promise<void> };

/** The week view's hours and block times move with the app's clock. */
const CLOCK = /^text:\d\d:\d\d.*$|\b\d\d:\d\d–\d\d:\d\d\b/;
/** The weights each shipped family has: the app's (`ely-app` assets; no family is the theme's `font-sans`) and the component library's own. */
const SHIPPED: Record<string, number[]> = { "": [400, 500, 700], "IBM Plex Sans SC": [400, 500, 700], "Maple Mono NF CN": [400], Inter: [500, 600, 700], "ELY Mono": [400, 500, 700], Doto: [900] };
/** The styles of every span `key` names: each of several, none for a text no span holds as written (an input's value, a transformed case). */
function spanStyles(app: App, key: string): SpanStyle[] {
  try {
    return [app.spanStyle(key)];
  } catch (e) {
    const many = /matches (\d+) spans/.exec(String(e));
    if (many) return Array.from({ length: Number(many[1]) }, (_, n) => app.spanStyle(`${key} >> nth=${n}`));
    if (String(e).includes("no span matches")) return [];
    throw e;
  }
}
/** A countdown's two-digit cell. */
const COUNTER = /^text:\d\d$/;
/** A late morning: the automations week shows its full 8-hour grid, its tallest. */
const LATE = new Date(2026, 11, 21, 11, 0);

const SCENES: Scene[] = [
  {
    name: "automations beside the sidebar",
    fixture: "../automations/Automations.fixture.tsx",
    scope: "automations-page",
    parts: ["automations-week", "automation-row:a1", "automation-editor", "automation:a2"],
    scroll: "automations-page",
    must: ["Weekdays 09:00", "Daily", "Save"],
    ticks: CLOCK,
    desktop: true,
    show: async (app) => {
      await app.press("id:automations");
      await app.press("id:automation-row:a1");
      await app.waitFor("id:automation-editor");
    },
  },
  {
    name: "automations page",
    fixture: "../automations/view.fixture.tsx",
    scope: "automations-page",
    parts: ["automations-week", "automation-row:s", "automation-row:w", "automation-editor"],
    scroll: "automations-page",
    inner: "automations-week",
    must: ["Once 2030-01-01 00:00", "Mon, Tue, Wed, Thu, Fri, Sat 23:59", "Run now", "No runs yet"],
    ticks: CLOCK,
    show: async (app) => {
      await app.host.send("soon");
      await app.host.send("weekly");
      await app.press("id:automation-row:s");
      await app.waitFor("id:automation-editor");
    },
  },
  {
    name: "mcp",
    fixture: "../settings/McpPage.fixture.tsx",
    scope: "settings-mcp",
    parts: ["mcp-editor", "mcp:github", "mcp:docs", "mcp:events", "mcp:ely"],
    scroll: "settings-scroll",
    must: ["Check", "Save"],
    desktop: true,
    show: async (app) => {
      await app.waitFor("id:mcp-row:github");
      await app.press("id:mcp-new");
      await app.waitFor("id:mcp-editor");
    },
  },
  {
    name: "mcp, read-only on a phone",
    fixture: "../settings/McpPage.fixture.tsx",
    scope: "settings-mcp",
    parts: ["mcp:github", "mcp:docs", "mcp:events", "mcp:ely"],
    scroll: "settings-scroll",
    must: ["github"],
    show: (app) => app.waitFor("id:mcp-row:github"),
  },
  {
    name: "skills",
    fixture: "../settings/SkillsPage.fixture.tsx",
    scope: "settings-skills",
    parts: ["skills-group:user", "skills-group:/work/api", "skills-group:/work/app"],
    scroll: "settings-scroll",
    must: ["Unusable: SKILL.md has no name"],
    show: (app) => app.waitFor("id:skill:/home/me/.agents/skills/review"),
  },
  {
    name: "@ menu",
    fixture: "../composer/Extras.fixture.tsx",
    scope: "composer",
    scroll: "composer-suggest-rows",
    must: ["Files"],
    show: async (app) => {
      await app.type("id:composer-input", "see @");
      await app.waitFor("id:suggest:src/main.rs");
    },
  },
  {
    name: "/ menu",
    fixture: "../composer/Extras.fixture.tsx",
    scope: "composer",
    scroll: "composer-suggest-rows",
    must: ["Commands", "Skills"],
    show: async (app) => {
      await app.type("id:composer-input", "/");
      await app.waitFor("id:composer-suggest:command");
      await app.waitFor("id:suggest-skill:tidy");
    },
  },
  { name: "limit wait", fixture: "../flow/Flow.fixture.tsx", storage: { scenario: "retry-wait" }, scope: "flow", scroll: "flow", must: ["Waiting to retry at 14:30", "Keep going"], line: "Waiting to retry at 14:30", show: (app) => app.waitFor("id:retry-wait") },
];

const area = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
/** The selector for exactly `text`: one that reads like a pattern goes in as an anchored one. */
const literal = (text: string) => (text.startsWith("/") ? `text:/^${text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$/` : `text:${text}`);
const inside = (a: Box, b: Box) => a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.width <= b.x + b.width + 0.5 && a.y + a.height <= b.y + b.height + 0.5;
const name = (b: Box) => `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}`;

const tick = () => new Promise((next) => setTimeout(next, 0));

/** A text or control, `key` naming it alone in `view` (the scene or one of its parts). */
type Item = { key: string; sel: string; view: string; scrolls: boolean };

/** The texts and controls (views with a role) `scene` shows, each by a selector that names it alone: in the scene, else in the one part that holds it; `unread` are those its parts do not each name once, but for a countdown's digits, which change every second inside the timer checked whole by its role; the week view's texts go by its blocks, which name their automations whole and cut their titles to fit. */
async function items(app: App, scene: Scene) {
  const roles: string[] = [];
  const walk = (n: AccessibilityNode) => {
    if (n.role) roles.push(`role:${n.role}[${n.name}]`);
    n.children.forEach(walk);
  };
  const root = app.accessibility(`id:${scene.scope}`);
  if (root) walk(root);
  const texts = [...new Set(app.texts())].filter((s) => s.trim()).map(literal);
  const found: Item[] = [];
  const unread: string[] = [];
  for (const sel of [...texts, ...new Set(roles)]) {
    await tick();
    const week = sel.startsWith("text:") ? app.count(`id:automations-week >> ${sel}`) : 0;
    const many = app.count(`id:${scene.scope} >> ${sel}`) - week;
    if (many <= 0 || COUNTER.test(sel)) continue;
    const views = many === 1 && week === 0 ? [scene.scope] : (scene.parts ?? []).filter((id) => id !== "automations-week" && app.count(`id:${id} >> ${sel}`) === 1);
    if (views.length !== many) unread.push(`${sel} x${many}`);
    else for (const id of views) found.push({ key: `id:${id} >> ${sel}`, sel, view: id, scrolls: !!scene.scroll && app.count(`id:${scene.scroll} >> ${sel}`) > 0 });
  }
  return { found, unread };
}

/** Headless, the size `[text, style]` takes alone on one line, from `probe.fixture.tsx`; null on a real window, where span styles are not read. */
let measure: ((text: string, style: SpanStyle) => Promise<Box>) | null = null;

/** A probe app for `measure`, each sample laid out once. */
async function prober() {
  const app = await open("./probe.fixture.tsx", { width: 400, height: 300, platform: "windows" });
  const seen = new Map<string, Box>();
  return async (text: string, style: SpanStyle) => {
    const key = JSON.stringify([text, style]);
    if (!seen.has(key)) {
      await app.host.send("probe", [text, style]);
      await app.waitUntil(() => app.texts().includes(text));
      seen.set(key, app.layout("id:probe")!);
    }
    return seen.get(key)!;
  };
}

/** Headless `clipped` is exact; a real window at a fractional scale also flags views that lie whole, so there a view is whole when it lies inside the window and, if it scrolls, inside the scroll view. */
const cut = (app: App, scene: Scene, box: Box & { clipped: boolean }, scrolls: boolean, window: Box | null) =>
  target === "headless" ? box.clipped : (window !== null && !inside(box, window)) || (scrolls && !inside(box, app.layout(`id:${scene.scroll}`)!));

/** On a real window, the frame of `inner` for a view it holds and may clip, else null; one named by another part is not in there. */
const pane = (app: App, scene: Scene, item: Item): Box | null =>
  target !== "headless" && scene.inner !== undefined && [scene.scope, scene.inner].some((id) => item.key.startsWith(`id:${id} >> `)) && app.count(`id:${scene.inner} >> ${item.sel}`) > 0 ? app.layout(`id:${scene.inner}`) : null;

/** The part of `a` inside `b`. */
const clip = (a: Box, b: Box): Box => {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y };
};

/** `a` holds `b` in the view tree: a view `b`'s selector names lies inside `a`, and is `b` (named alone in the scene) or lies where `b` does. */
const holds = (app: App, scene: Scene, a: Item & { box: Box }, b: Item & { box: Box }) =>
  app.count(`${a.key} >> ${b.sel}`) > 0 && (b.view === scene.scope || inside(b.box, a.box));

/** A clock text the clock has moved since it was read: the pass that read it runs again. */
const gone = (app: App, scene: Scene, key: string) => !!scene.ticks?.test(key.slice(key.indexOf(" >> ") + 4)) && app.count(key) === 0;

/** At this scroll: every text and control shown whole lies inside the scene and the window and covers no other but one it holds or that holds it (a control's label, a row's switch); `line` is as wide as its probe or wraps; adds the keys met to `met` (with where each was last) and those shown whole to `whole`; gives where each lies and how many that scroll lie below the scroll view. */
async function position(app: App, scene: Scene, at: string, window: Box | null, met: Map<string, string>, whole: Set<string>) {
  const scope = app.layout(`id:${scene.scope}`);
  if (!scope) throw new Error(`${at}: no ${scene.scope}`);
  const { found, unread } = await items(app, scene);
  expect([at, unread]).toEqual([at, []]);
  const shown: (Item & { box: Box; seen: Box })[] = [];
  const probe = scene.line ? app.layout("id:line-probe")! : null;
  for (const item of found) {
    await tick();
    const box = app.layout(item.key);
    if (box?.hidden) continue;
    const frame = box && pane(app, scene, item);
    const partly = box && frame && !inside(box, frame);
    // What the pane clips is judged by its visible part and need not come whole; what it hides is not there.
    const seen = partly ? { ...box, ...clip(box, frame) } : box;
    if (!partly) met.set(item.key, box ? name(box) : "off screen");
    if (!box || !seen || seen.width <= 0 || seen.height <= 0 || cut(app, scene, seen, item.scrolls, window)) continue;
    const where = `${at}: ${item.key} at ${name(box)}`;
    if (measure && item.sel.startsWith("text:")) {
      for (const { fontFamily, fontWeight } of spanStyles(app, item.key)) expect([`${where} in ${fontFamily} ${fontWeight}`, SHIPPED[fontFamily ?? ""]?.includes(fontWeight) ?? false]).toEqual([`${where} in ${fontFamily} ${fontWeight}`, true]);
    }
    expect([where, inside(seen, scope), window === null || inside(seen, window)]).toEqual([where, true, true]);
    if (probe && item.key.endsWith(` >> ${literal(scene.line!)}`)) expect([`${where} cut short of ${Math.round(probe.width)}`, probe.width <= box.width + 0.5 || box.height > probe.height + 0.5]).toEqual([`${where} cut short of ${Math.round(probe.width)}`, true]);
    const fixed = measure ? scene.must.find((t) => item.key.endsWith(` >> ${literal(t)}`)) : undefined;
    if (fixed !== undefined) {
      const alone = await measure!(fixed, app.spanStyle(item.key));
      const lines = Math.max(1, Math.round(box.height / alone.height));
      expect([`${where} cut: ${lines} line(s) of ${Math.round(box.width)} for ${Math.round(alone.width)}`, lines * box.width >= alone.width - 0.5]).toEqual([`${where} cut: ${lines} line(s) of ${Math.round(box.width)} for ${Math.round(alone.width)}`, true]);
    }
    for (const other of shown) {
      if ([item, other].some((x) => gone(app, scene, x.key))) continue;
      const nested = area(seen, other.seen) > 1 && (holds(app, scene, { ...item, box }, other) || holds(app, scene, other, { ...item, box }));
      expect([`${where} over ${other.key} at ${name(other.box)}`, nested || area(seen, other.seen) <= 1]).toEqual([`${where} over ${other.key} at ${name(other.box)}`, true]);
    }
    shown.push({ ...item, box, seen });
    if (!partly) whole.add(item.key);
  }
  const view = scene.scroll ? app.layout(`id:${scene.scroll}`)! : null;
  const boxes: { item: Item; box: ReturnType<App["layout"]> }[] = [];
  for (const item of found) {
    await tick();
    boxes.push({ item, box: app.layout(item.key) });
  }
  const below = boxes.filter(({ item, box }) => view && item.scrolls && box && !box.hidden && box.y + box.height > view.y + view.height + 0.5).length;
  return { where: boxes.map(({ item, box }) => `${item.key} ${JSON.stringify(box)}`).join("|"), below };
}

/** Scrolls by `step`: false when the scroll view is at its end already, the one refusal `app.scroll` gives for that headless (a real window takes the step and stays). */
const scrolled = (app: App, scroll: string, step: number) =>
  app.scroll(scroll, step).then(
    () => true,
    (e) => {
      const at = /it is at (-?[\d.]+) of (-?[\d.]+)$/.exec(String(e));
      if (at && Number(at[1]) === Number(at[2])) return false;
      throw e;
    },
  );

/** Scrolls `scene` through to its end (a scroll that stays with content below fails): each text and control it shows is whole at some scroll, and so are its `must` texts and those of `base` but for those whose text the clock moved since; a pass the clock changed a text in runs again, up to 3 passes; gives the keys shown whole. */
async function check(app: App, scene: Scene, width: number | null, height: number | null, base?: Set<string>, pass = 1): Promise<Set<string>> {
    const ticking = () => JSON.stringify(app.texts().filter((t) => scene.ticks?.test(literal(t)) && !COUNTER.test(literal(t))));
  const clock = ticking();
  const actual = target === "headless" || width === null ? null : app.window(app.windowIds()[0]).state()!.contentBounds.size;
  const at = `${scene.name} in ${width}x${height}${actual ? ` (window ${actual.width}x${actual.height})` : ""}`;
  const window = width === null || height === null ? null : { x: 0, y: 0, width: actual?.width ?? width, height: actual?.height ?? height };
  const met = new Map<string, string>();
  const whole = new Set<string>();
  const scroll = scene.scroll ? `id:${scene.scroll}` : null;
  let moved = 0;
  let last = await position(app, scene, at, window, met, whole);
  while (scroll) {
    const step = Math.max(40, Math.round(app.layout(scroll)!.height * 0.6));
    if (!(await scrolled(app, scroll, step))) break;
    moved += step;
    expect([at, moved < 40 * step]).toEqual([at, true]);
    const next = await position(app, scene, at, window, met, whole);
    if (next.where === last.where) {
      expect([`${at}: the scroll stayed with ${next.below} below`, next.below]).toEqual([`${at}: the scroll stayed with ${next.below} below`, 0]);
      break;
    }
    last = next;
  }
  if (scroll && moved) await app.scroll(scroll, -moved);
  if (ticking() !== clock) {
    if (pass === 3) throw new Error(`${at}: the clock moved in 3 passes running`);
    return check(app, scene, width, height, base, pass + 1);
  }
  const steady = (k: string) => !scene.ticks?.test(k.slice(k.indexOf(" >> ") + 4));
  const lost = [...met].filter(([k]) => !whole.has(k)).map(([k, box]) => `${k} at ${box}`);
  const keys = [...whole];
  const gone = [...[...(base ?? [])].filter(steady), ...scene.must.filter((t) => !keys.some((k) => k.endsWith(` >> ${literal(t)}`)))].filter((k) => !whole.has(k));
  expect([at, lost, gone, whole.size > 0]).toEqual([at, [], [], true]);
  return whole;
}

/** What the run drives: the headless engine, a real desktop window (`--target`, which takes no launch link or stand-in platform), or a device, whose screen keeps its size. */
let target: "headless" | "desktop" | "device" | null = null;
async function real(): Promise<"headless" | "desktop" | "device"> {
  if (target) return target;
  const refused = (e: unknown) => ((e as { code?: string }).code === "ERR_NSH_TEST_UNSUPPORTED" ? false : Promise.reject(e));
  const headless = await open("./motion.fixture.tsx", { width: 400, height: 300, urlScheme: "ely://probe" }).then(() => true, refused);
  const sized = headless || (await open("./motion.fixture.tsx", { width: 400, height: 300 }).then(() => true, refused));
  target = headless ? "headless" : sized ? "desktop" : "device";
  return target;
}

/** A size from the smallest (seed 1) up to a large one: a desktop window from 720×480, a phone from 320 pt wide; light or dark. */
function size(rng: Rng, seed: number, phone: boolean) {
  const width = seed === 1 ? (phone ? 320 : 720) : phone ? rng.int(320, 430) : rng.int(720, 1600);
  const height = seed === 1 ? (phone ? 568 : 480) : phone ? rng.int(568, 932) : rng.int(480, 1000);
  return { width, height, dark: rng.bool() };
}

/** Sends the scene's `line` to its fixture's probe. */
async function probe(app: App, scene: Scene) {
  if (!scene.line) return;
  await app.host.send("probe", scene.line);
  await app.waitFor("id:line-probe");
}

/** Resizes a real window and reads the size it took back: the one asked, or as much of it as the screen gives (`cap`, what the largest ask got). */
async function resize(app: App, at: string, width: number, height: number, cap?: { width: number; height: number }) {
  await app.setViewport(width, height);
  await app.wait(400);
  if (target === "headless") return { width, height };
  const took = app.window(app.windowIds()[0]).state()!.contentBounds.size;
  const want = cap ? { width: Math.min(width, cap.width), height: Math.min(height, cap.height) } : took;
  expect([`${at}: asked ${width}x${height}, took ${took.width}x${took.height}`, Math.abs(took.width - want.width) <= 1 && Math.abs(took.height - want.height) <= 1]).toEqual([`${at}: asked ${width}x${height}, took ${took.width}x${took.height}`, true]);
  return took;
}

/** Brings `scene` up once on a desktop window or a phone at a middle size, grows it to the largest size and reads what it shows there, then resizes it and flips its scheme through seeded cases, each smaller size taken whole. */
async function sweep(scene: Scene, phone: boolean, cases: number, onTarget: boolean) {
  const platform = onTarget ? {} : { platform: phone ? ("android" as const) : ("windows" as const) };
  const opened = phone ? { width: 375, height: 667 } : { width: 1000, height: 700 };
  measure = onTarget ? null : await prober();
  const app = await open(scene.fixture, { ...opened, ...platform, storage: scene.storage ?? {}, clock: { time: LATE } });
  await scene.show(app);
  await probe(app, scene);
  const [w, h] = phone ? [430, 932] : [1600, 1000];
  const cap = await resize(app, scene.name, w, h);
  const grew = `${scene.name}: asked ${w}x${h} from ${opened.width}x${opened.height}, took ${cap.width}x${cap.height}`;
  expect([grew, cap.width > opened.width && cap.height > opened.height]).toEqual([grew, true]);
  const base = await check(app, scene, w, h);
  let seed = 0;
  await forAll(cases, async (rng, log) => {
    const v = size(rng, ++seed, phone);
    log.push(`${phone ? "phone" : "desktop"} ${v.width}x${v.height} ${v.dark ? "dark" : "light"}`);
    await app.setColorScheme(v.dark ? "dark" : "light");
    await resize(app, `${scene.name} ${log.join()}`, v.width, v.height, cap);
    await check(app, scene, v.width, v.height, base);
  });
}

/** On a device the screen keeps its size: the scene is checked in light, then in dark against what light showed. */
async function screen(scene: Scene) {
  measure = null;
  const app = await open(scene.fixture, { storage: scene.storage ?? {} });
  await scene.show(app);
  await probe(app, scene);
  let base: Set<string> | undefined;
  for (const dark of [false, true]) {
    await app.setColorScheme(dark ? "dark" : "light");
    await app.wait(400);
    base = await check(app, scene, null, null, base);
  }
}

for (const scene of SCENES) {
  test(`T136 acceptance 58: ${scene.name} at any window size, light or dark, keeps every text and control whole inside the window and the screen at some scroll, overlapping none`, async () => {
    const run = await real();
    if (run === "device") {
      if (!scene.desktop) await screen(scene);
      return;
    }
    await sweep(scene, false, 5, run === "desktop");
    if (!scene.desktop && run === "headless") await sweep(scene, true, 4, false);
  }, 600_000);
}

test("T136 acceptance 58: the automation editor's date, minutes and time fields show any value they take whole on the desktop; a phone's editor has none (A89)", async () => {
  const run = await real();
  const ways = run === "headless" ? (["android", "windows"] as const).map((platform) => ({ platform, width: platform === "android" ? 320 : 720, height: 640 })) : [run === "desktop" ? { width: 720, height: 640 } : {}];
  for (const way of ways) {
    const platform = "platform" in way ? way.platform : run;
    const app = await open("../automations/view.fixture.tsx", way);
    await app.host.send("soon");
    await app.press("id:automation-row:s");
    await app.waitFor("id:automation-editor");
    if (platform === "android" || platform === "device") {
      expect([app.shows("id:automation-kind:once"), app.shows("id:automation-save"), app.shows("id:automation-run")]).toEqual([false, false, true]);
      continue;
    }
    // A real Windows window has no native view to press for a control this far below its edge.
    await app.scroll("id:automations-page", app.layout("id:automation-editor")!.y - app.layout("id:automations-page")!.y);
    await forAll(4, async (rng, log) => {
      const digit = () => String(rng.int(0, 9));
      const run = (n: number) => Array.from({ length: n }, digit).join("");
      for (const kind of ["once", "every", "daily"] as const) {
        const fields = kind === "once" ? { "automation-date": `${run(4)}-${run(2)}-${run(2)}`, "automation-time": `${run(2)}:${run(2)}` } : kind === "every" ? { "automation-minutes": run(6) } : { "automation-time": `${run(2)}:${run(2)}` };
        await app.press(`id:automation-kind:${kind}`);
        for (const [id, value] of Object.entries(fields)) {
          log.push(`${platform} ${kind} ${id}=${value}`);
          await app.clear(`id:${id}`);
          await app.type(`id:${id}`, value);
          await app.host.send("probe", value);
          await app.waitUntil(() => app.texts().includes(value));
          const [text, field] = [app.layout("id:body-probe")!, app.layout(`id:${id}`)!];
          expect([log.join(), text.width + 2 <= field.width]).toEqual([log.join(), true]);
        }
      }
    });
  }
}, 120_000);

/** Headless the manual clock times the reads; a real window runs on the platform's own clock, where a step would finish its animation at once. */
test("T136 acceptance 58: the motion the new screens run, sampled every 8 ms, moves one way to its end without passing it, and its nudge stays within 8", async () => {
  const run = await real();
  const app = await open("./motion.fixture.tsx", run === "headless" ? { width: 400, height: 300, platform: "windows", clock: {} } : run === "desktop" ? { width: 400, height: 300 } : {});
  const ways = ["fade", "screen", "sheet", "indicator"] as const;
  let seed = 0;
  await forAll(8, async (rng, log) => {
    const way = ways[seed++ % ways.length];
    const from = rng.int(0, 10) / 10;
    let to = rng.int(0, 10) / 10;
    if (to === from) to = from === 1 ? 0 : 1;
    const away = rng.int(-160, 160) / 10;
    log.push(`${way} ${from}->${to} nudge ${away}`);
    const tag = `run${seed}`;
    await app.host.send("go", [tag, way, from, to]);
    await app.waitUntil(() => app.texts().some((s) => s.startsWith(`${tag}:`)), { timeout: 10_000 });
    const values = JSON.parse(app.texts().find((s) => s.startsWith(`${tag}:`))!.slice(tag.length + 1)) as number[];
    const sign = Math.sign(to - from);
    const steps = values.slice(1).map((v, i) => (v - values[i]) * sign);
    expect([log.join(), steps.every((s) => s >= -1e-6)]).toEqual([log.join(), true]);
    expect([log.join(), values.every((v) => Math.min(from, to) - 1e-6 <= v && v <= Math.max(from, to) + 1e-6)]).toEqual([log.join(), true]);
    // How many frames a real window paints of it is up to how busy the machine is; headless paints every one.
    expect([log.join(), Math.abs(values[values.length - 1] - to) < 1e-3, run !== "headless" || new Set(values).size > 3]).toEqual([log.join(), true, true]);
    const taken = { interpolate: (c: { inputRange: number[]; outputRange: number[]; extrapolate?: string }) => c } as unknown as AnimatedValue;
    if (Math.abs(away) > NUDGE) {
      expect(() => nudge(taken, away)).toThrow("farther than NUDGE");
      return;
    }
    const c = [nudge(taken, away), nudge(taken)].map((n) => n as unknown as { inputRange: number[]; outputRange: [number, number]; extrapolate?: string });
    for (const { inputRange, outputRange: [far, near], extrapolate } of c) {
      expect([log.join(), inputRange, extrapolate]).toEqual([log.join(), [0, 1], undefined]);
      expect(Math.max(...values.map((v) => Math.abs(far + (near - far) * v)))).toBeLessThanOrEqual(NUDGE);
    }
  });
}, 120_000);

/** Headless keeps the caret at the end (T125), so the word the caret sits in mid-sentence is checked on real windows and devices, where a tap on a row also meets the soft keyboard (B574). */
test("T136: on a real window the @ menu opens for the word the caret sits in mid-sentence, and a pick writes its path in place", async () => {
  const run = await real();
  if (run === "headless") return;
  const app = await open("../composer/Extras.fixture.tsx", run === "desktop" ? { width: 720, height: 640 } : {});
  // Pasted: typed letters go through the device's input method, and a pinyin keyboard makes another word of "src".
  await app.paste("id:composer-input", { text: "see @src later" });
  await app.waitUntil(() => !app.shows("id:composer-suggest:file"));
  for (let i = 0; i < " later".length; i++) await app.keyboard.press("left");
  await app.waitFor("id:suggest:src/main.rs");
  await app.press("id:suggest:src/main.rs");
  await app.waitUntil(() => !app.shows("id:composer-suggest:file"));
  expect(app.value("id:composer-input")).toBe("see @src/main.rs later");
});
