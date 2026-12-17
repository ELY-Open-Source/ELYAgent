import { effect, signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Frame } from "../protocol/Frame";
import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import { Failed, type Link } from "./core";
import {
  connectMobileMachines,
  fetchHubMachines,
  HubRevokedError,
  hubWsUrl,
  MOBILE_LINK_KEY,
  pairDeviceCloudflare,
  parseMobileLink,
  type MobileFetch,
  type MobileStorage,
} from "./mobile";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

class MemoryStorage implements MobileStorage {
  readonly data = new Map<string, string>();
  failSet: Error | null = null;
  async getItem(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async setItem(key: string, value: string): Promise<void> {
    if (this.failSet) throw this.failSet;
    this.data.set(key, value);
  }
}

class FakeLink implements Link {
  private readonly incoming: (string | null)[] = [];
  private waiter: ((v: string | null) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  constructor(private readonly sessions: Session[] = []) {}

  push(frame: Frame) {
    this.deliver(JSON.stringify(frame));
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    this.deliver(null);
  }

  private deliver(item: string | null) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(item);
    } else {
      this.incoming.push(item);
    }
  }

  async write(data: string): Promise<void> {
    if (this.closed) throw new Error("closed");
    this.sent.push(data);
    const req = JSON.parse(data) as { id: number; method: string };
    if (req.method === "sessions.list") {
      this.push({ type: "reply", id: req.id, reply: { method: "sessions.list", result: { sessions: this.sessions, more: false } } });
    }
  }

