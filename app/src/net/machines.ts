import { cleanup, computed, effect, signal, untracked } from "nsh";
import type { Machine } from "../protocol/Machine";
import { shortNamed, type MachineSessions } from "../tree/model";
import { Core, local, localDial, localMachines, type Dial } from "./core";

/** This machine's Core and one Core per peer in the machine directory; a peer stays connected while listed, online or not, so its cached sessions and open thread survive offline periods. `onDrop` gets each peer that leaves the directory. */
export function connectMachines(onDrop: (id: string) => void, net: { local: Dial; dial: (id: string) => Dial; list: () => Promise<Machine[]> } = { local, dial: localDial, list: localMachines }) {
  const localCore = new Core(net.local);
  localCore.run();
  const peers = new Map<string, Core>();
  const peersVersion = signal(0);
  const directory = signal<Machine[]>([]);
  let seq = 0;

  const DIR_POLL_MS = 60_000;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const clearPoll = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  cleanup(() => {
    clearPoll();
    localCore.close();
    for (const peer of peers.values()) peer.close();
    peers.clear();
  });

  const coreFor = (machineId: string | null | undefined): Core | null => {
    peersVersion();
    if (!machineId) return null;
    if (machineId === "local") return localCore;
    return peers.get(machineId) ?? null;
  };

  const syncPeers = (list: readonly Machine[]) => {
    const keep = new Set(list.filter((m) => m.id !== "local").map((m) => m.id));
    let changed = false;
    for (const [id, peer] of peers) {
      if (!keep.has(id)) {
        peer.close();
        peers.delete(id);
        onDrop(id);
        listed.delete(id);
        changed = true;
      }
    }
    for (const id of keep) {
      if (!peers.has(id)) {
        const peer = new Core(net.dial(id));
        peer.run();
        peers.set(id, peer);
        changed = true;
      }
    }
    if (changed) peersVersion.set(peersVersion() + 1);
  };

  const refresh = () => {
    if (!localCore.listed()) return;
    const at = ++seq;
    net.list().then(
      (list) => {
        if (at !== seq) return;
        directory.set(list);
        syncPeers(list);
      },
      (e) => console.error(`app: GET /api/machines failed: ${e}`),
    );
  };

  effect(() => {
    clearPoll();
    if (!localCore.listed()) {
      ++seq;
      return;
    }
    refresh();
    pollTimer = setInterval(refresh, DIR_POLL_MS);
  });

  /** Whether each peer had listed its sessions when last seen, so one that comes back reads the directory again instead of waiting for the poll. */
  const listed = new Map<string, boolean>();
  effect(() => {
    peersVersion();
    let back = false;
    for (const [id, peer] of peers) {
      const now = peer.listed();
      if (now && !listed.get(id)) back = true;
      listed.set(id, now);
    }
    if (back) untracked(refresh);
  });

  /** Every machine with its sessions; a peer counts as online only while this machine's Core and the peer's own link are both up. */
  const machines = computed((): MachineSessions[] => {
    peersVersion();
    const localOnline = localCore.state() === "open" && localCore.listed();
    const list = directory();
    if (!list.length) {
      if (!localOnline) return [];
      return [{ machine: { id: "local", name: "local", online: true }, sessions: localCore.sessions() }];
    }
    return shortNamed(list).map((m) => {
      if (m.id === "local") {
        return { machine: { ...m, online: m.online && localOnline }, sessions: localCore.sessions() };
      }
      const peer = peers.get(m.id);
      const peerOnline = localOnline && m.online && peer?.state() === "open" && peer.listed();
      return { machine: { ...m, online: peerOnline }, sessions: peer?.sessions() ?? [] };
    });
  });

  return { local: localCore, coreFor, machines, refresh };
}
