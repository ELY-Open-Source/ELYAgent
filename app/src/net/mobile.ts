import { cleanup, effect, lifecycle, platform, signal, Storage, untracked } from "nsh";
import { connect } from "websocket";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import type { Machine } from "../protocol/Machine";
import { normalizeHubUrl, normalizePairingCode } from "../settings/connection";
import type { MachineSessions } from "../tree/model";
import { Core, Failed, type Dial } from "./core";

export const MOBILE_LINK_KEY = "mobile.link";
const PAIR_TIMEOUT_MS = 10_000;
const DIR_POLL_MS = 15_000;
const REVOKE_CHECK_THROTTLE_MS = 2_000;
const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/;

export type MobileSavedLink = {
  via: "cloudflare";
  url: string;
  id: string;
  token: string;
};

export type MobileConnState = "unlinked" | "revoked" | "connecting" | "open" | "reconnecting";

export type MobileStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
};

export type MobileFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type MobileDeps = {
  storage?: MobileStorage;
  fetch?: MobileFetch;
  dial?: (url: string, token: string, machineId: string) => Dial;
  deviceName?: string;
  pollMs?: number;
  watchLifecycle?: boolean;
};

export class HubRevokedError extends Error {
  constructor(status: number) {
    super(`hub returned ${status}`);
    this.name = "HubRevokedError";
  }
}

/** Validates persisted mobile Cloudflare credentials from Storage. */
export function parseMobileLink(raw: string | null): MobileSavedLink | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MobileSavedLink> | null;
    if (!parsed || parsed.via !== "cloudflare") return null;
    const url = typeof parsed.url === "string" ? normalizeHubUrl(parsed.url) : null;
    const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    if (!url || !VALID_ID.test(id) || id === "local" || !token) return null;
    return { via: "cloudflare", url, id, token };
  } catch (e) {
    console.warn(`mobile: invalid stored link JSON: ${e}`);
    return null;
  }
}

/** Converts an HTTP(S) hub base URL to a WebSocket tunnel URL for one machine id. */
export function hubWsUrl(baseUrl: string, machineId: string): string {
  const wsBase = baseUrl.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://").replace(/\/+$/, "");
  return `${wsBase}/api/m/${encodeURIComponent(machineId)}`;
}

async function fetchWithTimeout(fetchFn: MobileFetch, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const hasAbort = typeof AbortController !== "undefined";
  const controller = hasAbort ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchFn(url, controller ? { ...init, signal: controller.signal } : init), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Pairs this phone directly with a Cloudflare hub (`POST /api/pair` with `kind: "device"`). */
export async function pairDeviceCloudflare(
  rawUrl: string,
  rawCode: string,
  deviceName: string,
  fetchFn: MobileFetch = fetch,
): Promise<MobileSavedLink> {
  const url = normalizeHubUrl(rawUrl);
  if (!url) throw new Failed({ kind: "bad_request", message: "invalid hub url" });
  const code = normalizePairingCode(rawCode);
  if (!code) throw new Failed({ kind: "bad_request", message: "invalid pairing code format" });
  const name = deviceName.trim().slice(0, 64) || "Phone";
  let res: Response;
  try {
    res = await fetchWithTimeout(
      fetchFn,
      `${url}/api/pair`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, kind: "device", name }),
      },
      PAIR_TIMEOUT_MS,
    );
  } catch (e) {
    throw new Failed({ kind: "upstream", message: String(e) });
  }
  if (res.status === 401) throw new Failed({ kind: "invalid_code", message: "Pairing code is invalid or expired" });
  if (res.status === 429) throw new Failed({ kind: "rate_limited", message: "Too many failed attempts; try again later" });
  if (res.status === 400) throw new Failed({ kind: "bad_request", message: "invalid pairing code format" });
  if (!res.ok) throw new Failed({ kind: "upstream", message: `HTTP ${res.status}` });

  let parsed: { id?: unknown; kind?: unknown; token?: unknown };
  try {
    parsed = (await res.json()) as { id?: unknown; kind?: unknown; token?: unknown };
  } catch (e) {
    throw new Failed({ kind: "upstream", message: `invalid hub reply: ${e}` });
  }
  const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
  const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
  if (parsed.kind !== "device" || !VALID_ID.test(id) || id === "local" || !token) {
    throw new Failed({ kind: "upstream", message: "hub returned invalid device credentials" });
  }
  return { via: "cloudflare", url, id, token };
}

