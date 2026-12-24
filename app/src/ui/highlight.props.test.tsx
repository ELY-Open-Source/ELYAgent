import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

test("I70 property: whatever row is lit, moved or let go and however the column grows and shrinks, the selection's fill is drawn exactly while the column has a height (B572)", async () => {
  const seen = tally("no height with a row lit", "height again after none", "lit", "let go", "moved");
  await forAll(20, async (rng, log) => {
    const app = await open("./Highlight.props.fixture.tsx", { width: 300, height: 400, platform: "windows", clock: {}, reducedMotion: rng.bool() });
    let target = null as { key: string; y: number; h: number } | null;
    let height = 300;
    const look = () => ({ row: app.accessibility("id:lit")!.label ?? "", tall: app.layout("id:fill")?.height ?? 0 });
    let was = look();
    for (let step = 0; step < 14; step++) {
      const op = rng.pick(["light", "light", "move", "none", "height", "height"]);
      if (op === "light") target = { key: rng.pick(["a", "b", "c"]), y: rng.int(0, 8) * 28, h: 28 };
      else if (op === "move" && target) target = { ...target, y: rng.int(0, 8) * 28 };
      else if (op === "none") target = null;
      else if (op === "height") await app.host.send("height", (height = rng.pick([0, 1, 300])));
      await app.host.send("target", { spot: target });
      await app.clock!.runFor(rng.pick([0, 40, 300]));
      log.push(`${op} ${target?.key ?? "none"} in ${height}`);
      expect([log.join(), app.count("id:fill-rail")]).toEqual([log.join(), height > 0 ? 1 : 0]);
      const now = look();
      seen.saw("no height with a row lit", now.tall === 0 && now.row);
      seen.saw("height again after none", was.tall === 0 && now.tall > 0);
      seen.saw("lit", !was.row && now.row);
      seen.saw("let go", was.row && !now.row);
      seen.saw("moved", was.row && was.row !== now.row && was.row[0] === now.row[0]);
      was = now;
    }
  });
  seen.all();
});