  async read(): Promise<string | null> {
    if (this.incoming.length) return this.incoming.shift()!;
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  close() {
    this.end();
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("parseMobileLink validates stored Cloudflare credentials and Tailscale mode while rejecting malformed or local entries", () => {
  expect(parseMobileLink(null)).toBeNull();
  expect(parseMobileLink("{bad json")).toBeNull();
  expect(parseMobileLink(JSON.stringify({ via: "tailscale" }))).toEqual({ via: "tailscale" });
  expect(parseMobileLink(JSON.stringify({ via: "other" }))).toBeNull();
  expect(parseMobileLink(JSON.stringify({ via: "cloudflare", url: "https://hub.example", id: "local", token: "tok" }))).toBeNull();
  expect(parseMobileLink(JSON.stringify({ via: "cloudflare", url: "ftp://hub.example", id: "dev-1", token: "tok" }))).toBeNull();
  expect(parseMobileLink(JSON.stringify({ via: "cloudflare", url: "https://hub.example/", id: "dev-1", token: "secret-tok" }))).toEqual({
    via: "cloudflare",
    url: "https://hub.example",
    id: "dev-1",
    token: "secret-tok",
  });
});

test("hubWsUrl converts HTTP and HTTPS hub URLs to encoded WebSocket tunnel paths", () => {
  expect(hubWsUrl("https://hub.example/", "mac-01")).toBe("wss://hub.example/api/m/mac-01");
  expect(hubWsUrl("http://127.0.0.1:8787", "dev.a")).toBe("ws://127.0.0.1:8787/api/m/dev.a");
});

test("pairDeviceCloudflare pairs as kind=device and maps 401, 429, 400, and network errors to typed Failed kinds", async () => {
  const calls: { url: string; body: unknown }[] = [];
  const okFetch: MobileFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    return jsonResponse(200, { id: "dev-9", kind: "device", token: "tok-999" });
  };
  const creds = await pairDeviceCloudflare("https://hub.example/", "ab23-cd45", "iPhone", okFetch);
  expect(creds).toEqual({ via: "cloudflare", url: "https://hub.example", id: "dev-9", token: "tok-999" });
  expect(calls).toEqual([{ url: "https://hub.example/api/pair", body: { code: "AB23CD45", kind: "device", name: "iPhone" } }]);

  const expectKind = async (fn: MobileFetch, kind: string) => {
    let err: unknown = null;
    try {
      await pairDeviceCloudflare("https://hub.example", "AB23CD45", "iPhone", fn);
    } catch (e) {
      err = e;
    }
    expect(err instanceof Failed).toBe(true);
    expect((err as Failed).failure.kind).toBe(kind);
  };
  await expectKind(async () => jsonResponse(401, { error: "invalid_code" }), "invalid_code");
  await expectKind(async () => jsonResponse(429, { error: "rate_limited" }), "rate_limited");
  await expectKind(async () => jsonResponse(400, { error: "bad_request" }), "bad_request");
  await expectKind(async () => jsonResponse(200, { id: "m-1", kind: "machine", token: "t" }), "upstream");
  await expectKind(async () => {
    throw new Error("network down");
  }, "upstream");
});

test("fetchHubMachines throws HubRevokedError on 401/403 and filters local, invalid, and duplicate ids", async () => {
  const list = await fetchHubMachines("https://hub.example", "tok-1", async (_url, init) => {
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok-1");
    return jsonResponse(200, [
      { id: "local", name: "Local", online: true },
      { id: "mac-1", name: "MacBook", online: true },
      { id: "mac-1", name: "Dup", online: false },
      { id: "bad/id", name: "Bad", online: true },
      { id: "win-2", name: "", online: false },
    ]);
  });
  expect(list).toEqual([
    { id: "mac-1", name: "MacBook", online: true },
    { id: "win-2", name: "win-2", online: false },
  ]);

  let revokedErr: unknown = null;
  try {
    await fetchHubMachines("https://hub.example", "tok-1", async () => jsonResponse(401, { error: "unauthorized" }));
  } catch (e) {
    revokedErr = e;
  }
  expect(revokedErr instanceof HubRevokedError).toBe(true);
});

test("connectMobileMachines pairs atomically, syncs peer tunnels, rejects concurrent setup, and tears down all tunnels within 5s on revocation", async () => {
  const storage = new MemoryStorage();
  const dropped: string[] = [];
  const links = new Map<string, FakeLink>();
  let hubRevoked = false;
  const machineList: Machine[] = [
    { id: "mac-1", name: "Mac", online: true },
    { id: "win-2", name: "Win", online: true },
  ];
  const sampleSession: Session = {
    id: "s-1",
    title: "Build mobile",
    dir: "/repo/ely",
    agent: "claude",
    model: null,
    workflow: null,
    goal: false,
    progress: null,
    status: "waiting",
    created: 1000,
    active: 2000,
    rev: 1,
    workers: [],
  };

  let pairDelay: (() => void) | null = null;
  const fetchFn: MobileFetch = async (url, init) => {
    if (url.endsWith("/api/pair")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { code: string };
      if (body.code === "WK234567") {
        await new Promise<void>((r) => (pairDelay = r));
      }
      if (body.code === "BD222222") return jsonResponse(401, { error: "invalid_code" });
      return jsonResponse(200, { id: "dev-1", kind: "device", token: "tok-live" });
    }
    if (url.endsWith("/api/machines")) {
      if (hubRevoked) return jsonResponse(401, { error: "unauthorized" });
      return jsonResponse(200, machineList);
    }
    return jsonResponse(404, {});
  };

  const dial = (_url: string, _token: string, id: string) => async () => {
    const link = new FakeLink(id === "mac-1" ? [sampleSession] : []);
    links.set(id, link);
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines((id) => dropped.push(id), {
    storage,
    fetch: fetchFn,
    dial,
    deviceName: "TestPhone",
    pollMs: 60_000,
    watchLifecycle: false,
  });

  try {
    await waitFor(() => mgr.connState() === "unlinked");
    expect(await mgr.getLink()).toEqual({ via: null, online: false, revoked: false, expired: false });

    // Concurrent setLink is rejected while one setup is in progress.
    const first = mgr.setLink({ via: "cloudflare", url: "https://hub.example", code: "WK234567" });
    await waitFor(() => pairDelay !== null);
    let busyErr: unknown = null;
    try {
      await mgr.setLink({ via: "cloudflare", url: "https://hub.example", code: "AA222222" });
    } catch (e) {
      busyErr = e;
    }
    expect(busyErr instanceof Failed && busyErr.failure.kind === "unavailable").toBe(true);
    pairDelay!();
    await first;

    // Saved credentials persisted and machine directory + peer tunnels synced.
    const savedCreds = parseMobileLink(storage.data.get(MOBILE_LINK_KEY) ?? null);
    expect(savedCreds?.via === "cloudflare" ? savedCreds.id : null).toBe("dev-1");
    await waitFor(() => mgr.machines().length === 2 && mgr.machines().every((m) => m.machine.online));
    expect(mgr.machines()[0].sessions[0].title).toBe("Build mobile");
    expect(mgr.connState()).toBe("open");

    // Failed re-pair (invalid code OR storage write failure) preserves existing working credentials and active peers.
    let badErr: unknown = null;
    try {
      await mgr.setLink({ via: "cloudflare", url: "https://hub.example", code: "BD222222" });
    } catch (e) {
      badErr = e;
    }
    expect(badErr instanceof Failed && badErr.failure.kind === "invalid_code").toBe(true);
    storage.failSet = new Error("disk full");
    let ioErr: unknown = null;
    try {
      await mgr.setLink({ via: "cloudflare", url: "https://hub.example", code: "GD333333" });
    } catch (e) {
      ioErr = e;
    }
    storage.failSet = null;
    expect(ioErr instanceof Failed && ioErr.failure.kind === "io").toBe(true);
    expect(mgr.connState()).toBe("open");
    expect(mgr.machines().every((m) => m.machine.online)).toBe(true);

    // A transient disconnect on peer 1 followed immediately by revocation on peer 2 still detects revocation within 5s via trailing timer.
    links.get("win-2")!.end();
    await new Promise((r) => setTimeout(r, 80));
    hubRevoked = true;
    links.get("mac-1")!.end();
    await waitFor(() => mgr.connState() === "revoked", 3500);
    expect(mgr.machines()).toEqual([]);
    expect(mgr.coreFor("mac-1")).toBeNull();
    expect(mgr.coreFor("win-2")).toBeNull();
    expect(dropped).toContain("mac-1");
    expect(dropped).toContain("win-2");
    expect((await mgr.getLink()).revoked).toBe(true);
  } finally {
    mgr.dispose();
  }
});

test("connectMobileMachines restores persisted credentials from Storage before getLink resolves", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "cloudflare", url: "https://saved.hub", id: "dev-7", token: "tok-7" }));

