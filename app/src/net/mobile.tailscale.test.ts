import { expect, test } from "nsh/test";
import type { Frame } from "../protocol/Frame";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Failed, type Link } from "./core";
import { connectMobileMachines, MOBILE_LINK_KEY, parseMobileLink, type MobileFetch, type MobileStorage } from "./mobile";
import type { MobileTailnet, TailnetLoginResult, TailnetSnapshot } from "./tailscale";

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
  closed = false;

  constructor(
    private readonly sessions: Session[] = [],
    private readonly events: ThreadEvent[] = [],
  ) {}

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
    const req = JSON.parse(data) as {
      id: number;
      method: string;
      params?: { after?: number | null; unwatch?: boolean | null };
    };
    if (req.method === "sessions.list") {
      this.push({ type: "reply", id: req.id, reply: { method: "sessions.list", result: { sessions: this.sessions, more: false } } });
    } else if (req.method === "thread.read") {
      const after = req.params?.after ?? null;
      const result = req.params?.unwatch ? [] : after === null ? [...this.events] : this.events.filter((e) => e.seq > after);
      this.push({ type: "reply", id: req.id, reply: { method: "thread.read", result } });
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

test("connectMobileMachines supports Tailscale login, ely- discovery over loopback forwarder, background resume port rebuild, expiry, and Cloudflare switch", async () => {
  const storage = new MemoryStorage();
  const dropped: string[] = [];
  const dialed: { url: string; token: string; id: string }[] = [];
  const activeLinks: FakeLink[] = [];
  let stopCalls = 0;
  let resumeCalls = 0;
  let port = 41001;
  let token = "loop-tok-1";
  let snap: TailnetSnapshot = {
    state: "NeedsLogin",
    online: false,
    expired: false,
    login: "",
    authUrl: "https://login.tailscale.com/a/mob-1",
    machines: [],
    instance: port,
    port,
    token,
  };
  let loginRes: TailnetLoginResult = {
    online: false,
    authUrl: "https://login.tailscale.com/a/mob-1",
    login: "",
    instance: port,
    port,
    token,
  };

  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...snap }),
    login: async () => ({ ...loginRes }),
    status: async () => ({ ...snap }),
    resume: async () => {
      resumeCalls += 1;
      port += 1;
      token = `loop-tok-${resumeCalls + 1}`;
      snap = { ...snap, instance: port, port, token };
      return { ...snap };
    },
    stop: async () => {
      stopCalls += 1;
    },
  };

  const dial = (url: string, tok: string, id: string) => async () => {
    dialed.push({ url, token: tok, id });
    const link = new FakeLink();
    activeLinks.push(link);
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const fetchFn: MobileFetch = async (url) => {
    if (url.endsWith("/api/pair")) return jsonResponse(200, { id: "dev-cf", kind: "device", token: "cf-tok" });
    if (url.endsWith("/api/machines")) return jsonResponse(200, []);
    return jsonResponse(404, {});
  };

  const mgr = connectMobileMachines((id) => dropped.push(id), {
    storage,
    fetch: fetchFn,
    dial,
    tailnet: fakeTailnet,
    deviceName: "iPhone",
    pollMs: 60_000,
    watchLifecycle: false,
  });

  try {
    await waitFor(() => mgr.connState() === "unlinked");

    // Interactive sign-in returns auth URL without persisting Tailscale to Storage until auth finishes.
    const reply = await mgr.setLink({ via: "tailscale" });
    expect(reply).toEqual({ login: "https://login.tailscale.com/a/mob-1" });
    expect(storage.data.get(MOBILE_LINK_KEY)).toBeUndefined();

    // Completing auth persists Tailscale to Storage and exposes same-login ely- machines over authenticated loopback forwarder.
    snap = {
      state: "Running",
      online: true,
      expired: false,
      login: "alice@example.com",
      authUrl: "",
      machines: [
        { id: "ely-mac", name: "mac", online: true },
        { id: "ely-win", name: "win", online: true },
      ],
      instance: port,
      port,
      token,
    };
    const linkInfo = await mgr.getLink();
    expect(linkInfo).toEqual({ via: { via: "tailscale", login: "alice@example.com" }, online: true, revoked: false, expired: false });
    expect(parseMobileLink(storage.data.get(MOBILE_LINK_KEY) ?? null)).toEqual({ via: "tailscale" });
    await waitFor(() => mgr.machines().length === 2 && mgr.machines().every((m) => m.machine.online));
    expect(dialed.slice(0, 2)).toEqual([
      { url: "http://127.0.0.1:41001", token: "loop-tok-1", id: "ely-mac" },
      { url: "http://127.0.0.1:41001", token: "loop-tok-1", id: "ely-win" },
    ]);

    // Returning from background calls resume(), closes old-port tunnels, and redials on the rebuilt port & token.
    const oldLinks = [...activeLinks];
    await mgr.resume();
    expect(resumeCalls).toBe(1);
    expect(oldLinks.every((l) => l.closed)).toBe(true);
    await waitFor(() => dialed.length >= 4 && mgr.machines().every((m) => m.machine.online));
    expect(dialed.slice(2, 4)).toEqual([
      { url: "http://127.0.0.1:41002", token: "loop-tok-2", id: "ely-mac" },
      { url: "http://127.0.0.1:41002", token: "loop-tok-2", id: "ely-win" },
    ]);

    // Tailscale expiry closes active tunnels and surfaces expired state.
    snap = { ...snap, state: "NeedsLogin", online: false, expired: true, machines: [] };
    mgr.refresh(true);
    await waitFor(() => mgr.connState() === "expired");
    expect(mgr.machines()).toEqual([]);
    expect(mgr.coreFor("ely-mac")).toBeNull();
    expect((await mgr.getLink()).expired).toBe(true);

    // Switching to Cloudflare cleanly stops the embedded Tailscale node.
    await mgr.setLink({ via: "cloudflare", url: "https://hub.example", code: "AB23-CD45" });
    await waitFor(() => stopCalls === 1);
    await waitFor(() => mgr.connState() === "open");
  } finally {
    mgr.dispose();
  }
});