/** Fetches paired machines directly from a Cloudflare hub (`GET /api/machines`). */
export async function fetchHubMachines(url: string, token: string, fetchFn: MobileFetch = fetch): Promise<Machine[]> {
  const res = await fetchWithTimeout(
    fetchFn,
    `${url}/api/machines`,
    { headers: { Authorization: `Bearer ${token}` } },
    PAIR_TIMEOUT_MS,
  );
  if (res.status === 401 || res.status === 403) throw new HubRevokedError(res.status);
  if (!res.ok) throw new Error(`hub GET /api/machines returned ${res.status}`);
  const raw = (await res.json()) as unknown;
  if (!Array.isArray(raw)) throw new Error("hub GET /api/machines returned non-array");
  const seen = new Set<string>();
  const list: Machine[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<Machine>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
    if (!VALID_ID.test(id) || id === "local" || seen.has(id)) continue;
    seen.add(id);
    list.push({ id, name, online: Boolean(rec.online) });
  }
  return list;
}

function defaultDeviceName(): string {
  if (platform.os === "ios") return "iPhone";
  if (platform.os === "android") return "Android";
  return "Phone";
}

function defaultHubDial(url: string, token: string, machineId: string): Dial {
  const wsUrl = hubWsUrl(url, machineId);
  return () => connect(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
}

/** Direct remote machine directory & Core tunnel manager for phone clients (Cloudflare hub in T40; Tailscale plugs in at T41). */
export function connectMobileMachines(onDrop: (id: string) => void, deps: MobileDeps = {}) {
  const storage = deps.storage ?? Storage;
  const fetchFn = deps.fetch ?? fetch;
  const dialOf = deps.dial ?? defaultHubDial;
  const deviceName = deps.deviceName ?? defaultDeviceName();
  const pollMs = deps.pollMs ?? DIR_POLL_MS;

  const saved = signal<MobileSavedLink | null>(null);
  const restored = signal(false);
  const hubOnline = signal(false);
  const everConnected = signal(false);
  const revoked = signal(false);
  const directory = signal<Machine[]>([]);
  const peersVersion = signal(0);

  const peers = new Map<string, Core>();
  const peerWasOpen = new Map<string, boolean>();
  let credGen = 0;
  let dirSeq = 0;
  let setting = false;
  let disposed = false;
  let lastDropRefresh = 0;
  let inFlightGen = -1;
  let inFlightAt = 0;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let dropTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPoll = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const clearDropTimer = () => {
    if (dropTimer !== null) {
      clearTimeout(dropTimer);
      dropTimer = null;
    }
  };

  const dropAllPeers = () => {
    if (peers.size === 0) return;
    for (const [id, peer] of peers) {
      peer.close();
      onDrop(id);
    }
    peers.clear();
    peerWasOpen.clear();
    peersVersion.set(peersVersion() + 1);
  };

  const syncPeers = (creds: MobileSavedLink, list: readonly Machine[]) => {
    const keep = new Set(list.map((m) => m.id));
    let changed = false;
    for (const [id, peer] of peers) {
      if (!keep.has(id)) {
        peer.close();
        peers.delete(id);
        peerWasOpen.delete(id);
        onDrop(id);
        changed = true;
      }
    }
    for (const id of keep) {
      if (!peers.has(id)) {
        const peer = new Core(dialOf(creds.url, creds.token, id));
        peer.run();
        peers.set(id, peer);
        peerWasOpen.set(id, false);
        changed = true;
      }
    }
    if (changed) peersVersion.set(peersVersion() + 1);
  };

  const refresh = (force = false) => {
    const creds = saved();
    if (disposed || !creds || revoked()) return;
    const now = Date.now();
    if (!force && inFlightGen === credGen && now - inFlightAt < 400) return;
    const gen = credGen;
    const seq = ++dirSeq;
    inFlightGen = gen;
    inFlightAt = now;
    void fetchHubMachines(creds.url, creds.token, fetchFn).then(
      (list) => {
        if (inFlightGen === gen && seq === dirSeq) inFlightGen = -1;
        if (disposed || gen !== credGen || seq !== dirSeq || revoked()) return;
        hubOnline.set(true);
        everConnected.set(true);
        directory.set(list);
        syncPeers(creds, list);
      },
      (e) => {
        if (inFlightGen === gen && seq === dirSeq) inFlightGen = -1;
        if (disposed || gen !== credGen || revoked()) return;
        if (e instanceof HubRevokedError) {
          console.warn(`mobile: hub revoked device token (${e.message}); closing tunnels`);
          revoked.set(true);
          hubOnline.set(false);
          directory.set([]);
          clearPoll();
          clearDropTimer();
          dropAllPeers();
          return;
        }
        if (seq !== dirSeq) return;
        console.warn(`mobile: GET /api/machines failed: ${e}`);
        hubOnline.set(false);
      },
    );
  };

  // Restore saved mobile Cloudflare credentials on startup.
  const restoreReady = storage
    .getItem(MOBILE_LINK_KEY)
    .then(
      (raw) => {
        if (disposed) return;
        if (credGen === 0) {
          const parsed = parseMobileLink(raw);
          if (parsed) saved.set(parsed);
        }
        restored.set(true);
      },
      (e) => {
        console.error(`mobile: failed to restore saved link: ${e}`);
        if (!disposed) restored.set(true);
      },
    );

  // Poll the machine directory while paired and not revoked.
  effect(() => {
    clearPoll();
    const creds = saved();
    const isRevoked = revoked();
    if (disposed || !creds || isRevoked) return;
    refresh(true);
    pollTimer = setInterval(() => refresh(false), pollMs);
  });

  // Trigger a throttled directory check whenever a peer drops so hub revocation disconnects within 5s.
  effect(() => {
    peersVersion();
    let dropped = false;
    for (const [id, peer] of peers) {
      const open = peer.state() === "open";
      const prev = peerWasOpen.get(id) ?? false;
      peerWasOpen.set(id, open);
      if (prev && !open) dropped = true;
    }
    if (dropped && untracked(() => Boolean(saved()) && !revoked())) {
      const now = Date.now();
      const elapsed = now - lastDropRefresh;
      if (elapsed >= REVOKE_CHECK_THROTTLE_MS) {
        clearDropTimer();
        lastDropRefresh = now;
        refresh(true);
      } else if (dropTimer === null) {
        dropTimer = setTimeout(() => {
          dropTimer = null;
          lastDropRefresh = Date.now();
          refresh(true);
        }, REVOKE_CHECK_THROTTLE_MS - elapsed);
      }
    }
  });

  // Refresh machine directory when returning to foreground on phone.
  if (deps.watchLifecycle !== false) {
    let prevLife = lifecycle();
    effect(() => {
      const next = lifecycle();
      const resumed = prevLife !== "active" && next === "active";
      prevLife = next;
      if (resumed && untracked(() => Boolean(saved()) && !revoked())) refresh(true);
    });
  }

  const dispose = () => {
    disposed = true;
    clearPoll();
    clearDropTimer();
    dropAllPeers();
  };
  cleanup(dispose);

  const coreFor = (machineId: string | null | undefined): Core | null => {
    peersVersion();
    if (!machineId) return null;
    return peers.get(machineId) ?? null;
  };

  const machines = (): MachineSessions[] => {
    peersVersion();
    if (!saved() || revoked()) return [];
    const up = hubOnline();
    return directory().map((m) => {
      const peer = peers.get(m.id);
      const online = up && m.online && peer?.state() === "open" && peer.listed();
      return { machine: { ...m, online }, sessions: peer?.sessions() ?? [] };
    });
  };

  const getLink = async (): Promise<Link> => {
    await restoreReady;
    const cur = saved();
    return {
      via: cur ? { via: "cloudflare", url: cur.url } : null,
      online: Boolean(cur && !revoked() && hubOnline()),
      revoked: revoked(),
      expired: false,
    };
  };

  const setLink = async (choice: LinkChoice): Promise<{ login: string | null; id?: string | null }> => {
    if (setting) {
      throw new Failed({ kind: "unavailable", message: "Another link setup is already in progress; wait for it to finish" });
    }
    if (choice.via === "tailscale") {
      throw new Failed({ kind: "unavailable", message: "Cannot find the ely-tailnet helper binary" });
    }
    setting = true;
    try {
      const next = await pairDeviceCloudflare(choice.url, choice.code, deviceName, fetchFn);
      try {
        await storage.setItem(MOBILE_LINK_KEY, JSON.stringify(next));
      } catch (e) {
        throw new Failed({ kind: "io", message: `save mobile link failed: ${e}` });
      }
      if (disposed) return { login: null, id: next.id };
      credGen += 1;
      dirSeq += 1;
      inFlightGen = -1;
      clearPoll();
      clearDropTimer();
      dropAllPeers();
      directory.set([]);
      hubOnline.set(false);
      everConnected.set(false);
      revoked.set(false);
      saved.set(next);
      return { login: null, id: next.id };
    } finally {
      setting = false;
    }
  };

  const connState = (): MobileConnState => {
    if (!restored()) return "connecting";
    if (!saved()) return "unlinked";
    if (revoked()) return "revoked";
    if (hubOnline()) return "open";
    return everConnected() ? "reconnecting" : "connecting";
  };

  return { coreFor, machines, refresh, getLink, setLink, connState, saved, revoked, dispose };
}
