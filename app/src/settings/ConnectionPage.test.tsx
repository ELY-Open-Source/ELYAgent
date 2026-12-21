import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 760, platform: "windows" } as const;

test("ConnectionPage validates inputs, surfaces hub errors, pairs Cloudflare, and polls to Connected", async () => {
  const app = await open("./ConnectionPage.fixture.tsx", VIEW);
  await app.waitFor("id:settings-connection");
  await app.waitFor("id:connection-status >> text:Not connected");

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
  await app.waitFor("id:connection-status >> text:Connected");
  expect(app.shows("text:https://flaky.example.com")).toBe(true);

  // Re-pairing to another hub normalizes URL/code, calls link.set, clears code, polls from Reconnecting -> Connected, and notifies onLinked.
  await app.clear("id:connection-url");
  await app.type("id:connection-url", "https://hub.example.com///");
  await app.type("id:connection-code", "ABCD-2345");
  await app.press("id:connection-submit");
  await app.waitFor("id:connection-status >> text:Connected");
  expect(app.shows("id:connection-linked-url")).toBe(true);
  expect(app.shows("text:https://hub.example.com")).toBe(true);
  expect(app.accessibility("id:fixture-last-choice")!.label).toBe('{"via":"cloudflare","url":"https://hub.example.com","code":"ABCD2345"}');
  expect(Number(app.accessibility("id:fixture-linked-count")!.label)).toBeGreaterThanOrEqual(2);

  // Connected offers no Connect key until a code or another hub is typed; the code was cleared, so submitting asks for one.
  expect(app.count("id:connection-submit")).toBe(0);
  await app.type("id:connection-code", "A");
  await app.waitFor("id:connection-submit");
  await app.clear("id:connection-code");
  await app.waitUntil(() => app.count("id:connection-submit") === 0);
  await app.submit("id:connection-code");
  await app.waitFor("text:Enter a valid pairing code");

  // External CLI re-link updates displayed URL live while staying open on Connected.
  const linkedBeforeCli = Number(app.accessibility("id:fixture-linked-count")!.label);
  await app.press("id:fixture-external-relink");
  await app.waitFor("text:https://cli.example.com");
  expect(Number(app.accessibility("id:fixture-linked-count")!.label)).toBeGreaterThan(linkedBeforeCli);

  // Hub revocation flips status to NOT CONNECTED (not RECONNECTING) and hides stale linked URL.
  const linkedBeforeRevoke = Number(app.accessibility("id:fixture-linked-count")!.label);
  await app.press("id:fixture-revoke");
  await app.waitFor("id:connection-status >> text:Not connected");
  expect(app.shows("id:connection-linked-url")).toBe(false);
  expect(Number(app.accessibility("id:fixture-linked-count")!.label)).toBeGreaterThan(linkedBeforeRevoke);

  // Failed re-link while reconnecting preserves submit error and resumes polling so recovery reaches CONNECTED.
  await app.press("id:fixture-reconnecting");
  await app.waitFor("id:connection-status >> text:Reconnecting");
  await app.type("id:connection-code", "2222-2222");
  await app.press("id:connection-submit");
  await app.waitFor("text:Pairing code is invalid or expired");
  await app.press("id:fixture-recover");
  await app.waitFor("id:connection-status >> text:Connected");
  expect(app.shows("text:Pairing code is invalid or expired")).toBe(true);
  expect(app.shows("text:https://recover.example.com")).toBe(true);

  // Switching to zh-CN updates all copy cleanly, and offline Core shows offline state.
  await app.press("id:fixture-lang-zh");
  await app.waitFor("text:已连接");
  expect(app.accessibility("id:connection-url")!.label).toBe("Hub 地址");
  expect(app.accessibility("id:connection-code")!.label).toBe("配对码");

  await app.press("id:fixture-toggle-online");
  await app.waitFor("id:connection-offline");
  expect(app.shows("text:本机 Core 离线")).toBe(true);
});