test("failing Tailscale setLink rolls back a newly started node without disrupting an active Cloudflare link", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "cloudflare", url: "https://hub.example", id: "dev-1", token: "tok-1" }));
  let started = 0;
  let stopped = 0;

  const failingTailnet: MobileTailnet = {
    available: () => true,
    start: async () => {
      started += 1;
      return { state: "NeedsLogin", online: false, expired: false, login: "", authUrl: "", machines: [], instance: 41000, port: 41000, token: "t" };
    },
    login: async () => {
      throw new Error("timed out waiting for Tailscale login URL");
    },
    status: async () => ({ state: "NeedsLogin", online: false, expired: false, login: "", authUrl: "", machines: [], instance: 41000, port: 41000, token: "t" }),
    resume: async () => ({ state: "NeedsLogin", online: false, expired: false, login: "", authUrl: "", machines: [], instance: 41000, port: 41000, token: "t" }),
    stop: async () => {
      stopped += 1;
    },
  };

  const fetchFn: MobileFetch = async (url) => {
    if (url.endsWith("/api/machines")) return jsonResponse(200, []);
    return jsonResponse(404, {});
  };

  const mgr = connectMobileMachines(() => {}, {
    storage,
    fetch: fetchFn,
    tailnet: failingTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.connState() === "open");
    let err: unknown = null;
    try {
      await mgr.setLink({ via: "tailscale" });
    } catch (e) {
      err = e;
    }
    expect(err instanceof Failed && err.failure.kind === "upstream").toBe(true);
    expect(started).toBe(1);
    expect(stopped).toBe(1);
    expect(mgr.connState()).toBe("open");
    expect((await mgr.getLink()).via).toEqual({ via: "cloudflare", url: "https://hub.example" });
  } finally {
    mgr.dispose();
  }
});

