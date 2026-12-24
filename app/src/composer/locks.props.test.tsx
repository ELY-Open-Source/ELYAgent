import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { openSetup } from "./openSetup";
import { tally } from "../tally";

test("I63 property: while a send, a setting or a Goal change of a session is on its way its Send is off, a setting or Goal change turns its Goal off too, and the other session's stay on", async () => {
  const seen = tally("send on its way with a text to send", "config on its way with a text to send", "goal on its way with a text to send", "free while the other session's is on its way");
  await forAll(10, async (rng, log) => {
    const app = await open("./Locks.props.fixture.tsx", { width: 900, height: 800, platform: "windows", clock: {} });
    let session = "s";
    const text: Record<string, boolean> = { s: false, t: false };
    const calls: string[] = [];
    const pending = new Map<number, string>();
    const held = (s: string) => [...pending.values()].filter((c) => c.endsWith(` ${s}`)).map((c) => c.split(" ")[0]);
    const take = () => {
      for (const c of (app.accessibility("id:calls")!.label ?? "").split(",").filter(Boolean).slice(calls.length)) pending.set(calls.push(c) - 1, c);
    };
    for (let step = 0; step < 30; step++) {
      const op = rng.pick(["text", "send", "send", "goal", "config", "config", "settle", "settle", "session"]);
      const busy = held(session).length > 0;
      if (op === "text" && !text[session] && !held(session).includes("send")) {
        text[session] = true;
        await app.host.send("text", { unit: "hello", count: 1 });
      } else if (op === "send" && text[session] && !busy) await app.press("id:composer-send");
      else if (op === "goal" && !busy) await app.press("id:composer-goal");
      else if (op === "config" && !busy) {
        await openSetup(app);
        await app.press("id:composer-permission");
        await app.press("id:composer-permission:item:1");
        await app.keyboard.press("escape").catch(() => {});
      } else if (op === "settle" && pending.size) {
        const [i, what] = rng.pick([...pending]);
        const ok = rng.bool();
        pending.delete(i);
        if (what.startsWith("send") && ok) text[what.split(" ")[1]] = false;
        await app.host.send("settle", { i, ok });
      } else if (op === "session") {
        session = session === "s" ? "t" : "s";
        await app.host.send("session", session);
      } else continue;
      log.push(`${op} ${session}`);
      await app.clock!.runFor(400);
      take();
      const on = held(session);
      expect({ log: log.join(), send: app.enabled("id:composer-send"), goal: app.enabled("id:composer-goal") }).toEqual({ log: log.join(), send: text[session] && on.length === 0, goal: on.length === 0 || (on.length === 1 && on[0] === "send") });
      const [typed, free] = [app.value("id:composer-input"), app.enabled("id:composer-send")];
      for (const kind of ["send", "config", "goal"] as const) seen.saw(`${kind} on its way with a text to send`, typed && !free && on.includes(kind));
      seen.saw("free while the other session's is on its way", typed && free && pending.size > 0);
    }
  });
  seen.all();
});

/** The most a WebSocket message to Core may hold, and the room Send may keep for what goes with the text. */
const LIMIT = 8 * 1024 * 1024;
const SPARE = 8 * 1024;

test("I42 property: Send is off for a message, with no attachments too, that would not fit one 8 MiB frame, and on for one that leaves 8 KiB", async () => {
  const app = await open("./Locks.props.fixture.tsx", { width: 900, height: 800, platform: "windows" });
  const units = [["a", 1], ['"', 2], ["文", 3]] as const;
  const seen = tally("over", "under", "characters of several bytes");
  await forAll(9, async (rng, log) => {
    // A quote takes two bytes once escaped, and a CJK character three.
    const [unit, bytes] = rng.pick(units);
    const over = rng.bool();
    const count = Math.floor((over ? LIMIT : LIMIT - SPARE) / bytes);
    const text = unit.repeat(count);
    const frame = Buffer.byteLength(JSON.stringify({ id: 1, method: "session.send", params: { session: "s", text } }));
    log.push(`${frame} bytes of ${unit}`);
    expect([log.join(), frame > LIMIT]).toEqual([log.join(), over]);
    await app.host.send("text", { unit, count });
    await app.waitUntil(() => app.enabled("id:composer-send") === !over, { timeout: 3000 }).catch(() => {});
    expect([log.join(), app.enabled("id:composer-send")]).toEqual([log.join(), !over]);
    const held = app.value("id:composer-input") ?? "";
    seen.saw(app.enabled("id:composer-send") ? "under" : "over", Buffer.byteLength(JSON.stringify(held)) > LIMIT - 2 * SPARE);
    seen.saw("characters of several bytes", Buffer.byteLength(JSON.stringify(held.slice(-1))) > 3);
  });
  seen.all();
}, 60_000);
