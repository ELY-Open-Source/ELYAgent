import { batch, cleanup, effect, lifecycle, platform, signal, Storage, untracked } from "nsh";
import { connect } from "websocket";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import type { Machine } from "../protocol/Machine";
import { normalizeHubUrl, normalizePairingCode } from "../settings/connection";
import type { MachineSessions } from "../tree/model";
import { Core, Failed, type Dial } from "./core";
import { nativeTailnet, type MobileTailnet, type TailnetSnapshot } from "./tailscale";

export const MOBILE_LINK_KEY = "mobile.link";
const PAIR_TIMEOUT_MS = 10_000;
const DIR_POLL_MS = 15_000;
const TAILSCALE_POLL_MS = 5_000;
const REVOKE_CHECK_THROTTLE_MS = 2_000;
const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/;

export type MobileSavedLink =
  | {
      via: "cloudflare";
      url: string;
      id: string;
      token: string;
    }
  | {
      via: "tailscale";
    };

export type MobileConnState = "unlinked" | "revoked" | "expired" | "connecting" | "open" | "reconnecting";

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
  tailnet?: MobileTailnet;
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

/** Validates persisted mobile connection settings from Storage (Cloudflare credentials or Tailscale mode). */
export function parseMobileLink(raw: string | null): MobileSavedLink | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.via === "tailscale") {
      return { via: "tailscale" };
    }
    if (parsed.via !== "cloudflare") return null;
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
): Promise<Extract<MobileSavedLink, { via: "cloudflare" }>> {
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

/** Direct remote machine directory & Core tunnel manager for phone clients (Cloudflare hub and embedded Tailscale). */
export function connectMobileMachines(onDrop: (id: string) => void, deps: MobileDeps = {}) {
  const storage = deps.storage ?? Storage;
  const fetchFn = deps.fetch ?? fetch;
  const dialOf = deps.dial ?? defaultHubDial;
  const tailnet = deps.tailnet ?? nativeTailnet();
  const deviceName = deps.deviceName ?? defaultDeviceName();

  const saved = signal<MobileSavedLink | null>(null);
  const restored = signal(false);
  const hubOnline = signal(false);
  const everConnected = signal(false);
  const revoked = signal(false);
  const expired = signal(false);
  const tailscaleLogin = signal("");
  const directory = signal<Machine[]>([]);
  const peersVersion = signal(0);

  const peers = new Map<string, Core>();
  const peerWasOpen = new Map<string, boolean>();
  let credGen = 0;
  let dirSeq = 0;
  let dirLanded = 0;
  const helpers = new Set<string>();
  let newestHelper = "";
  let setting = false;
  let disposed = false;
  let tailnetStarted = false;
  let tailscalePersisted = false;
  let tailnetChain: Promise<void> = Promise.resolve();
  let storageChain: Promise<void> = Promise.resolve();
  let activeTransport: { baseUrl: string; token: string } | null = null;
  let activeTailscaleLogin = "";
  let lastDropRefresh = 0;
  let inFlightGen = -1;
  let inFlightAt = 0;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let dropTimer: ReturnType<typeof setTimeout> | null = null;

  const enqueueTailnet = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tailnetChain.then(fn, fn);
    tailnetChain = run.then(
      () => {},
      () => {},
    );
    return run;
  };

  const enqueueStorage = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = storageChain.then(fn, fn);
    storageChain = run.then(
      () => {},
      () => {},
    );
    return run;
  };

  const persistTailscaleOnline = (gen: number): Promise<void> => {
    if (tailscalePersisted || disposed || gen !== credGen || saved()?.via !== "tailscale") return Promise.resolve();
    return enqueueStorage(async () => {
      if (tailscalePersisted || disposed || gen !== credGen || saved()?.via !== "tailscale") return;
      try {
        await storage.setItem(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
        if (gen === credGen && saved()?.via === "tailscale") tailscalePersisted = true;
      } catch (e) {
        throw new Failed({ kind: "io", message: `save mobile link failed: ${e}` });
      }
    });
  };

  const stopTailnet = (reason: string): Promise<void> =>
    enqueueTailnet(async () => {
      if (!tailnetStarted) return;
      tailnetStarted = false;
      try {
        await tailnet.stop();
      } catch (e) {
        console.warn(`mobile: tailscale stop (${reason}) failed: ${e}`);
      }
    });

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
    activeTransport = null;
    if (peers.size === 0) return;
    for (const [id, peer] of peers) {
      peer.close();
      onDrop(id);
    }
    peers.clear();
    peerWasOpen.clear();
    peersVersion.set(peersVersion() + 1);
  };

  const dialPeer = (id: string): Dial => () => {
    const ep = activeTransport;
    if (!ep) return Promise.reject(new Error("mobile: no active transport"));
    return dialOf(ep.baseUrl, ep.token, id)();
  };

  const syncPeers = (baseUrl: string, token: string, list: readonly Machine[], forceReconnect = false, wakeIds?: Set<string>) => {
    const transportChanged =
      activeTransport !== null && (activeTransport.baseUrl !== baseUrl || activeTransport.token !== token);
    activeTransport = { baseUrl, token };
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
    if (transportChanged || forceReconnect) {
      for (const peer of peers.values()) {
        peer.reconnect();
      }
    } else if (wakeIds && wakeIds.size > 0) {
      for (const id of wakeIds) {
        peers.get(id)?.reconnect();
      }
    }
    for (const id of keep) {
      if (!peers.has(id)) {
        const peer = new Core(dialPeer(id));
        peer.run();
        peers.set(id, peer);
        peerWasOpen.set(id, false);
        changed = true;
      }
    }
    if (changed) peersVersion.set(peersVersion() + 1);
  };

  const applyTailscaleSnapshot = (snap: TailnetSnapshot, forceReconnect = false): Promise<void> => {
    if (snap.login) tailscaleLogin.set(snap.login);
    if (snap.expired) {
      expired.set(true);
      hubOnline.set(false);
      directory.set([]);
      activeTailscaleLogin = "";
      dropAllPeers();
      return Promise.resolve();
    }
    expired.set(false);
    if (activeTailscaleLogin && snap.login && snap.login !== activeTailscaleLogin) {
      directory.set([]);
      dropAllPeers();
      activeTailscaleLogin = snap.login;
    }
    const baseUrl = snap.port > 0 && snap.token ? `http://127.0.0.1:${snap.port}` : null;
    if (snap.online) {
      const persisted = persistTailscaleOnline(credGen);
      if (baseUrl) {
        if (snap.login) activeTailscaleLogin = snap.login;
        const wasOffline = new Set(directory().filter((m) => !m.online).map((m) => m.id));
        const visible = snap.machines.filter((m) => m.online || peers.has(m.id));
        const woke = new Set(visible.filter((m) => m.online && wasOffline.has(m.id)).map((m) => m.id));
        hubOnline.set(true);
        everConnected.set(true);
        directory.set(visible);
        syncPeers(baseUrl, snap.token, visible, forceReconnect, woke);
      }
      return persisted;
    }
    hubOnline.set(false);
    if (baseUrl) {
      const changed = !activeTransport || activeTransport.baseUrl !== baseUrl || activeTransport.token !== snap.token;
      activeTransport = { baseUrl, token: snap.token };
      if ((forceReconnect || changed) && peers.size > 0) {
        for (const peer of peers.values()) peer.reconnect();
      }
    }
    return Promise.resolve();
  };

  const ensureTailnetSnapshot = async (): Promise<TailnetSnapshot> => {
    if (!tailnet.available()) {
      throw new Failed({ kind: "unavailable", message: "Cannot find the ely-tailnet helper binary" });
    }
    if (tailnetStarted) {
      return tailnet.status();
    }
    return enqueueTailnet(async () => {
      if (disposed || saved()?.via !== "tailscale") {
        if (tailnetStarted) {
          tailnetStarted = false;
          await tailnet.stop();
        }
        throw new Error("tailscale no longer active");
      }
      if (tailnetStarted) return tailnet.status();
      const snap = await tailnet.start(deviceName);
      tailnetStarted = true;
      return snap;
    });
  };

  /** A directory or status answer lands only if no answer to a later request landed first, so newer triggers never starve a slow one. */
  const lands = (seq: number) => {
    if (seq <= dirLanded) return false;
    dirLanded = seq;
    return true;
  };

  /** Helper instances (port and token) appear in request order, so a snapshot from one never seen lands, one from a replaced instance never does, and the newest one's go by start number. */
  const snapLands = (seq: number, snap: TailnetSnapshot) => {
    if (!(snap.port > 0 && snap.token)) return lands(seq);
    const helper = `${snap.port} ${snap.token}`;
    if (helpers.has(helper)) return helper === newestHelper && lands(seq);
    helpers.add(helper);
    newestHelper = helper;
    dirLanded = Math.max(dirLanded, seq);
    return true;
  };

  const refreshCloudflare = (creds: Extract<MobileSavedLink, { via: "cloudflare" }>, force: boolean) => {
    if (revoked()) return;
    const now = Date.now();
    if (!force && inFlightGen === credGen && now - inFlightAt < 400) return;
    const gen = credGen;
    const seq = ++dirSeq;
    inFlightGen = gen;
    inFlightAt = now;
    void fetchHubMachines(creds.url, creds.token, fetchFn).then(
      (list) => {
        if (inFlightGen === gen && seq === dirSeq) inFlightGen = -1;
        if (disposed || gen !== credGen || revoked() || !lands(seq)) return;
        hubOnline.set(true);
        everConnected.set(true);
        directory.set(list);
        syncPeers(creds.url, creds.token, list);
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
        if (!lands(seq)) return;
        console.warn(`mobile: GET /api/machines failed: ${e}`);
        hubOnline.set(false);
      },
    );
  };

  const refreshTailscale = (force: boolean) => {
    const now = Date.now();
    if (!force && inFlightGen === credGen && now - inFlightAt < 400) return;
    const gen = credGen;
    const seq = ++dirSeq;
    inFlightGen = gen;
    inFlightAt = now;
    void ensureTailnetSnapshot().then(
      (snap) => {
        if (inFlightGen === gen && seq === dirSeq) inFlightGen = -1;
        if (disposed || gen !== credGen || saved()?.via !== "tailscale" || !snapLands(seq, snap)) return;
        void applyTailscaleSnapshot(snap).catch((e) => console.error(`mobile: persist tailscale link failed: ${e}`));
      },
      (e) => {
        if (inFlightGen === gen && seq === dirSeq) inFlightGen = -1;
        if (disposed || gen !== credGen || saved()?.via !== "tailscale" || !lands(seq)) return;
        console.warn(`mobile: tailscale status failed: ${e}`);
        hubOnline.set(false);
      },
    );
  };

  const refresh = (force = false) => {
    const creds = saved();
    if (disposed || !creds) return;
    if (creds.via === "cloudflare") {
      refreshCloudflare(creds, force);
    } else {
      refreshTailscale(force);
    }
  };

  const resume = async (): Promise<void> => {
    const creds = saved();
    if (disposed || !creds) return;
    if (creds.via === "cloudflare") {
      if (!revoked()) refresh(true);
      return;
    }
    if (!tailnet.available()) return;
    const gen = credGen;
    const started = ++dirSeq;
    inFlightGen = gen;
    inFlightAt = Date.now();
    try {
      const snap = await enqueueTailnet(async () => {
        if (disposed || saved()?.via !== "tailscale") {
          if (tailnetStarted) {
            tailnetStarted = false;
            await tailnet.stop();
          }
          throw new Error("tailscale no longer active");
        }
        if (!tailnetStarted) {
          const started = await tailnet.start(deviceName);
          tailnetStarted = true;
          return started;
        }
        return tailnet.resume();
      });
      if (inFlightGen === gen && started === dirSeq) inFlightGen = -1;
      if (disposed || gen !== credGen || saved()?.via !== "tailscale" || !snapLands(started, snap)) return;
      void applyTailscaleSnapshot(snap, true).catch((e) => console.error(`mobile: persist tailscale link failed: ${e}`));
    } catch (e) {
      if (inFlightGen === gen && started === dirSeq) inFlightGen = -1;
      if (disposed || gen !== credGen || saved()?.via !== "tailscale" || !lands(started)) return;
      console.warn(`mobile: tailscale resume failed: ${e}`);
      hubOnline.set(false);
    }
  };

  // Restore saved mobile connection settings on startup.
  const restoreReady = storage
    .getItem(MOBILE_LINK_KEY)
    .then(
      (raw) => {
        if (disposed) return;
        if (credGen === 0) {
          const parsed = parseMobileLink(raw);
          if (parsed) {
            if (parsed.via === "tailscale") tailscalePersisted = true;
            saved.set(parsed);
          }
        }
        restored.set(true);
      },
      (e) => {
        console.error(`mobile: failed to restore saved link: ${e}`);
        if (!disposed) restored.set(true);
      },
    );

  // Poll the machine directory while linked and not revoked.
  effect(() => {
    clearPoll();
    const creds = saved();
    const isRevoked = revoked();
    if (disposed || !creds || (creds.via === "cloudflare" && isRevoked)) return;
    refresh(true);
    const interval = deps.pollMs ?? (creds.via === "tailscale" ? TAILSCALE_POLL_MS : DIR_POLL_MS);
    pollTimer = setInterval(() => refresh(false), interval);
  });

  // Trigger a throttled directory check whenever a peer drops so hub revocation or tailscale expiry reacts quickly.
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

  // Rebuild Tailscale loopback forwarder or refresh Cloudflare directory when returning to foreground on phone.
  if (deps.watchLifecycle !== false) {
    let prevLife = lifecycle();
    effect(() => {
      const next = lifecycle();
      const resumed = prevLife !== "active" && next === "active";
      prevLife = next;
      if (resumed && untracked(() => Boolean(saved()))) {
        void resume();
      }
    });
  }

  const dispose = () => {
    disposed = true;
    clearPoll();
    clearDropTimer();
    dropAllPeers();
    void stopTailnet("dispose");
  };
  cleanup(dispose);

  const coreFor = (machineId: string | null | undefined): Core | null => {
    peersVersion();
    if (!machineId) return null;
    return peers.get(machineId) ?? null;
  };

  const machines = (): MachineSessions[] => {
    peersVersion();
    const creds = saved();
    if (!creds || revoked() || expired()) return [];
    const up = hubOnline();
    return directory().map((m) => {
      const peer = peers.get(m.id);
      const online = up && m.online && peer?.state() === "open" && peer.listed();
      return { machine: { ...m, online }, sessions: peer?.sessions() ?? [] };
    });
  };

  const readLinkState = (): Link => {
    const cur = saved();
    if (!cur) {
      return { via: null, online: false, revoked: false, expired: false };
    }
    if (cur.via === "cloudflare") {
      return {
        via: { via: "cloudflare", url: cur.url },
        online: Boolean(!revoked() && hubOnline()),
        revoked: revoked(),
        expired: false,
      };
    }
    return {
      via: { via: "tailscale", login: tailscaleLogin() },
      online: Boolean(hubOnline() && !expired() && tailscalePersisted),
      revoked: false,
      expired: expired(),
    };
  };

  const getLink = async (): Promise<Link> => {
    await restoreReady;
    const cur = saved();
    if (!cur || cur.via === "cloudflare" || !tailnet.available()) {
      return readLinkState();
    }
    const gen = credGen;
    const seq = ++dirSeq;
    let snap: TailnetSnapshot;
    try {
      snap = await ensureTailnetSnapshot();
    } catch (e) {
      console.warn(`mobile: getLink tailscale status failed: ${e}`);
      if (!disposed && gen === credGen && saved()?.via === "tailscale" && lands(seq)) {
        hubOnline.set(false);
      }
      return readLinkState();
    }
    if (!disposed && gen === credGen && saved()?.via === "tailscale" && snapLands(seq, snap)) {
      await applyTailscaleSnapshot(snap);
    }
    return readLinkState();
  };

  const setLink = async (choice: LinkChoice): Promise<{ login: string | null; id?: string | null }> => {
    if (setting) {
      throw new Failed({ kind: "unavailable", message: "Another link setup is already in progress; wait for it to finish" });
    }
    setting = true;
    try {
      if (choice.via === "tailscale") {
        if (!tailnet.available()) {
          throw new Failed({ kind: "unavailable", message: "Cannot find the ely-tailnet helper binary" });
        }
        let loginRes;
        let startedHere = false;
        try {
          const run = await enqueueTailnet(async () => {
            let startedNow = false;
            if (!tailnetStarted) {
              await tailnet.start(deviceName);
              tailnetStarted = true;
              startedNow = true;
            }
            if (disposed) {
              if (startedNow) {
                tailnetStarted = false;
                await tailnet.stop().catch((err) => console.warn(`mobile: tailscale stop (disposed) failed: ${err}`));
              }
              return { res: null, startedNow };
            }
            try {
              const res = await tailnet.login();
              return { res, startedNow };
            } catch (e) {
              if (startedNow && saved()?.via !== "tailscale") {
                tailnetStarted = false;
                await tailnet.stop().catch((err) => console.warn(`mobile: tailscale rollback stop failed: ${err}`));
              }
              throw e;
            }
          });
          loginRes = run.res;
          startedHere = run.startedNow;
        } catch (e) {
          throw new Failed({ kind: "upstream", message: String(e) });
        }
        if (disposed || !loginRes) {
          if (startedHere) void stopTailnet("disposed during login");
          return { login: null };
        }
        const next: MobileSavedLink = { via: "tailscale" };
        if (loginRes.online) {
          try {
            await enqueueStorage(() => storage.setItem(MOBILE_LINK_KEY, JSON.stringify(next)));
          } catch (e) {
            if (startedHere && saved()?.via !== "tailscale") {
              void stopTailnet("rollback storage");
            }
            throw new Failed({ kind: "io", message: `save mobile link failed: ${e}` });
          }
          if (disposed) {
            if (startedHere) void stopTailnet("disposed after storage");
            return { login: null };
          }
          tailscalePersisted = true;
        } else if (saved()?.via !== "tailscale") {
          tailscalePersisted = false;
        }
        const sameAccount =
          saved()?.via === "tailscale" &&
          loginRes.online &&
          Boolean(activeTailscaleLogin) &&
          loginRes.login === activeTailscaleLogin;
        // One batch: the poll effect must not see the cleared revoked flag with the old link.
        batch(() => {
          credGen += 1;
          dirSeq += 1;
          inFlightGen = -1;
          clearPoll();
          clearDropTimer();
          if (!sameAccount) {
            dropAllPeers();
            directory.set([]);
            hubOnline.set(false);
            everConnected.set(false);
            activeTailscaleLogin = "";
          }
          revoked.set(false);
          expired.set(false);
          if (loginRes.login) {
            tailscaleLogin.set(loginRes.login);
            if (loginRes.online) activeTailscaleLogin = loginRes.login;
          }
          if (loginRes.online && loginRes.port > 0 && loginRes.token) {
            const baseUrl = `http://127.0.0.1:${loginRes.port}`;
            const changed = !activeTransport || activeTransport.baseUrl !== baseUrl || activeTransport.token !== loginRes.token;
            activeTransport = { baseUrl, token: loginRes.token };
            if (changed && peers.size > 0) {
              for (const peer of peers.values()) peer.reconnect();
            }
          }
          saved.set(next);
        });
        return { login: loginRes.online ? null : loginRes.authUrl || null };
      }

      const next = await pairDeviceCloudflare(choice.url, choice.code, deviceName, fetchFn);
      try {
        await enqueueStorage(() => storage.setItem(MOBILE_LINK_KEY, JSON.stringify(next)));
      } catch (e) {
        throw new Failed({ kind: "io", message: `save mobile link failed: ${e}` });
      }
      if (disposed) return { login: null, id: next.id };
      // One batch: the poll effect must not see the cleared revoked flag with the old link.
      batch(() => {
        tailscalePersisted = false;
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
        expired.set(false);
        tailscaleLogin.set("");
        activeTailscaleLogin = "";
        saved.set(next);
      });
      void stopTailnet("cloudflare switch");
      return { login: null, id: next.id };
    } finally {
      setting = false;
    }
  };

  const connState = (): MobileConnState => {
    if (!restored()) return "connecting";
    const cur = saved();
    if (!cur) return "unlinked";
    if (cur.via === "cloudflare" && revoked()) return "revoked";
    if (cur.via === "tailscale" && expired()) return "expired";
    if (hubOnline()) return "open";
    return everConnected() ? "reconnecting" : "connecting";
  };

  return { coreFor, machines, refresh, resume, getLink, setLink, connState, restored, saved, revoked, expired, dispose };
}