  const fetchFn: MobileFetch = async (url) => {
    if (url.endsWith("/api/machines")) return jsonResponse(200, []);
    return jsonResponse(404, {});
  };

  const mgr = connectMobileMachines(() => {}, { storage, fetch: fetchFn, pollMs: 60_000, watchLifecycle: false });
  try {
    const initial = await mgr.getLink();
    expect(initial.via).toEqual({ via: "cloudflare", url: "https://saved.hub" });
    await waitFor(() => mgr.connState() === "open");
    expect((await mgr.getLink()).online).toBe(true);
  } finally {
    mgr.dispose();
  }
});

test("coreFor reactively notifies selection cleanup when revocation drops peers after tunnel already turned listed=false", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "cloudflare", url: "https://saved.hub", id: "dev-8", token: "tok-8" }));

  let revoked = false;
  let link: FakeLink | null = null;
  let redials = 0;
  const fetchFn: MobileFetch = async (url) => {
    if (url.endsWith("/api/machines")) {
      if (revoked) return jsonResponse(401, { error: "unauthorized" });
      return jsonResponse(200, [{ id: "mac-1", name: "Mac", online: true }]);
    }
    return jsonResponse(404, {});
  };
  const dial = () => async () => {
    redials += 1;
    if (redials > 1) throw new Error("tunnel offline");
    link = new FakeLink();
    queueMicrotask(() => link!.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines(() => {}, { storage, fetch: fetchFn, dial, pollMs: 60_000, watchLifecycle: false });
  const selected = signal<string | null>(null);
  let leftCount = 0;
  effect(() => {
    const id = selected();
    if (!id) return;
    const target = mgr.coreFor(id);
    if (!target) {
      leftCount += 1;
      selected.set(null);
      return;
    }
    if (target.listed() && mgr.machines().length === 0) {
      leftCount += 1;
      selected.set(null);
    }
  });

  try {
    await waitFor(() => Boolean(mgr.coreFor("mac-1")?.listed()));
    selected.set("mac-1");
    expect(leftCount).toBe(0);
    // Drop tunnel first so target.listed() becomes false and short-circuits machines().
    link!.end();
    await waitFor(() => mgr.coreFor("mac-1") !== null && !mgr.coreFor("mac-1")!.listed());
    expect(leftCount).toBe(0);

    // Hub now returns 401; dropAllPeers bumps peersVersion, waking the effect through coreFor().
    revoked = true;
    mgr.refresh(true);
    await waitFor(() => mgr.connState() === "revoked");
    await waitFor(() => leftCount === 1);
    expect(selected()).toBeNull();
  } finally {
    mgr.dispose();
  }
});

test("in-flight 200 directory reply resolving after a 401 revocation never restarts peer tunnels", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "cloudflare", url: "https://race.hub", id: "dev-9", token: "tok-9" }));

  let reqNo = 0;
  let releaseStale200: ((r: Response) => void) | null = null;
  let dialCount = 0;

  const fetchFn: MobileFetch = async (url) => {
    if (!url.endsWith("/api/machines")) return jsonResponse(404, {});
    reqNo += 1;
    if (reqNo === 1) return jsonResponse(200, [{ id: "mac-1", name: "Mac", online: true }]);
    if (reqNo === 2) {
      // Request A (seq 2): returns 401 first.
      return jsonResponse(401, { error: "unauthorized" });
    }
    // Request B (seq 3, higher dirSeq): captured 200 before revocation, resolves AFTER A's 401.
    return new Promise<Response>((resolve) => {
      releaseStale200 = resolve;
    });
  };

  const dial = () => async () => {
    dialCount += 1;
    const link = new FakeLink();
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines(() => {}, { storage, fetch: fetchFn, dial, pollMs: 60_000, watchLifecycle: false });
  try {
    await waitFor(() => mgr.connState() === "open" && Boolean(mgr.coreFor("mac-1")?.listed()));
    const dialsBefore = dialCount;

    // Launch concurrent refreshes A (401) and B (held 200 with newer dirSeq).
    mgr.refresh(true);
    mgr.refresh(true);
    await waitFor(() => mgr.connState() === "revoked" && releaseStale200 !== null);
    expect(mgr.coreFor("mac-1")).toBeNull();

    // Release newer-seq 200 after revocation; must be ignored completely.
    releaseStale200!(jsonResponse(200, [{ id: "mac-1", name: "Mac", online: true }]));
    await new Promise((r) => setTimeout(r, 80));
    expect(mgr.connState()).toBe("revoked");
    expect(mgr.revoked()).toBe(true);
    expect(mgr.coreFor("mac-1")).toBeNull();
    expect(mgr.machines()).toEqual([]);
    expect(dialCount).toBe(dialsBefore);
  } finally {
    mgr.dispose();
  }
});
