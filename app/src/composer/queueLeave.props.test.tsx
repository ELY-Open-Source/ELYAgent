import { expect, open, test } from "nsh/test";
import { tally } from "../tally";

/** What happens to the message being edited, in order: `save` its edit, Core lands or refuses it, the message leaves the queue, the user goes to another session and comes back. */
type Step = "save" | "land" | "refuse" | "leave" | "away" | "back";
const ORDERS: Step[][] = [["leave"], ["save", "land", "leave"], ["save", "refuse", "leave"], ["save", "leave", "land"], ["save", "leave", "refuse"]];
const EDITS = { changed: "first now", "left as it was": "first", emptied: "" };

/** `order` as it is, and with the user away over each stretch of it that holds no save, which only the session shown can make. */
const trips = (order: Step[]): Step[][] =>
  [order, ...order.flatMap((_, i) => order.slice(i).map((_, n) => [order.slice(0, i), order.slice(i, i + n + 1), order.slice(i + n + 1)]))
    .filter(([, gone]) => !gone.includes("save"))
    .map(([a, gone, b]): Step[] => [...a, "away", ...gone, "back", ...b])];

test("I11 exhaustive (B678): whether the edit of a queued message was never saved, landed or was refused, before or after the message left the queue, and whichever of it happened while another session was shown, the edited text joins that session's draft once, as soon as the session is shown, the message is gone and no save is on its way, exactly when it was changed, is not empty and no save landed; else the draft stays as it was; the other session's draft stays empty", async () => {
  const seen = tally("joined, never saved", "joined, refused before it left", "joined, refused after it left", "joined on coming back", "joined a draft with text", "kept out, landed before it left", "kept out, landed after it left", "kept out, left as it was", "kept out, emptied");
  const app = await open("./QueueLeave.props.fixture.tsx", { width: 900, height: 700, platform: "windows", reducedMotion: true });
  const draft = () => app.value("id:composer-input") ?? "";
  const calls = () => (app.accessibility("id:calls")!.label ?? "").split("\n");
  /** What the screen and the calls tell of `mine`: read after each step, so the counts below rest on what was seen. */
  const look = (mine: string) => ({
    shown: app.shows(`text:${mine}`),
    saved: calls().some((c) => c.startsWith(`${mine} edit q1`)),
    refused: app.count("id:queue-error") > 0,
    listed: app.count("id:queue-item:q1") > 0,
    text: app.count("id:queue-text:q1") > 0 ? app.accessibility("id:queue-text:q1")!.name : null,
    draft: draft(),
  });
  let cases = 0;
  for (const order of ORDERS.flatMap(trips)) {
    for (const [how, text] of Object.entries(EDITS)) {
      // An empty edit cannot be saved.
      if (!text && order.includes("save")) continue;
      for (const before of ["", "a draft"]) {
        const [mine, other] = [`m:s${++cases}`, `m:o${cases}`];
        const log = [how, before || "no draft", ...order].join();
        await app.host.send("begin", { at: mine, draft: before });
        await app.host.send("show", mine);
        await app.press("id:queue-edit:q1");
        if (how === "changed") await app.type("id:queue-input:q1", " now");
        if (how === "emptied") await app.clear("id:queue-input:q1");
        const opened = app.value("id:queue-input:q1");
        const seenOf = [look(mine)];
        let [shown, saving, editing, inQueue, want] = [true, false, true, true, before];
        for (const step of order) {
          if (step === "save") {
            await app.press("id:queue-save:q1");
            saving = true;
            expect([log, calls().at(-1)]).toEqual([log, `${mine} edit q1 ${text}`]);
          } else if (step === "leave") {
            await app.host.send("leave", mine);
            inQueue = false;
          } else if (step === "away" || step === "back") {
            shown = step === "back";
            await app.host.send("show", shown ? mine : other);
          } else {
            await app.host.send("settle", step === "land");
            saving = false;
            if (step === "land") editing = false;
          }
          if (shown && !inQueue && editing && !saving) {
            editing = false;
            if (how === "changed") want = before ? `${before}\n\n${text}` : text;
          }
          expect([log, step, draft(), app.count("id:queue-input:q1")]).toEqual([log, step, shown ? want : "", Number(shown && editing && inQueue)]);
          const last = seenOf.at(-1)!;
          const now = look(mine);
          seenOf.push(now);
          const joined = now.shown && !now.listed && now.draft.endsWith("first now");
          const fresh = joined && !(last.shown && last.draft === now.draft);
          seen.saw("joined, never saved", fresh && !now.saved);
          seen.saw("joined, refused before it left", fresh && last.shown && last.listed && last.refused);
          seen.saw("joined, refused after it left", fresh && last.shown && !last.listed && !last.refused && now.refused);
          seen.saw("joined on coming back", fresh && !last.shown);
          seen.saw("joined a draft with text", fresh && now.draft.startsWith("a draft"));
        }
        const end = seenOf.at(-1)!;
        const out = end.shown && !end.listed && !end.draft.endsWith("first now");
        const sent = calls().includes(`${mine} edit q1 first now`);
        const landedListed = seenOf.some((s) => s.shown && s.text === "first now");
        seen.saw("kept out, landed before it left", out && landedListed);
        seen.saw("kept out, landed after it left", out && sent && !end.refused && !landedListed && seenOf.some((s) => s.shown && s.saved && !s.listed));
        seen.saw("kept out, left as it was", out && opened === "first");
        seen.saw("kept out, emptied", out && opened === "");
      }
    }
  }
  // Each order alone and away over each stretch without its save: 2 for a lone leave, 4 for the others; changed and unchanged, with and without a draft, and emptied for a lone leave.
  expect(cases).toBe((2 + 4 * 4) * 4 + 2 * 2);
  seen.all();
}, 60_000);
