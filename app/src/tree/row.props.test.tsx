import { expect, open, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { Session } from "../protocol/Session";
import { tally } from "../tally";

const WORDS = ["Fix", "登录", "超时", "the retry", "メニュー", "로그인", "é", "🚀", "a-very-long-word-without-any-space"];
/** What a row's label starts with, by its state; a session with none reads its status. */
const SPOKEN: Record<string, string> = { approval: "Approval", input: "Waiting", running: "Running", failed: "Failed", plan: "Plan ready", done: "Done", none: "Waiting" };

type State = "approval" | "input" | "running" | "failed" | "plan" | "done" | "none";
/** The first that holds, in the order the sidebar promises: a request, input wanted, a turn running, a failure, a plan, done. */
const stateOf = (s: Session): State =>
  s.permits?.length ? "approval" : s.attention === "input" ? "input" : s.status === "running" ? "running" : s.attention === "failed" || s.status === "stuck" ? "failed" : s.attention === "plan" ? "plan" : s.attention === "done" || s.status === "done" ? "done" : "none";

const session = (rng: Rng, id: string): Session =>
  ({
    id, dir: "/w/p", agent: "a", goal: rng.bool(), created: 1, active: Date.now() - rng.pick([0, 3_600_000, 90_000_000]), rev: 1,
    title: Array.from({ length: rng.int(1, 12) }, () => rng.pick(WORDS)).join(" "),
    status: rng.pick(["running", "waiting", "stuck", "done"]), attention: rng.pick([null, null, "input", "failed", "plan", "done"]),
    permits: rng.int(0, 4) ? [] : ["p"], pinned: rng.bool(), ended: rng.int(0, 3), seen: rng.int(0, 3),
    ...(rng.bool() ? { progress: { done: 1, total: 5 } } : {}), ...(rng.int(0, 2) ? {} : { pr: { number: rng.pick([1, 12345]), state: "open", url: "https://x" } }),
  }) as unknown as Session;

test("I64 I70 property: at any sidebar width and for titles of any length and script, a row reads its state first and ends with what needs the user in place of its age, an unread one keeps its dot whole inside, and its title is in the regular weight, read or not (B306)", async () => {
  const states = ["approval", "input", "running", "failed", "plan", "done", "none"] as const;
  const seen = tally(...states, "the narrowest sidebar", "the widest", "unread", "read", "an unread title cut short", "a title of several scripts");
  await forAll(12, async (rng, log) => {
    const app = await open("./Row.props.fixture.tsx", { width: 700, height: 800, platform: "windows" });
    const width = rng.pick([220, 260, 280, 340, 420]);
    log.push(`${width}`);
    await app.host.send("width", width);
    const sessions = Array.from({ length: 8 }, (_, i) => session(rng, `s${i}`));
    await app.host.send("sessions", sessions);
    if (app.shows("id:section:more")) await app.press("id:section:more");
    for (const s of sessions) {
      const state = stateOf(s);
      const unread = (s.ended ?? 0) > (s.seen ?? 0);
      const at = app.accessibility(`id:session:m:${s.id}`)!;
      const starts = SPOKEN[state];
      expect([log.join(), s.id, state, at.label!.startsWith(`${starts}, ${s.title}, `)]).toEqual([log.join(), s.id, state, true]);
      const flagged = ["approval", "input", "failed", "plan"].includes(state);
      const trail = app.accessibility(`id:trail:m:${s.id}`)?.name ?? "";
      expect([log.join(), s.id, state, trail === starts, /^(now|\d+[mhdw])$/.test(trail) ? "age" : trail]).toEqual([log.join(), s.id, state, flagged, flagged ? starts : "age"]);
      for (const one of states) seen.saw(one, at.label!.startsWith(`${SPOKEN[one]}, `) && (trail === SPOKEN[one]) === ["approval", "input", "failed", "plan"].includes(one));
      expect([s.id, app.count(`id:unread:m:${s.id}`)]).toEqual([s.id, unread ? 1 : 0]);
      seen.saw("unread", app.count(`id:unread:m:${s.id}`) === 1);
      seen.saw("read", app.count(`id:unread:m:${s.id}`) === 0);
      if (unread) {
        const [dot, row, title] = [app.layout(`id:unread:m:${s.id}`)!, app.layout(`id:session:m:${s.id}`)!, app.layout(`id:title:m:${s.id}`)!];
        expect([log.join(), s.title, dot.width, dot.clipped, dot.x >= row.x && dot.x + dot.width <= Math.min(row.x + row.width, title.x + title.width) + 0.5]).toEqual([log.join(), s.title, 6, false, true]);
        seen.saw("an unread title cut short", dot.x + dot.width >= title.x + title.width - 0.5);
      }
      const words = s.title.split(" ");
      const weights = new Set(words.filter((w) => words.indexOf(w) === words.lastIndexOf(w)).map((w) => app.spanStyle(`id:title:m:${s.id} >> text:${w}`).fontWeight));
      expect([s.title, unread, [...weights].filter((w) => Number(w) !== 400)]).toEqual([s.title, unread, []]);
      const read = app.accessibility(`id:title:m:${s.id}`)!.name;
      seen.saw("a title of several scripts", /[a-z]/i.test(read) && /[\u3000-\u9fff\uac00-\ud7af]/.test(read));
    }
    seen.saw("the narrowest sidebar", app.layout("id:session-tree")!.width === 220);
    seen.saw("the widest", app.layout("id:session-tree")!.width === 420);
  });
  seen.all();
});

test("I64 property: whatever Core pushes meanwhile, a row's menu does what it said as it opened, and a title being renamed stays as the user typed it until it is sent or let go", async () => {
  const seen = tally("pinned or let go elsewhere while the menu is open", "another title comes while one is typed", "sent", "let go");
  await forAll(12, async (rng, log) => {
    const app = await open("./Row.props.fixture.tsx", { width: 700, height: 800, platform: "windows" });
    let s = { ...session(rng, "s"), title: "old", archived: false, permits: [], attention: null, status: "waiting" } as Session;
    const want: string[] = [];
    const push = async () => {
      s = { ...s, rev: s.rev + 1, title: rng.pick(["old", "new", "newer"]), pinned: rng.bool() } as Session;
      log.push(`push ${s.title} ${s.pinned ? "pinned" : "loose"}`);
      await app.host.send("sessions", [s]);
    };
    const label = () => app.accessibility("id:session:m:s")!.label!;
    const updates = () => app.accessibility("id:updates")!.label ?? "";
    await push();
    for (let step = 0; step < 8; step++) {
      await app.rightClick("id:session:m:s");
      const labels = app.menu()!.map((m) => m.label);
      const pin = labels[0];
      expect(pin).toBe(s.pinned ? "Unpin" : "Pin");
      const before = updates();
      let reached = () => {};
      for (let i = rng.int(0, 2); i > 0; i--) await push();
      if (rng.bool()) {
        log.push(pin);
        const pinned = label().includes(", Pinned");
        reached = () => seen.saw("pinned or let go elsewhere while the menu is open", pinned === (pin === "Pin") && updates() !== before);
        await app.chooseMenuItem(pin);
        want.push(JSON.stringify(["s", { pinned: pin === "Pin" }]));
      } else {
        await app.chooseMenuItem("Rename");
        await app.waitFor("id:rename:m:s");
        const typed = rng.pick(["mine", "  mine  ", "old", "newer", ""]);
        await app.clear("id:rename:m:s");
        if (typed) await app.type("id:rename:m:s", typed);
        const was = label().split(", ")[1];
        for (let i = rng.int(0, 2); i > 0; i--) await push();
        expect([log.join(), app.value("id:rename:m:s")]).toEqual([log.join(), typed]);
        const now = label().split(", ")[1];
        seen.saw("another title comes while one is typed", now !== was);
        const field = app.value("id:rename:m:s")!.trim();
        const sends = rng.bool();
        log.push(`${sends ? "send" : "let go"} ${JSON.stringify(typed)}`);
        reached = () => {
          const closed = app.count("id:rename:m:s") === 0;
          seen.saw("sent", closed && updates() !== before);
          seen.saw("let go", closed && updates() === before && field && field !== now);
        };
        if (sends) await app.submit("id:rename:m:s");
        else await app.keyboard.press("escape");
        if (sends && typed.trim() && typed.trim() !== s.title) want.push(JSON.stringify(["s", { title: typed.trim() }]));
      }
      expect([log.join(), updates()]).toEqual([log.join(), want.join("\n")]);
      reached();
    }
  });
  seen.all();
});