test("Tailscale background resume preserves Core, watched ThreadView, drafts, and fills missed events over the rebuilt port", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
  const session: Session = {
    id: "s-resume",
    dir: "/repo",
    title: "Resume thread",
    agent: "claude",
    model: "sonnet",
    goal: false,
    status: "waiting",
    created: 100,
    active: 100,
    rev: 1,
  };
  const events: ThreadEvent[] = [{ seq: 1, at: 1, type: "text", text: "before background" }];
  const dropped: string[] = [];
  const dialed: { url: string; token: string; id: string }[] = [];
  let port = 42001;
  let token = "tok-resume-1";
  let snap: TailnetSnapshot = {
    state: "Running",
    online: true,
    expired: false,
    login: "alice@example.com",
    authUrl: "",
    machines: [{ id: "ely-mac", name: "mac", online: true }],
    instance: port,
    port,
    token,
  };

  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...snap }),
    login: async () => ({ online: true, authUrl: "", login: "alice@example.com", instance: port, port, token }),
    status: async () => ({ ...snap }),
    resume: async () => {
      port += 1;
      token = "tok-resume-2";
      snap = { ...snap, instance: port, port, token };
      return { ...snap };
    },
    stop: async () => {},
  };

  const dial = (url: string, tok: string, id: string) => async () => {
    dialed.push({ url, token: tok, id });
    const link = new FakeLink([session], events);
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines((id) => dropped.push(id), {
    storage,
    dial,
    tailnet: fakeTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.machines().length === 1 && mgr.machines()[0].machine.online);
    const coreBefore = mgr.coreFor("ely-mac")!;
    const view = coreBefore.watch("s-resume", "main");
    await waitFor(() => view.events().length === 1);
    expect(view.events()[0]).toMatchObject({ seq: 1, text: "before background" });

    // New events arrive on the Core while the phone is in the background.
    events.push(
      { seq: 2, at: 2, type: "text", text: "missed while backgrounded" },
      { seq: 3, at: 3, type: "text", text: "still missed" },
    );

    await mgr.resume();
    await waitFor(() => dialed.length >= 2 && view.events().length === 3);

    expect(dropped).toEqual([]);
    expect(mgr.coreFor("ely-mac")).toBe(coreBefore);
    expect(dialed[1]).toEqual({ url: "http://127.0.0.1:42002", token: "tok-resume-2", id: "ely-mac" });
    expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3]);
  } finally {
    mgr.dispose();
  }
});

test("T138 V75: a resume that rebuilds the port lands even when a status read on the old port answers while it runs", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
  const dialed: string[] = [];
  let snap: TailnetSnapshot = { state: "Running", online: true, expired: false, login: "alice@example.com", authUrl: "", machines: [{ id: "ely-mac", name: "mac", online: true }], instance: 42001, port: 42001, token: "tok-1" };
  let release: () => void = () => {};
  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...snap }),
    login: async () => ({ online: true, authUrl: "", login: "alice@example.com", instance: snap.port, port: snap.port, token: snap.token }),
    status: async () => ({ ...snap }),
    resume: () => new Promise((done) => (release = () => done((snap = { ...snap, instance: 42002, port: 42002, token: "tok-2" })))),
    stop: async () => {},
  };
  const hello = (link: FakeLink) => (queueMicrotask(() => link.push({ type: "hello", version: 3 })), link);
  const dial = (url: string) => async () => (dialed.push(url), hello(new FakeLink()));
  const mgr = connectMobileMachines(() => {}, { storage, dial, tailnet: fakeTailnet, pollMs: 60_000, watchLifecycle: false });
  try {
    await waitFor(() => mgr.machines()[0]?.machine.online === true && dialed.length === 1);
    const resumed = mgr.resume();
    await new Promise((next) => setTimeout(next, 450));
    mgr.refresh(true);
    await new Promise((next) => setTimeout(next, 50));
    release();
    await resumed;
    await waitFor(() => dialed.includes("http://127.0.0.1:42002"));
  } finally {
    mgr.dispose();
  }
});

