import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { At } from "./Menus.props.fixture";

/** Half a cross-fade: under reduced motion a menu comes and goes this long after it is asked to. */
const SWAP = 75;
/** With motion a menu is up at once and goes this long after it is asked to. */
const LEAVE = 120;
const MENUS = {
  pick: { id: "pick", item: 1, chosen: "pick two", opened: "pick open", retry: "pick retry" },
  goal: { id: "composer-goal", item: 1, chosen: "goal false", opened: null, retry: null },
  swarm: { id: "composer-swarm", item: 0, chosen: "swarm one", opened: "swarm open", retry: "swarm retry" },
} as const;

for (const reducedMotion of [false, true]) {
  test(`T212 property: over presses, choices, Escape, session switches, lost connections, controls going off and lists emptying, each menu that opens in its button's place is up exactly while asked for, acts once per choice, retries an empty list and hands focus back${reducedMotion ? ", under reduced motion too" : ""}`, async () => {
    const seen = tally(
      ...(["pick", "goal", "swarm"] as const).flatMap((k) => [`${k}: chosen`, `${k}: Escape`, `${k}: focus back, opened with Enter`, `${k}: session switched while up`, `${k}: offline while up`, `${k}: off while up`] as const),
      ...(["pick", "swarm"] as const).flatMap((k) => [`${k}: list emptied while up`, `${k}: empty list retried`] as const),
      ...(reducedMotion ? (["turned back halfway"] as const) : []),
    );
    let turn = 0;
    await forAll(60, async (rng, log) => {
      const app = await open("./Menus.props.fixture.tsx", { width: 1000, height: 700, platform: "windows", host: {}, clock: {}, reducedMotion });
      app.clock!.pause();
      const kind = (["pick", "goal", "swarm"] as const)[turn++ % 3];
      const m = MENUS[kind];
      const lists = kind === "goal" ? null : kind;
      type Seen = Parameters<typeof seen.saw>[0];
      /** Situations begun, each with how the screen shows it reached, until the next step but a wait. */
      let due: [Seen, () => unknown][] = [];
      let got: string[] = [];
      const up = () => app.shows(`id:${m.id}:menu`);
      const retried = (from: number): [Seen, () => unknown][] => (lists ? [[`${lists}: empty list retried`, () => got.slice(from).includes(m.retry!) && app.accessibility("id:listed")!.label === "0"]] : []);
      /** What comes next by plan: runs of steps chance seldom strings together. */
      let plan: string[] = [];
      const at: At = { key: "a", online: true, off: false, full: true };
      const calls: string[] = [];
      let [now, target, shown, focused] = [0, false, false, false];
      /** The swap a cross-fade has yet to make. */
      let swap = null as { at: number; up: boolean } | null;
      const off = () => at.off || !at.online;
      const canOpen = () => !off() && (at.full || !m.retry);
      const same = (what: string, got: unknown, want: unknown) => expect([log.join(), what, got]).toEqual([log.join(), what, want]);
      const ask = (up: boolean) => {
        target = up;
        if (up && m.opened) calls.push(m.opened);
        if (reducedMotion || !up) swap = { at: now + (reducedMotion ? SWAP : LEAVE), up };
        else [shown, focused, swap] = [true, false, null];
      };
      const drop = () => ([target, shown, swap] = [false, false, null]);
      const run = async (ms: number) => {
        await app.clock!.runFor(ms);
        now += ms;
        if (!swap || swap.at > now) return;
        [shown, focused, swap] = [swap.up, !swap.up, null];
      };
      const press = () => {
        if (!canOpen()) calls.push(m.retry!);
        else ask(!target);
      };

      log.push(m.id);
      for (let step = 0; step < 24; step++) {
        if (!plan.length && !shown && !target && !off() && rng.int(0, 5) === 0) plan = at.full ? ["press", "wait", rng.pick(["choose", "escape", "key", "online", "off", "full"]), "wait"] : ["press"];
        const op = plan.shift() ?? rng.pick(["press", "press", "press", "enter", "choose", "choose", "escape", "wait", "wait", "key", "online", "off", "full"]);
        const [was, from] = [up(), got.length];
        if (op === "press") {
          if (shown || off()) continue;
          log.push(op);
          due = retried(from);
          // The last call was to open, the menu was not up yet, and this press neither asked again nor let it come.
          const [asked, since] = [m.opened !== null && got.at(-1) === m.opened && !was, now];
          if (reducedMotion) due.push(["turned back halfway" as Seen, () => asked && got.length === from && !up() && now - since > 2 * SWAP]);
          await app.press(`id:${m.id}`);
          press();
        } else if (op === "enter") {
          if (shown || swap || !focused) continue;
          log.push(op);
          await app.keyboard.press("enter");
          due = [...retried(from), [`${kind}: focus back, opened with Enter`, () => !was && up()]];
          press();
        } else if (op === "choose") {
          if (!shown || !target) continue;
          log.push(op);
          await app.press(`id:${m.id}:item:${m.item}`);
          calls.push(m.chosen);
          due = [[`${kind}: chosen`, () => was && got.slice(from).includes(m.chosen)]];
          plan = ["wait", "enter"];
          ask(false);
        } else if (op === "escape") {
          if (!shown || !target) continue;
          log.push(op);
          await app.keyboard.press("escape");
          due = [[`${kind}: Escape`, () => was && !up() && got.length === from]];
          plan = ["wait", "enter"];
          ask(false);
        } else if (op !== "wait") {
          if (op === "key") at.key = at.key === "a" ? "b" : "a";
          else at[op as "online" | "off" | "full"] = !at[op as "online" | "off" | "full"];
          log.push(`${op} ${at[op as keyof At]}`);
          const dimmed = () => app.accessibility(`id:${m.id}`)!.disabled;
          due = [];
          if (op === "key") due.push([`${kind}: session switched while up`, () => was && !up()]);
          else if (op === "online") due.push([`${kind}: offline while up`, () => was && !up() && dimmed()]);
          else if (op === "off") due.push([`${kind}: off while up`, () => was && !up() && dimmed()]);
          else if (lists) due.push([`${lists}: list emptied while up`, () => was && !up() && app.accessibility("id:listed")!.label === "0"]);
          await app.host.send("at", { ...at });
          focused = false;
          if (op === "key" || !at.online || (target && !canOpen())) drop();
        }
        const ms = op === "wait" ? 300 : rng.pick([1, 25, 300]);
        log.push(`${ms} ms`);
        await run(ms);
        // A swap due about now may fall on either side of the frame.
        while (swap && Math.abs(swap.at - now) < 20) await run(25);
        same("menu", up(), shown);
        const heard = app.accessibility(`id:${m.id}`)!;
        same("off", Boolean(heard.disabled), off() || (!canOpen() && !m.retry));
        if (m.id === "pick") same("spoken", String(heard.value).includes("one, agent"), true);
        same("calls", (got = JSON.parse(app.accessibility("id:calls")!.label!)), calls);
        if (ms === 300) same("button hidden", app.viewStyle(`id:${m.id}`)!.effectiveOpacity === 0, shown);
        due = due.filter(([name, reached]) => {
          const hit = reached();
          seen.saw(name, hit);
          return !hit;
        });
      }
    });
    seen.all();
  });
}