test("ConnectionPage handles Tailscale sign-in, browser open, expiry alert, re-sign-in, and missing helper error", async () => {
  const app = await open("./ConnectionPage.fixture.tsx", VIEW);
  await app.waitFor("id:settings-connection");

  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.waitFor("id:connection-status >> text:Not connected");

  // Missing ely-tailnet helper and helper startup/login upstream errors surface Tailscale-accurate copy (never Cloudflare hub copy).
  await app.press("id:fixture-ts-missing");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("text:Tailscale helper is missing");
  await app.press("id:fixture-ts-missing");

  await app.press("id:fixture-ts-start-fail");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("text:Request failed: Tailscale helper failed: exited (1)");
  expect(app.shows("text:Cannot reach the hub")).toBe(false);
  await app.press("id:fixture-ts-start-fail");

  // Sign-in opens browser URL, shows waiting state and manual open-link button, then polls to Connected with account login.
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:connection-status >> text:Waiting for sign-in");
  expect(app.accessibility("id:fixture-last-choice")!.label).toBe('{"via":"tailscale"}');
  expect(app.accessibility("id:fixture-opened-url")!.label).toBe("https://login.tailscale.com/a/test-node");
  expect(app.shows("id:connection-tailscale-open")).toBe(true);
  expect(app.shows("text:https://login.tailscale.com/a/test-node")).toBe(true);

  await app.press("id:fixture-ts-complete");
  await app.waitFor("id:connection-status >> text:Connected");
  expect(app.shows("id:connection-tailscale-account")).toBe(true);
  expect(app.shows("text:alice@example.com")).toBe(true);
  expect(app.shows("id:connection-tailscale-open")).toBe(false);
  expect(app.count("id:connection-tailscale-signin")).toBe(0);
  const [account, status] = [app.spanStyle("text:alice@example.com"), app.spanStyle("text:Cloudflare")];
  expect([account.fontSize, account.fontWeight, account.color === status.color]).toEqual([13, 400, true]);

  // Login expiry shows Expired badge, destructive alert, and switches action label to Sign in again.
  await app.press("id:fixture-ts-expire");
  await app.waitFor("id:connection-status >> text:Expired");
  await app.waitFor("id:connection-tailscale-expired");
  expect(app.shows("text:Tailscale sign-in expired")).toBe(true);
  expect(app.shows("text:Sign in again")).toBe(true);

  // zh-CN expired copy updates live.
  await app.press("id:fixture-lang-zh");
  await app.waitFor("text:已过期");
  expect(app.shows("text:Tailscale 登录已过期")).toBe(true);
  expect(app.shows("text:重新登录")).toBe(true);
  await app.press("id:fixture-lang-en");
  await app.waitFor("id:connection-status >> text:Expired");

  // Failed browser open surfaces open_url error while keeping the clickable link visible, and completing login recovers.
  await app.press("id:fixture-ts-open-fail");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("text:Could not open browser");
  expect(app.shows("id:connection-tailscale-open")).toBe(true);

  await app.press("id:fixture-ts-complete");
  await app.waitFor("id:connection-status >> text:Connected");
  expect(app.shows("id:connection-tailscale-expired")).toBe(false);
  expect(app.shows("id:connection-error")).toBe(false);
  expect(app.shows("text:Could not open browser")).toBe(false);
});

test("ConnectionPage disables method switching while link.set is in flight and keeps errors on the initiating tab", async () => {
  const app = await open("./ConnectionPage.fixture.tsx", VIEW);
  await app.waitFor("id:settings-connection");

  // Hold a failing Tailscale sign-in in flight and attempt to switch to Cloudflare.
  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:fixture-ts-start-fail");
  await app.press("id:fixture-hold-set");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("text:Signing in");

  expect(app.accessibility("id:connection-method-cloudflare")!.disabled).toBe(true);
  await expect(app.press("id:connection-method-cloudflare")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("id:connection-tailscale-signin")).toBe(true);
  expect(app.shows("id:connection-url")).toBe(false);

  // Release failure: error stays on Tailscale tab and Cloudflare tab re-enables.
  await app.press("id:fixture-release-set");
  await app.waitFor("text:Request failed: Tailscale helper failed: exited (1)");
  expect(app.shows("id:connection-tailscale-signin")).toBe(true);
  expect(app.accessibility("id:connection-method-cloudflare")!.disabled).toBe(false);

  // Switching to Cloudflare clears the previous Tailscale error; reverse direction also locks Tailscale tab while pairing.
  await app.press("id:connection-method-cloudflare");
  await app.waitFor("id:connection-url");
  expect(app.shows("id:connection-error")).toBe(false);
  await app.type("id:connection-url", "https://down.example.com");
  await app.type("id:connection-code", "ABCD-2345");
  await app.press("id:connection-submit");
  await app.waitFor("text:Connecting");

  expect(app.accessibility("id:connection-method-tailscale")!.disabled).toBe(true);
  await expect(app.press("id:connection-method-tailscale")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("id:connection-url")).toBe(true);
  expect(app.shows("id:connection-tailscale-signin")).toBe(false);

  await app.press("id:fixture-release-set");
  await app.waitFor("text:Cannot reach the hub");
  expect(app.shows("id:connection-url")).toBe(true);
  expect(app.accessibility("id:connection-method-tailscale")!.disabled).toBe(false);
});

test("phone ConnectionPage opens Tailscale auth inside in-app WebView overlay, supports external fallback, handles WebView error, and auto-closes on login completion", async () => {
  const PHONE = { width: 390, height: 844, platform: "ios" as const, safeArea: { top: 59, bottom: 34, left: 0, right: 0 } };
  const app = await open("./ConnectionPage.fixture.tsx", PHONE);
  await app.waitFor("id:settings-connection");

  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");

  // Phone opens auth URL inside the in-app WebView overlay (not external browser) with safe-area padding.
  await app.waitFor("id:tailscale-auth-sheet");
  await app.waitFor("id:tailscale-auth-webview");
  expect(app.shows("text:https://login.tailscale.com/a/test-node")).toBe(true);
  expect(app.accessibility("id:fixture-opened-url")?.label ?? "").toBe("");
  expect(app.layout("id:tailscale-auth-bar")!.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);

  // Close button dismisses overlay while keeping pending link; Open sign-in link reopens in-app sheet.
  await app.press("id:tailscale-auth-close");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  await app.press("id:connection-tailscale-open");
  await app.waitFor("id:tailscale-auth-sheet");

  // External browser button inside the in-app sheet hands off to openUrl.
  await app.press("id:tailscale-auth-external");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  expect(app.accessibility("id:fixture-opened-url")!.label).toBe("https://login.tailscale.com/a/test-node");

  // Reopen in-app sheet and simulate WebView load error -> surfaces error and switches Open link to external browser.
  await app.press("id:connection-tailscale-open");
  await app.waitFor("id:mock-webview-error");
  await app.press("id:mock-webview-error");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  await app.waitFor("text:Could not open browser");

  // Fresh sign-in resets webview failure, reopens in-app WebView, and completing login auto-closes sheet to CONNECTED.
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:mock-webview-complete");
  await app.press("id:mock-webview-complete");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  await app.waitFor("id:connection-status >> text:Connected");
  expect(app.shows("text:alice@example.com")).toBe(true);
});