test("known Tailscale machines stay greyed out with cached sessions when peer goes offline or phone briefly enters Starting", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
  const session: Session = {
    id: "s-cached",
    dir: "/repo",
    title: "Cached session",
    agent: "claude",
    model: "sonnet",
    goal: false,
    status: "waiting",
    created: 200,
    active: 200,
    rev: 1,
  };
  const dropped: string[] = [];
  let snap: TailnetSnapshot = {
    state: "Running",
    online: true,
    expired: false,
    login: "alice@example.com",
    authUrl: "",
    machines: [{ id: "ely-mac", name: "mac", online: true }],
    instance: 43001,
    port: 43001,
    token: "tok-1",
  };
  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...snap }),
    login: async () => ({ online: true, authUrl: "", login: "alice@example.com", instance: 43001, port: 43001, token: "tok-1" }),
    status: async () => ({ ...snap }),
    resume: async () => ({ ...snap }),
    stop: async () => {},
  };
  const dial = () => async () => {
    const link = new FakeLink([session]);
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines((id) => dropped.push(id), {
    storage,
    dial,
    tailnet: fakeTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.machines().length === 1 && mgr.machines()[0].machine.online && mgr.machines()[0].sessions.length === 1);
    const coreBefore = mgr.coreFor("ely-mac");

    // Peer goes temporarily offline: stays listed with online=false and preserved cached sessions.
    snap = { ...snap, machines: [{ id: "ely-mac", name: "mac", online: false }] };
    mgr.refresh(true);
    await waitFor(() => mgr.machines().length === 1 && !mgr.machines()[0].machine.online);
    expect(mgr.machines()[0].sessions.map((s) => s.id)).toEqual(["s-cached"]);
    expect(mgr.coreFor("ely-mac")).toBe(coreBefore);
    expect(dropped).toEqual([]);

    // Phone node briefly transitions to Starting (online=false, machines=[]): keeps known machines greyed out.
    snap = { ...snap, state: "Starting", online: false, machines: [] };
    mgr.refresh(true);
    await waitFor(() => mgr.connState() === "reconnecting");
    expect(mgr.machines().length).toBe(1);
    expect(mgr.machines()[0].machine.online).toBe(false);
    expect(mgr.machines()[0].sessions.map((s) => s.id)).toEqual(["s-cached"]);
    expect(mgr.coreFor("ely-mac")).toBe(coreBefore);
    expect(dropped).toEqual([]);
  } finally {
    mgr.dispose();
  }
});

test("late Tailscale start resolving after switching to Cloudflare or dispose stops the native node", async () => {
  for (const mode of ["cloudflare", "dispose"] as const) {
    const storage = new MemoryStorage();
    storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
    let releaseStart: ((s: TailnetSnapshot) => void) | null = null;
    let stopCalls = 0;

    const heldTailnet: MobileTailnet = {
      available: () => true,
      start: () =>
        new Promise<TailnetSnapshot>((resolve) => {
          releaseStart = resolve;
        }),
      login: async () => ({ online: false, authUrl: "", login: "", instance: 0, port: 0, token: "" }),
      status: async () => ({ state: "Stopped", online: false, expired: false, login: "", authUrl: "", machines: [], instance: 0, port: 0, token: "" }),
      resume: async () => ({ state: "Stopped", online: false, expired: false, login: "", authUrl: "", machines: [], instance: 0, port: 0, token: "" }),
      stop: async () => {
        stopCalls += 1;
      },
    };
    const fetchFn: MobileFetch = async (url) => {
      if (url.endsWith("/api/pair")) return jsonResponse(200, { id: "dev-cf", kind: "device", token: "cf-tok" });
      if (url.endsWith("/api/machines")) return jsonResponse(200, []);
      return jsonResponse(404, {});
    };

    const mgr = connectMobileMachines(() => {}, {
      storage,
      fetch: fetchFn,
      tailnet: heldTailnet,
      pollMs: 60_000,
      watchLifecycle: false,
    });
    try {
      await waitFor(() => releaseStart !== null);
      if (mode === "cloudflare") {
        await mgr.setLink({ via: "cloudflare", url: "https://hub.example", code: "AB23-CD45" });
      } else {
        mgr.dispose();
      }
      expect(stopCalls).toBe(0);

      // Releasing the suspended start runs the queued stop immediately afterward and never leaves the node alive.
      releaseStart!({
        state: "Running",
        online: true,
        expired: false,
        login: "alice@example.com",
        authUrl: "",
        machines: [{ id: "ely-mac", name: "mac", online: true }],
        instance: 44001,
        port: 44001,
        token: "tok-stale",
      });
      await waitFor(() => stopCalls === 1);
      expect(mgr.coreFor("ely-mac")).toBeNull();
    } finally {
      mgr.dispose();
    }
  }
});

