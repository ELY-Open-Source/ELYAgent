import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Link } from "../protocol/Link";
import { createLinkStatus } from "./linkStatus";
import type { connectMachines } from "./machines";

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