test("phone ConnectionPage ignores stale inAppAuth callbacks after switching tabs and stale WebView errors from closed sheets", async () => {
  const PHONE = { width: 390, height: 844, platform: "ios" as const, safeArea: { top: 59, bottom: 34, left: 0, right: 0 } };
  const app = await open("./ConnectionPage.fixture.tsx", PHONE);
  await app.waitFor("id:settings-connection");

  // Hold inAppAuth(), switch to Tailscale, sign in, then switch back to Cloudflare before releasing inAppAuth() -> true.
  await app.press("id:fixture-hold-inapp");
  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:connection-status >> text:Waiting for sign-in");
  await app.press("id:connection-method-cloudflare");
  await app.waitFor("id:connection-url");
  await app.press("id:fixture-release-inapp");
  await new Promise((r) => setTimeout(r, 80));
  expect(app.shows("id:tailscale-auth-sheet")).toBe(false);
  expect(app.shows("id:connection-url")).toBe(true);

  // Open sheet #1, close it, reopen sheet #2, then fire sheet #1's stale onError -> sheet #2 stays open with no error.
  await app.press("id:fixture-hold-inapp");
  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-open");
  await app.press("id:connection-tailscale-open");
  await app.waitFor("id:tailscale-auth-sheet");
  await app.press("id:tailscale-auth-close");
  await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"));
  await app.press("id:connection-tailscale-open");
  await app.waitFor("id:tailscale-auth-sheet");
  await app.press("id:mock-webview-stale-error");
  await new Promise((r) => setTimeout(r, 80));
  expect(app.shows("id:tailscale-auth-sheet")).toBe(true);
  expect(app.shows("id:connection-error")).toBe(false);
});

test("ConnectionPage liquid tab indicator tracks Cloudflare and Tailscale switches cleanly", async () => {
  const app = await open("./ConnectionPage.fixture.tsx", VIEW);
  await app.waitFor("id:connection-method-indicator");

  const cf = app.layout("id:connection-method-cloudflare")!;
  const ts = app.layout("id:connection-method-tailscale")!;
  expect(ts.x).toBeGreaterThan(cf.x);

  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  expect(app.shows("id:connection-method-indicator")).toBe(true);

  await app.press("id:connection-method-cloudflare");
  await app.waitFor("id:connection-url");
  expect(app.shows("id:connection-method-indicator")).toBe(true);
});

test("320 pt phone ConnectionPage fits segmented pill, status, Cloudflare inputs, and Tailscale actions within viewport", async () => {
  const app = await open("./ConnectionPage.fixture.tsx", { width: 320, height: 640, platform: "ios" });
  await app.waitFor("id:settings-connection");
  await app.waitFor("id:connection-url");

  for (const id of ["connection-method-cloudflare", "connection-method-tailscale", "connection-status", "connection-url", "connection-code", "connection-submit"]) {
    const rect = app.layout(`id:${id}`)!;
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(320);
  }

  // Pressing Enter in pairing code submits Cloudflare pairing directly.
  await app.type("id:connection-url", "https://hub.example.com");
  await app.type("id:connection-code", "ABCD-2345");
  await app.submit("id:connection-code");
  await app.waitFor("id:connection-status >> text:Connected");

  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  const signin = app.layout("id:connection-tailscale-signin")!;
  expect(signin.width).toBeGreaterThan(0);
  expect(signin.x + signin.width).toBeLessThanOrEqual(320);
});

test("T138 T39: a browser open from an earlier sign-in that reports opened=false late shows no error during the next sign-in", async () => {
  const app = await open("./ConnectionPage.fixture.tsx", VIEW);
  await app.waitFor("id:settings-connection");
  await app.press("id:connection-method-tailscale");
  await app.waitFor("id:connection-tailscale-signin");
  await app.press("id:fixture-hold-open");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("id:connection-tailscale-url");
  await app.waitFor("text:opens:1");
  await app.press("id:connection-tailscale-signin");
  await app.waitFor("text:opens:2");
  await app.press("id:fixture-release-open");
  await app.wait(300);
  expect(app.shows("id:connection-tailscale-url")).toBe(true);
  expect(app.shows("text:Could not open browser")).toBe(false);
});
