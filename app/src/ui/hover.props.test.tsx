import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const CAPTIONS = ["window-minimize", "window-maximize", "window-close"];

test("I70 property: a caption key is lit from the pointer's entry until it leaves, presses it or the window's focus goes; Send is lit exactly while the pointer is over it and it can be pressed", async () => {
  const seen = tally("the pointer leaves a lit key", "a lit key pressed", "the focus goes from a lit key", "Send lit", "Send off under the pointer", "Send on again under the pointer");
  await forAll(12, async (rng, log) => {
    const app = await open("./Hover.props.fixture.tsx", { width: 600, height: 300, platform: "windows" });
    const look = (id: string) => app.viewStyle(`id:${id}`)!.backgroundColor ?? null;
    const idle = look("send");
    await app.hover("id:send");
    const lit = look("send");
    await app.hover("id:window-title");
    expect(lit === idle).toBe(false);
    let over = "window-title";
    let caption: string | null = null;
    let [focused, enabled] = [true, true];
    const litKeys = () => CAPTIONS.filter((id) => look(id) !== null);
    let was = { keys: litKeys(), send: look("send"), on: app.enabled("id:send") };
    for (let step = 0; step < 30; step++) {
      const op = rng.pick(["move", "move", "move", "press", "focus", "enable"]);
      if (op === "move") {
        const to = rng.pick([...CAPTIONS, "window-title", "send", "send"]);
        log.push(to);
        await app.hover(`id:${to}`);
        if (to !== over) caption = CAPTIONS.includes(to) ? to : null;
        over = to;
      } else if (op === "press" && CAPTIONS.includes(over)) {
        log.push(`press ${over}`);
        await app.press(`id:${over}`);
        caption = null;
      } else if (op === "focus") {
        focused = !focused;
        log.push(`focused ${focused}`);
        await app.host.send("focused", focused);
        if (!focused) caption = null;
      } else if (op === "enable") {
        enabled = !enabled;
        log.push(`enabled ${enabled}`);
        await app.host.send("enabled", enabled);
      }
      expect(litKeys()).toEqual(caption ? [caption] : []);
      if (enabled) expect(look("send")).toBe(over === "send" ? lit : idle);
      else expect([lit, idle].includes(look("send"))).toBe(false);
      const now = { keys: litKeys(), send: look("send"), on: app.enabled("id:send") };
      const dark = was.keys.length > 0 && !now.keys.includes(was.keys[0]);
      seen.saw("the pointer leaves a lit key", op === "move" && dark);
      seen.saw("a lit key pressed", op === "press" && dark);
      seen.saw("the focus goes from a lit key", op === "focus" && dark);
      seen.saw("Send lit", now.on && now.send === lit);
      seen.saw("Send off under the pointer", was.on && was.send === lit && !now.on && now.send !== lit);
      seen.saw("Send on again under the pointer", !was.on && now.on && now.send === lit);
      was = now;
    }
  });
  seen.all();
}, 120_000);