test("re-signing into the same Tailscale account while Starting preserves existing Cores and waits for a real status snapshot", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
  const dropped: string[] = [];
  let port = 45001;
  let token = "tok-s1";
  let snap: TailnetSnapshot = {
    state: "Running",
    online: true,
    expired: false,
    login: "alice@example.com",
    authUrl: "",
    machines: [
      { id: "ely-mac", name: "mac", online: true },
      { id: "ely-win", name: "win", online: true },
    ],
    instance: port,
    port,
    token,
  };
  let statusCalls = 0;
  let realOnlineSnap: TailnetSnapshot | null = null;

  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...snap }),
    login: async () => {
      if (realOnlineSnap) snap = realOnlineSnap;
      return { online: true, authUrl: "", login: "alice@example.com", instance: port, port, token };
    },
    status: async () => {
      statusCalls += 1;
      return { ...snap };
    },
    resume: async () => ({ ...snap }),
    stop: async () => {},
  };
  const dial = () => async () => {
    const link = new FakeLink();
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines((id) => dropped.push(id), {
    storage,
    dial,
    tailnet: fakeTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.machines().length === 2 && mgr.machines().every((m) => m.machine.online));
    const macBefore = mgr.coreFor("ely-mac");
    const winBefore = mgr.coreFor("ely-win");

    // Phone briefly enters Starting (empty machines list) and stays there until Sign in's login turns it Running.
    realOnlineSnap = { ...snap };
    snap = { ...snap, state: "Starting", online: false, machines: [] };
    mgr.refresh(true);
    await waitFor(() => mgr.connState() === "reconnecting");

    const statusBefore = statusCalls;
    expect(snap.state).toBe("Starting");
    const res = await mgr.setLink({ via: "tailscale" });
    expect(res).toEqual({ login: null });
    await waitFor(() => statusCalls > statusBefore && mgr.machines().length === 2 && mgr.machines().every((m) => m.machine.online));
    expect(dropped).toEqual([]);
    expect(mgr.coreFor("ely-mac")).toBe(macBefore);
    expect(mgr.coreFor("ely-win")).toBe(winBefore);
  } finally {
    mgr.dispose();
  }
});

