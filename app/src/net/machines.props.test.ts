import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { FakeCore, until } from "./core.fake";
import { connectMachines } from "./machines";
import type { Session } from "../protocol/Session";
import { tally } from "../tally";

test("B751 property: a Tailscale machine that was online in this run stays listed with its Core and its sessions, though its link is down, while the directory says it is offline, one never online is not shown, a paired device is shown either way, and any machine the directory leaves out is dropped", async () => {
  const seen = tally("kept while offline with its sessions", "back online on the same Core", "never online, not shown", "a paired device offline", "left out and dropped");
  await forAll(40, async (rng, log) => {
    const here = new FakeCore();
    const ids = ["ely-a", "ely-b", "m_c"];
    const far = new Map(ids.map((id) => [id, new FakeCore()]));
    for (const [id, peer] of far) peer.sessions = [{ id: `s-${id}`, rev: 1 } as Session];
    /** The machines whose Core has listed its sessions. */
    const told = new Set<string>();
    let list: { id: string; name: string; online: boolean }[] = [];
    const dropped: string[] = [];
    const conn = connectMachines((id) => void dropped.push(id), { local: here.dial, dial: (id) => far.get(id)!.dial, list: async () => [{ id: "local", name: "here", online: true }, ...list] });
    await until(() => conn.local.listed());
    let cores = new Map<string, unknown>();
    let was = new Map<string, boolean>();
    for (let step = 0; step < 10; step++) {
      list = ids.filter(() => rng.int(0, 3) > 0).map((id) => ({ id, name: id, online: rng.bool() }));
      log.push(list.map((m) => m.id + (m.online ? "" : "-")).join(" ") || "none");
      dropped.length = 0;
      for (const m of list) {
        const peer = far.get(m.id)!;
        if (m.online) peer.now = peer.downUntil;
        else peer.cut(60_000);
      }
      conn.refresh();
      const want = list.filter((m) => m.online || m.id === "m_c" || cores.has(m.id));
      const shown = () => conn.machines().map((m) => m.machine.id).filter((id) => id !== "local");
      await until(() => shown().join() === want.map((m) => m.id).join() && want.every((m) => conn.coreFor(m.id)) && ids.every((id) => want.some((m) => m.id === id) || !conn.coreFor(id)));
      expect(dropped.sort()).toEqual([...cores.keys()].filter((id) => !want.some((m) => m.id === id)).sort());
      const kept = want.filter((m) => cores.has(m.id));
      for (const m of kept) expect(conn.coreFor(m.id)).toBe(cores.get(m.id));
      for (const id of [...told]) if (!want.some((m) => m.id === id)) told.delete(id);
      for (const m of want) if (m.online) told.add(m.id);
      const row = (id: string) => conn.machines().find((x) => x.machine.id === id)!;
      await until(() => want.every((m) => row(m.id).machine.online === m.online));
      for (const m of want) expect([m.id, row(m.id).sessions.map((s) => s.id)]).toEqual([m.id, told.has(m.id) ? [`s-${m.id}`] : []]);
      seen.saw("kept while offline with its sessions", kept.some((m) => m.id !== "m_c" && !row(m.id).machine.online && row(m.id).sessions.length));
      seen.saw("back online on the same Core", kept.some((m) => m.online && was.get(m.id) === false && conn.coreFor(m.id) === cores.get(m.id)));
      seen.saw("never online, not shown", list.some((m) => m.id !== "m_c" && !shown().includes(m.id)));
      seen.saw("a paired device offline", want.some((m) => m.id === "m_c" && !m.online && shown().includes(m.id)));
      seen.saw("left out and dropped", dropped.length);
      cores = new Map(want.map((m) => [m.id, conn.coreFor(m.id)]));
      was = new Map(want.map((m) => [m.id, m.online]));
    }
    conn.local.close();
    for (const id of cores.keys()) conn.coreFor(id)!.close();
  });
  seen.all();
}, 120_000);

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
