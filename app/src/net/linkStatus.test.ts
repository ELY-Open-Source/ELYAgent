import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Link } from "../protocol/Link";
import { createLinkStatus } from "./linkStatus";
import type { connectMachines } from "./machines";

test("T221: the machines are read again when local Core's link says another login or hub, or a login that expired, and not while it says none or the same", async () => {
  const conn = { local: { state: () => "open", listed: () => true, call: () => new Promise(() => {}) } } as unknown as ReturnType<typeof connectMachines>;
  let reads = 0;
  const status = createLinkStatus(conn, () => void reads++);
  const tailscale = (login: string, expired = false): Link => ({ via: { via: "tailscale", login }, online: !expired, revoked: false, expired });
  const hub = (url: string): Link => ({ via: { via: "cloudflare", url }, online: true, revoked: false, expired: false });
  const steps: [Link, number][] = [[tailscale(""), 0], [tailscale("a"), 0], [tailscale(""), 0], [tailscale("a"), 0], [tailscale("b"), 1], [tailscale("b", true), 1], [tailscale("b"), 1], [hub("https://h"), 1], [hub("https://h"), 0], [hub("https://i"), 1], [{ via: null, online: false, revoked: false, expired: false }, 0], [tailscale("b"), 1]];
  for (const [i, [link, more]] of steps.entries()) {
    const before = reads;
    status.syncLinkStatus(link);
    expect([i, reads - before]).toEqual([i, more]);
  }
});

test("T135a link: the link local Core reports is null while Core is not ready, the reply's via once it is, none without one, and null again after Core goes", async () => {
  const state = signal<"open" | "connecting">("connecting");
  const listed = signal(false);
  let reply: Link = { via: { via: "cloudflare", url: "https://hub.example" }, online: true, revoked: false, expired: false };
  const conn = { local: { state, listed, call: (method: string) => (method === "link.get" ? Promise.resolve(reply) : Promise.reject(new Error(method))) } } as unknown as ReturnType<typeof connectMachines>;
  const status = createLinkStatus(conn, () => {});
  expect(status.via()).toBe(null);
  state.set("open");
  listed.set(true);
  for (let i = 0; i < 10 && status.via() === null; i++) await Promise.resolve();
  expect(status.via()).toBe("cloudflare");
  reply = { via: null, online: false, revoked: false, expired: false };
  status.syncLinkStatus(reply);
  expect(status.via()).toBe("none");
  status.syncLinkStatus({ via: { via: "tailscale", login: "me" }, online: true, revoked: false, expired: false });
  expect(status.via()).toBe("tailscale");
  state.set("connecting");
  expect(status.via()).toBe(null);
});