test("first Tailscale snapshot ignores never-seen offline ely- peers, keeps known peers when offline, and drops them when removed", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
  const dialed: string[] = [];
  const dropped: string[] = [];
  const session: Session = {
    id: "s-known",
    dir: "/repo",
    title: "Known machine session",
    agent: "claude",
    model: "sonnet",
    goal: false,
    status: "waiting",
    created: 300,
    active: 300,
    rev: 1,
  };
  let snap: TailnetSnapshot = {
    state: "Running",
    online: true,
    expired: false,
    login: "alice@example.com",
    authUrl: "",
    machines: [
      { id: "ely-mac", name: "mac", online: true },
      { id: "ely-never-online", name: "never-online", online: false },
    ],
    instance: 46001,
    port: 46001,
    token: "tok-known",
  };
  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...snap }),
    login: async () => ({ online: true, authUrl: "", login: "alice@example.com", instance: 46001, port: 46001, token: "tok-known" }),
    status: async () => ({ ...snap }),
    resume: async () => ({ ...snap }),
    stop: async () => {},
  };
  const dial = (_url: string, _tok: string, id: string) => async () => {
    dialed.push(id);
    const link = new FakeLink([session]);
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines((id) => dropped.push(id), {
    storage,
    dial,
    tailnet: fakeTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.machines().length === 1 && mgr.machines()[0].machine.online);
    expect(mgr.machines().map((m) => m.machine.id)).toEqual(["ely-mac"]);
    expect(dialed).toEqual(["ely-mac"]);
    const coreBefore = mgr.coreFor("ely-mac");

    // Known machine goes offline: stays listed with online=false and preserved sessions, no onDrop.
    snap = {
      ...snap,
      machines: [
        { id: "ely-mac", name: "mac", online: false },
        { id: "ely-never-online", name: "never-online", online: false },
      ],
    };
    mgr.refresh(true);
    await waitFor(() => mgr.machines().length === 1 && !mgr.machines()[0].machine.online);
    expect(mgr.machines()[0].sessions.map((s) => s.id)).toEqual(["s-known"]);
    expect(mgr.coreFor("ely-mac")).toBe(coreBefore);
    expect(dropped).toEqual([]);
    expect(dialed).toEqual(["ely-mac"]);

    // Known machine returns online: reconnects promptly without creating a new Core.
    snap = { ...snap, machines: [{ id: "ely-mac", name: "mac", online: true }] };
    mgr.refresh(true);
    await waitFor(() => mgr.machines().length === 1 && mgr.machines()[0].machine.online && dialed.length >= 2);
    expect(mgr.coreFor("ely-mac")).toBe(coreBefore);

    // Known machine disappears from tailnet snapshot (removed/expired): dropped cleanly.
    snap = { ...snap, machines: [] };
    mgr.refresh(true);
    await waitFor(() => mgr.machines().length === 0);
    expect(dropped).toEqual(["ely-mac"]);
    expect(mgr.coreFor("ely-mac")).toBeNull();
  } finally {
    mgr.dispose();
  }
});

test("switching Tailscale -> Cloudflare -> Tailscale serializes a slow stop ahead of the next start and login", async () => {
  const storage = new MemoryStorage();
  storage.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
  const calls: string[] = [];
  let running = false;
  let releaseStop: (() => void) | null = null;
  const onlineSnap: TailnetSnapshot = {
    state: "Running",
    online: true,
    expired: false,
    login: "alice@example.com",
    authUrl: "",
    machines: [{ id: "ely-mac", name: "mac", online: true }],
    instance: 47001,
    port: 47001,
    token: "tok-seq",
  };

  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => {
      calls.push("start");
      running = true;
      return { ...onlineSnap };
    },
    login: async () => {
      calls.push("login");
      if (!running) throw new Error("tailscale node is not started");
      return { online: true, authUrl: "", login: "alice@example.com", instance: 47001, port: 47001, token: "tok-seq" };
    },
    status: async () => {
      if (!running) throw new Error("tailscale node is not started");
      return { ...onlineSnap };
    },
    resume: async () => ({ ...onlineSnap }),
    stop: () =>
      new Promise<void>((resolve) => {
        calls.push("stop");
        releaseStop = () => {
          running = false;
          resolve();
        };
      }),
  };
  const fetchFn: MobileFetch = async (url) => {
    if (url.endsWith("/api/pair")) return jsonResponse(200, { id: "dev-cf", kind: "device", token: "cf-tok" });
    if (url.endsWith("/api/machines")) return jsonResponse(200, []);
    return jsonResponse(404, {});
  };
  const dial = () => async () => {
    const link = new FakeLink();
    queueMicrotask(() => link.push({ type: "hello", version: 3 }));
    return link;
  };

  const mgr = connectMobileMachines(() => {}, {
    storage,
    fetch: fetchFn,
    dial,
    tailnet: fakeTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.connState() === "open" && mgr.machines().length === 1);
    expect(calls).toEqual(["start"]);

    // Switch to Cloudflare (queues stop which stays suspended), then switch right back to Tailscale.
    await mgr.setLink({ via: "cloudflare", url: "https://hub.example", code: "AB23-CD45" });
    await waitFor(() => releaseStop !== null);
    const reenable = mgr.setLink({ via: "tailscale" });
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toEqual(["start", "stop"]);

    // Release slow stop: next start and login run strictly afterward, and status polling succeeds.
    releaseStop!();
    await reenable;
    expect(calls).toEqual(["start", "stop", "start", "login"]);
    const info = await mgr.getLink();
    expect(info.online).toBe(true);
    await waitFor(() => mgr.connState() === "open" && mgr.machines().length === 1);
  } finally {
    mgr.dispose();
  }
});

