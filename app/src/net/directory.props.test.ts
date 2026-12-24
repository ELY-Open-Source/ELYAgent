import { expect, test } from "nsh/test";
import { tally } from "../tally";
import { connectMobileMachines } from "./mobile";
import type { MobileTailnet } from "./tailscale";

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((done) => setTimeout(done, 0));
};
const LIST = JSON.stringify([{ id: "a", name: "a", online: true }]);
/** Statuses a Response may not give a body with. */
const EMPTY = [204, 205, 304];

test("I55 (B683): a phone's pairing ends when the hub's directory answers 401; after another status it stays, with the machines there were, and the next list opens the app", async () => {
  const met = tally("ended by a 401", "kept through a 403", "kept through a 5xx", "a first answer that failed made up for");
  let cases = 0;
  for (const first of [true, false]) for (let status = 200; status < 600; status++) {
    cases++;
    const what = `${status} ${first ? "at first" : "later"}`;
    let now = first ? status : 200;
    const served: number[] = [];
    const conn = connectMobileMachines(() => {}, {
      storage: { getItem: async () => JSON.stringify({ via: "cloudflare", url: "https://hub.test", id: "phone", token: "t" }), setItem: async () => {} },
      tailnet: { available: () => false } as MobileTailnet,
      pollMs: 3_600_000,
      watchLifecycle: false,
      dial: () => () => new Promise(() => {}),
      fetch: async () => {
        const answer = new Response(EMPTY.includes(now) ? null : LIST, { status: now });
        served.push(answer.status);
        return answer;
      },
    });
    await settle();
    if (!first) {
      expect([what, conn.coreFor("a") !== null]).toEqual([what, true]);
      now = status;
      conn.refresh(true);
      await settle();
    }
    expect([what, served]).toEqual([what, first ? [status] : [200, status]]);
    const core = conn.coreFor("a");
    const lists = status < 300 && !EMPTY.includes(status);
    expect([what, conn.revoked(), core !== null]).toEqual([what, status === 401, status !== 401 && (!first || lists)]);
    met.saw("ended by a 401", conn.revoked() && core === null);
    met.saw("kept through a 403", status === 403 && !conn.revoked() && core !== null);
    met.saw("kept through a 5xx", status >= 500 && !conn.revoked() && core !== null);
    now = 200;
    conn.refresh(true);
    await settle();
    expect([what, conn.revoked(), conn.coreFor("a") !== null, conn.connState() === "open"]).toEqual([what, status === 401, status !== 401, status !== 401]);
    if (core) expect([what, conn.coreFor("a") === core]).toEqual([what, true]);
    met.saw("a first answer that failed made up for", first && core === null && conn.coreFor("a") !== null);
    conn.dispose();
  }
  expect(cases).toBe(800);
  met.all();
}, 120_000);
