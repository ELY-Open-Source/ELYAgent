import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 760, platform: "windows" } as const;

test("ConnectionPage validates inputs, surfaces hub errors, pairs Cloudflare, and polls to Connected", async () => {
  const app = await open("./ConnectionPage.fixture.tsx", VIEW);
  await app.waitFor("id:settings-connection");
  await app.waitFor("text:NOT CONNECTED");

  // Client-side validation rejects invalid URL and invalid pairing code before calling Core.
  await app.type("id:connection-url", "not-a-url");
  await app.type("id:connection-code", "ABCD-2345");
  await app.press("id:connection-submit");
  await app.waitFor("text:Enter a valid http or https URL");

  await app.clear("id:connection-url");
  await app.type("id:connection-url", "https://hub.example.com/");
  await app.clear("id:connection-code");
  await app.type("id:connection-code", "bad");
  await app.press("id:connection-submit");
  await app.waitFor("text:Enter a valid pairing code");

  // Server-side 401 (invalid_code), 429 (rate_limited), and upstream errors render writer copy.
  await app.clear("id:connection-code");
  await app.type("id:connection-code", "2222-2222");
  await app.press("id:connection-submit");
  await app.waitFor("text:Pairing code is invalid or expired");

  await app.clear("id:connection-code");
  await app.type("id:connection-code", "9999-9999");
  await app.press("id:connection-submit");
  await app.waitFor("text:Too many failed attempts; try again later");

  await app.clear("id:connection-url");
  await app.type("id:connection-url", "https://down.example.com");
  await app.clear("id:connection-code");
  await app.type("id:connection-code", "ABCD-2345");
  await app.press("id:connection-submit");
  await app.waitFor("text:Cannot reach the hub");

  // Valid submission with a transient link.get error right after link.set still shows Reconnecting and recovers to Connected.
  await app.clear("id:connection-url");
  await app.type("id:connection-url", "https://flaky.example.com/");
  await app.press("id:connection-submit");
  await app.waitFor("text:CONNECTED");
  expect(app.shows("text:https://flaky.example.com")).toBe(true);

  // Re-pairing to another hub normalizes URL/code, calls link.set, clears code, polls from Reconnecting -> Connected, and notifies onLinked.
  await app.clear("id:connection-url");
  await app.type("id:connection-url", "https://hub.example.com///");
  await app.type("id:connection-code", "ABCD-2345");
  await app.press("id:connection-submit");
  await app.waitFor("text:CONNECTED");
  expect(app.shows("id:connection-linked-url")).toBe(true);
  expect(app.shows("text:https://hub.example.com")).toBe(true);
  expect(app.accessibility("id:fixture-last-choice")!.label).toBe('{"via":"cloudflare","url":"https://hub.example.com","code":"ABCD2345"}');
  expect(Number(app.accessibility("id:fixture-linked-count")!.label)).toBeGreaterThanOrEqual(2);

  // Pairing code was cleared after successful submit, so immediate re-submit asks for a valid code.
  await app.press("id:connection-submit");
  await app.waitFor("text:Enter a valid pairing code");

  // External CLI re-link updates displayed URL live while staying open on Connected.
  const linkedBeforeCli = Number(app.accessibility("id:fixture-linked-count")!.label);
  await app.press("id:fixture-external-relink");
  await app.waitFor("text:https://cli.example.com");
  expect(Number(app.accessibility("id:fixture-linked-count")!.label)).toBeGreaterThan(linkedBeforeCli);

  // Hub revocation flips status to NOT CONNECTED (not RECONNECTING) and hides stale linked URL.
  const linkedBeforeRevoke = Number(app.accessibility("id:fixture-linked-count")!.label);
  await app.press("id:fixture-revoke");
  await app.waitFor("text:NOT CONNECTED");
  expect(app.shows("id:connection-linked-url")).toBe(false);
  expect(Number(app.accessibility("id:fixture-linked-count")!.label)).toBeGreaterThan(linkedBeforeRevoke);

  // Failed re-link while reconnecting preserves submit error and resumes polling so recovery reaches CONNECTED.
  await app.press("id:fixture-reconnecting");
  await app.waitFor("text:RECONNECTING");
  await app.type("id:connection-code", "2222-2222");
  await app.press("id:connection-submit");
  await app.waitFor("text:Pairing code is invalid or expired");
  await app.press("id:fixture-recover");
  await app.waitFor("text:CONNECTED");
  expect(app.shows("text:Pairing code is invalid or expired")).toBe(true);
  expect(app.shows("text:https://recover.example.com")).toBe(true);

  // Switching to zh-CN updates all copy cleanly, and offline Core shows offline state.
  await app.press("id:fixture-lang-zh");
  await app.waitFor("text:已连接");
  expect(app.shows("text:HUB 地址")).toBe(true);
  expect(app.shows("text:配对码")).toBe(true);

  await app.press("id:fixture-toggle-online");
  await app.waitFor("id:connection-offline");
  expect(app.shows("text:本机 Core 离线")).toBe(true);
});