test("cold restart after killing app mid-Tailscale-auth stays unlinked instead of skipping onboarding", async () => {
  const storage = new MemoryStorage();
  const fetchFn: MobileFetch = async () => new Response("[]", { status: 200 });
  const dial = () => () => Promise.reject(new Error("unused"));

  let snap: TailnetSnapshot = {
    state: "NeedsLogin",
    online: false,
    expired: false,
    login: "",
    authUrl: "https://login.tailscale.com/a/pending",
    machines: [],
    instance: 41099,
    port: 41099,
    token: "tok-pending",
  };
  const makeTailnet = (): MobileTailnet => ({
    available: () => true,
    start: async () => ({ ...snap }),
    status: async () => ({ ...snap }),
    login: async () => ({ ...snap }),
    resume: async () => ({ ...snap }),
    stop: async () => {},
  });

  // First launch: user taps Tailscale Sign in, gets auth URL, kills app before finishing login.
  const first = connectMobileMachines(() => {}, {
    storage,
    fetch: fetchFn,
    dial,
    tailnet: makeTailnet(),
    pollMs: 60_000,
    watchLifecycle: false,
  });
  await waitFor(() => first.restored());
  expect(first.saved()).toBeNull();
  const reply = await first.setLink({ via: "tailscale" });
  expect(reply.login).toBe("https://login.tailscale.com/a/pending");
  expect(storage.data.get(MOBILE_LINK_KEY)).toBeUndefined();
  first.dispose();

  // Cold restart before login completed: restored() is true and saved() is STILL null (must show onboarding again).
  const second = connectMobileMachines(() => {}, {
    storage,
    fetch: fetchFn,
    dial,
    tailnet: makeTailnet(),
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => second.restored());
    expect(second.saved()).toBeNull();
    expect(second.connState()).toBe("unlinked");

    // Once user actually finishes login, Storage persists { via: "tailscale" }.
    await second.setLink({ via: "tailscale" });
    snap = { ...snap, state: "Running", online: true, login: "alice@example.com", authUrl: "" };
    const info = await second.getLink();
    expect(info.online).toBe(true);
    expect(parseMobileLink(storage.data.get(MOBILE_LINK_KEY) ?? null)).toEqual({ via: "tailscale" });
  } finally {
    second.dispose();
  }

  // Subsequent cold restart while offline STILL skips onboarding and restores { via: "tailscale" }.
  snap = { ...snap, state: "Starting", online: false };
  const third = connectMobileMachines(() => {}, {
    storage,
    fetch: fetchFn,
    dial,
    tailnet: makeTailnet(),
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => third.restored());
    expect(third.saved()).toEqual({ via: "tailscale" });
    expect(third.connState()).toBe("connecting");
  } finally {
    third.dispose();
  }
});

