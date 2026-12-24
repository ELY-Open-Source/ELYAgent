import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { FakeCore, until } from "./core.fake";
import { connectMachines } from "./machines";
import { tally } from "../tally";

test("I53 property: whichever peers drop and come back, and whatever the directory said meanwhile, each peer whose sessions list again is read from the directory at once and shown online", async () => {
  const seen = tally("one comes back", "one drops while another is away", "the directory read while one is away");
  await forAll(25, async (rng, log) => {
    const here = new FakeCore();
    const ids = ["p", "q", "r"].slice(0, rng.int(1, 3));
    const peers = new Map(ids.map((id) => [id, new FakeCore()]));
    const up = new Map(ids.map((id) => [id, true]));
    let reads = 0;
    const net = {
      local: here.dial,
      dial: (id: string) => peers.get(id)!.dial,
      list: async () => (reads++, [{ id: "local", name: "here", online: true }, ...ids.map((id) => ({ id, name: id, online: up.get(id)! }))]),
    };
    const conn = connectMachines(() => {}, net);
    const shown = () => Object.fromEntries(conn.machines().filter((m) => m.machine.id !== "local").map((m) => [m.machine.id, m.machine.online]));
    const right = () => ids.every((id) => shown()[id] === up.get(id));
    await until(right);
    for (let step = 0; step < 8; step++) {
      const id = rng.pick(ids);
      const peer = peers.get(id)!;
      const back = !up.get(id);
      const before = reads;
      const was = shown();
      up.set(id, back);
      if (back) {
        peer.now = peer.downUntil;
        conn.coreFor(id)!.reconnect();
      } else peer.cut(60_000);
      if (!back && rng.bool()) conn.refresh();
      log.push(`${id} ${back ? "back" : "gone"}`);
      await until(() => conn.coreFor(id)!.listed() === back);
      await until(right);
      if (back) expect(reads > before).toBe(true);
      const now = shown();
      seen.saw("one drops while another is away", was[id] && !now[id] && ids.some((other) => other !== id && !now[other]));
      seen.saw("one comes back", !was[id] && now[id]);
      seen.saw("the directory read while one is away", !now[id] && reads > before);
    }
    conn.local.close();
    for (const id of ids) conn.coreFor(id)!.close();
  });
  seen.all();
}, 120_000);
