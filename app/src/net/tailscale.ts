import { Tailnet } from "ely/tailscale";
import type { Machine } from "../protocol/Machine";

export type TailnetSnapshot = {
  state: string;
  online: boolean;
  expired: boolean;
  login: string;
  authUrl: string;
  machines: Machine[];
  /** The native loopback forwarder's number, larger for every one built later. */
  instance: number;
  port: number;
  token: string;
};

export type TailnetLoginResult = {
  online: boolean;
  authUrl: string;
  login: string;
  instance: number;
  port: number;
  token: string;
};

export type MobileTailnet = {
  available(): boolean;
  start(hostname: string, controlUrl?: string | null, authKey?: string | null): Promise<TailnetSnapshot>;
  login(): Promise<TailnetLoginResult>;
  status(): Promise<TailnetSnapshot>;
  resume(): Promise<TailnetSnapshot>;
  stop(): Promise<void>;
};

function parseSnapshot(raw: string): TailnetSnapshot {
  const data = JSON.parse(raw) as Partial<TailnetSnapshot>;
  const machines: Machine[] = Array.isArray(data.machines)
    ? data.machines
        .filter((m): m is Machine => Boolean(m && typeof m.id === "string" && typeof m.name === "string"))
        .map((m) => ({ id: m.id, name: m.name, online: Boolean(m.online) }))
    : [];
  return {
    state: typeof data.state === "string" ? data.state : "",
    online: Boolean(data.online),
    expired: Boolean(data.expired),
    login: typeof data.login === "string" ? data.login : "",
    authUrl: typeof data.authUrl === "string" ? data.authUrl : "",
    machines,
    instance: typeof data.instance === "number" ? data.instance : 0,
    port: typeof data.port === "number" ? data.port : 0,
    token: typeof data.token === "string" ? data.token : "",
  };
}

function parseLogin(raw: string): TailnetLoginResult {
  const data = JSON.parse(raw) as Partial<TailnetLoginResult>;
  return {
    online: Boolean(data.online),
    authUrl: typeof data.authUrl === "string" ? data.authUrl : "",
    login: typeof data.login === "string" ? data.login : "",
    instance: typeof data.instance === "number" ? data.instance : 0,
    port: typeof data.port === "number" ? data.port : 0,
    token: typeof data.token === "string" ? data.token : "",
  };
}

/** Wraps the native `ely/tailscale` Rust module with typed snapshots. */
export function nativeTailnet(): MobileTailnet {
  return {
    available: () => Tailnet.available(),
    start: async (hostname, controlUrl, authKey) => parseSnapshot(await Tailnet.start(hostname, controlUrl ?? null, authKey ?? null)),
    login: async () => parseLogin(await Tailnet.login()),
    status: async () => parseSnapshot(await Tailnet.status()),
    resume: async () => parseSnapshot(await Tailnet.resume()),
    stop: () => Tailnet.stop(),
  };
}
