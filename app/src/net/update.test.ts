import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { checkOnce, createUpdates } from "./update";

test("T208: the app looks for an update once its source is ready, without the card, and a card shown later or a reconnect does not look again", async () => {
  const online = signal(false);
  let calls = 0;
  const release = { current: "0.1.0", latest: "0.2.0", url: "https://example.com/v0.2.0", newer: true };
  const u = createUpdates({ kind: "core", online, call: async () => (calls++, release) }, () => false, async () => ({ opened: true }));
  checkOnce(u);
  expect(calls).toBe(0);
  online.set(true);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect([calls, u.state()?.kind]).toEqual([1, "available"]);
  checkOnce(u);
  online.set(false);
  online.set(true);
  expect(calls).toBe(1);
});
