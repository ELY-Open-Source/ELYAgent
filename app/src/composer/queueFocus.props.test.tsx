import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

test("I81 property: with Ctrl+Return as the send key, it saves a queued edit exactly while that edit's own input has the focus, through edits opened, closed, left and whose messages go", async () => {
  const seen = tally("pressed in the edit", "pressed after leaving the edit", "pressed on an edit opened after one closed", "pressed on an edit opened after one's message went");
  await forAll(30, async (rng, log) => {
    const app = await open("./Queue.fixture.tsx", { width: 700, height: 800, platform: "windows", storage: { scenario: "running", sendKey: "mod-enter" } });
    await app.waitFor("id:queue");
    let ids = ["q1", "q2", "q3"];
    let editing: string | null = null;
    let focused = false;
    /** How the last focused edit ended, until another takes the focus. */
    let lost = "" as "" | "closed" | "left" | "gone";
    const inputs = () => ["q1", "q2", "q3"].filter((id) => app.count(`id:queue-input:${id}`) > 0);
    const end = (how: "closed" | "gone") => {
      if (focused) lost = how;
      else if (lost === "left") lost = "";
    };
    for (let step = 0; step < 24 && ids.length; step++) {
      let pressed: string | null = null;
      const op = rng.pick(["edit", "edit", "type", "type", "leave", "close", "drop", "save", "save"]);
      if (op === "edit" && editing === null) {
        editing = rng.bool() ? ids[0] : rng.pick(ids);
        await app.press(`id:queue-edit:${editing}`);
      } else if (op === "type" && editing !== null) {
        [focused, lost] = [true, ""];
        await app.type(`id:queue-input:${editing}`, "x");
      } else if (op === "leave" && editing !== null) {
        const before = app.value("id:composer-input") ?? "";
        await app.type("id:composer-input", "c");
        if (focused && app.value("id:composer-input") === `${before}c`) lost = "left";
        focused = false;
      } else if (op === "close") {
        await app.host.send("close");
        if (inputs().length === 0) end("closed");
        [editing, focused] = [null, false];
      } else if (op === "drop" && ((focused && editing === ids[0]) || rng.int(0, 3) === 0)) {
        await app.host.send("drop");
        if (editing === ids[0]) {
          if (inputs().length === 0) end("gone");
          [editing, focused] = [null, false];
        }
        ids = ids.slice(1);
      } else if (op === "save" && editing !== null) {
        await app.keyboard.press("mod+enter");
        pressed = editing;
        if (focused) [editing, focused] = [null, false];
      } else continue;
      log.push(`${op}${editing ? ` ${editing}` : ""}${focused ? " focused" : ""}`);
      expect(inputs()).toEqual(editing === null ? [] : [editing]);
      if (pressed === null) continue;
      const open = inputs().includes(pressed);
      seen.saw("pressed in the edit", !open && app.accessibility("id:did")!.name === `edit:${pressed}`);
      seen.saw("pressed after leaving the edit", open && lost === "left");
      seen.saw("pressed on an edit opened after one closed", open && lost === "closed");
      seen.saw("pressed on an edit opened after one's message went", open && lost === "gone");
    }
  });
  seen.all();
}, 60_000);