test("T228: a menu closed and, while it leaves, dropped by a session switch, then opened again stays up: the first way out does not take the new one down", async () => {
  for (const id of ["pick", "composer-goal", "composer-swarm"]) {
    const app = await open("./Menus.props.fixture.tsx", { width: 1000, height: 700, platform: "windows", host: {}, clock: {} });
    app.clock!.pause();
    await app.press(`id:${id}`);
    await app.clock!.runFor(300);
    await app.keyboard.press("escape");
    await app.clock!.runFor(40);
    expect([id, "leaving", app.shows(`id:${id}:menu`)]).toEqual([id, "leaving", true]);
    await app.host.send("at", { key: "b", online: true, off: false, full: true });
    expect([id, "dropped", app.shows(`id:${id}:menu`)]).toEqual([id, "dropped", false]);
    await app.press(`id:${id}`);
    await app.clock!.runFor(300);
    expect([id, "open again", app.shows(`id:${id}:menu`)]).toEqual([id, "open again", true]);
  }
});

test("T228: a menu dropped by a session switch while it leaves does not then put the focus on its button", async () => {
  for (const id of ["pick", "composer-goal", "composer-swarm"]) {
    const app = await open("./Menus.props.fixture.tsx", { width: 1000, height: 700, platform: "windows", host: {}, clock: {} });
    app.clock!.pause();
    const focused = async () => {
      await app.keyboard.press("enter");
      await app.clock!.runFor(300);
      return app.shows(`id:${id}:menu`);
    };
    await app.press(`id:${id}`);
    await app.clock!.runFor(300);
    await app.keyboard.press("escape");
    await app.clock!.runFor(40);
    await app.host.send("at", { key: "b", online: true, off: false, full: true });
    await app.clock!.runFor(300);
    expect([id, "dropped", await focused()]).toEqual([id, "dropped", false]);
    await app.press(`id:${id}`);
    await app.clock!.runFor(300);
    await app.keyboard.press("escape");
    await app.clock!.runFor(300);
    expect([id, "closed", await focused()]).toEqual([id, "closed", true]);
  }
});
