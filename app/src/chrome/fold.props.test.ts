import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import { createFold } from "./fold";

test("T224 property: the sidebar is as the user left it, but gone from when the window stops holding it at 220 beside a thread of 400 and an open panel of 240 until it holds them again or the user brings it back; only the user's own choices are stored", async () => {
  const seen = tally("folded away by itself", "back by itself", "brought back in a small window", "closed by the user and left so once there is room", "folded as the panel opens", "back as the panel closes", "brought back for a command");
  await forAll(400, async (rng, log) => {
    const [stored, docked] = [signal(rng.bool()), signal(rng.bool())];
    const writes: boolean[] = [];
    const fold = createFold({ sidebarShown: stored, setSidebarShown: async (on) => void (writes.push(on), stored.set(on)) }, docked);
    let [want, gone, room] = [stored(), false, 0];
    const tight = () => room > 0 && room < (docked() ? 860 : 620);
    let was = false;
    await Promise.resolve();
    for (let i = 0; i < 12; i++) {
      const [before, count] = [fold.shown(), writes.length];
      const op = rng.pick(["size", "size", "panel", "toggle", "reveal"]);
      if (op === "size") fold.room.set((room = rng.pick([500, 619, 620, 859, 860, 1200])));
      else if (op === "panel") docked.set(!docked());
      else if (op === "toggle") fold.toggle();
      else fold.reveal();
      log.push(op === "size" ? `${op} ${room}` : op);
      await Promise.resolve();
      if (op === "toggle" || op === "reveal") [want, gone] = [op === "reveal" || !before, false];
      else if (tight() !== was) gone = was = tight();
      expect([log.join(), fold.shown()]).toEqual([log.join(), want && !gone]);
      expect([log.join(), stored()]).toEqual([log.join(), want]);
      const user = op === "toggle" || op === "reveal";
      if (!user) expect(writes.length).toBe(count);
      const [hid, came] = [before && !fold.shown(), !before && fold.shown()];
      seen.saw("folded away by itself", op === "size" && hid);
      seen.saw("back by itself", op === "size" && came);
      seen.saw("folded as the panel opens", op === "panel" && hid);
      seen.saw("back as the panel closes", op === "panel" && came);
      seen.saw("brought back in a small window", op === "toggle" && came && tight());
      seen.saw("brought back for a command", op === "reveal" && came);
      seen.saw("closed by the user and left so once there is room", op === "size" && !fold.shown() && !tight() && !want);
    }
  });
  seen.all();
});