test("Tailscale getLink throws io error when first-time Storage persist fails and recovers on next poll", async () => {
  const storage = new MemoryStorage();
  const fetchFn: MobileFetch = async () => new Response("[]", { status: 200 });
  const dial = () => () => Promise.reject(new Error("unused"));

  let snap: TailnetSnapshot = {
    state: "NeedsLogin",
    online: false,
    expired: false,
    login: "",
    authUrl: "https://login.tailscale.com/a/diskfull",
    machines: [],
    instance: 41101,
    port: 41101,
    token: "tok-diskfull",
  };
  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...snap }),
    status: async () => ({ ...snap }),
    login: async () => ({ ...snap }),
    resume: async () => ({ ...snap }),
    stop: async () => {},
  };

  const mgr = connectMobileMachines(() => {}, {
    storage,
    fetch: fetchFn,
    dial,
    tailnet: fakeTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.connState() === "unlinked");
    const loginReply = await mgr.setLink({ via: "tailscale" });
    expect(loginReply.login).toBe("https://login.tailscale.com/a/diskfull");

    // Simulate Storage full when Tailscale transitions to Running: getLink must throw io (never report online:true).
    storage.failSet = new Error("ENOSPC");
    snap = { ...snap, state: "Running", online: true, login: "alice@example.com", authUrl: "" };
    let caught: unknown = null;
    try {
      await mgr.getLink();
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof Failed).toBe(true);
    expect((caught as Failed).failure.kind).toBe("io");
    expect(storage.data.get(MOBILE_LINK_KEY)).toBeUndefined();

    // Once storage recovers, next getLink persists { via: "tailscale" } and reports online:true.
    storage.failSet = null;
    const recovered = await mgr.getLink();
    expect(recovered).toEqual({
      via: { via: "tailscale", login: "alice@example.com" },
      online: true,
      revoked: false,
      expired: false,
    });
    expect(parseMobileLink(storage.data.get(MOBILE_LINK_KEY) ?? null)).toEqual({ via: "tailscale" });
  } finally {
    mgr.dispose();
  }
});

test("stale getLink online response arriving after newer refresh applied expired returns expired and writes zero storage", async () => {
  const storage = new MemoryStorage();
  const fetchFn: MobileFetch = async () => new Response("[]", { status: 200 });
  const dial = () => () => Promise.reject(new Error("unused"));

  let statusCall = 0;
  let releaseStaleOnline: (() => void) | null = null;
  let loginSnap: TailnetSnapshot = {
    state: "NeedsLogin",
    online: false,
    expired: false,
    login: "",
    authUrl: "https://login.tailscale.com/a/race",
    machines: [],
    instance: 41102,
    port: 41102,
    token: "tok-race",
  };
  const fakeTailnet: MobileTailnet = {
    available: () => true,
    start: async () => ({ ...loginSnap }),
    login: async () => ({ ...loginSnap }),
    resume: async () => ({ ...loginSnap }),
    stop: async () => {},
    status: async () => {
      statusCall += 1;
      if (statusCall === 1) {
        // First status call from getLink() is held while a newer refresh(true) applies expired:true.
        await new Promise<void>((r) => {
          releaseStaleOnline = r;
        });
        return {
          state: "Running",
          online: true,
          expired: false,
          login: "alice@example.com",
          authUrl: "",
          machines: [],
          instance: 41102,
          port: 41102,
          token: "tok-race",
        };
      }
      return {
        state: "NeedsLogin",
        online: false,
        expired: true,
        login: "alice@example.com",
        authUrl: "",
        machines: [],
        instance: 41102,
        port: 41102,
        token: "tok-race",
      };
    },
  };

  const mgr = connectMobileMachines(() => {}, {
    storage,
    fetch: fetchFn,
    dial,
    tailnet: fakeTailnet,
    pollMs: 60_000,
    watchLifecycle: false,
  });
  try {
    await waitFor(() => mgr.connState() === "unlinked");
    await mgr.setLink({ via: "tailscale" });
    // Let the initial effect refresh settle first, then hold the next getLink status call.
    await waitFor(() => statusCall >= 1);
    statusCall = 0;

    const pendingGetLink = mgr.getLink();
    await waitFor(() => releaseStaleOnline !== null);

    // Newer refresh(true) resolves immediately with expired:true.
    mgr.refresh(true);
    await waitFor(() => mgr.connState() === "expired");

    // Releasing the stale online response must NOT return online:true or write to Storage.
    releaseStaleOnline!();
    const res = await pendingGetLink;
    expect(res.online).toBe(false);
    expect(res.expired).toBe(true);
    expect(storage.data.get(MOBILE_LINK_KEY)).toBeUndefined();
  } finally {
    mgr.dispose();
  }
});
