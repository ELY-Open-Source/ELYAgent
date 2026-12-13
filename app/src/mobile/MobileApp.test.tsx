import { expect, open, test } from "nsh/test";
import { MOBILE_LINK_KEY } from "../net/mobile";

const PHONE = {
  width: 390,
  height: 844,
  platform: "ios" as const,
  safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
};

test("phone App starts unlinked, jumps to Settings -> Connection, pairs Cloudflare into Storage, and switches language across two-level Settings", async () => {
  let pairCount = 0;
  let machinesCalls = 0;
  const app = await open("../App.tsx", {
    ...PHONE,
    network: {
      "POST https://hub.test/api/pair": (req) => {
        pairCount += 1;
        const body = JSON.parse(req.body ?? "{}") as { code: string; kind: string; name: string };
        expect(body.kind).toBe("device");
        if (body.code === "BD222222") return { status: 401, body: { error: "invalid_code" } };
        expect(body.code).toBe("AB23CD45");
        return { status: 200, body: { id: "dev-phone", kind: "device", token: "phone-tok" } };
      },
      "GET https://hub.test/api/machines": (req) => {
        machinesCalls += 1;
        expect(req.headers.authorization ?? req.headers.Authorization).toBe("Bearer phone-tok");
        return { status: 200, body: [] };
      },
    },
  });

  // Unlinked mobile startup renders mobile shell (no desktop sidebar) with safe-area padding and clickable notice.
  await app.waitFor("id:conn-mobile-unlinked");
  expect(app.shows("id:sidebar")).toBe(false);
  expect(app.shows("text:Not connected. Set up connection")).toBe(true);
  expect(app.layout("id:new-session")!.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);
  expect(app.layout("id:open-settings")!.y + app.layout("id:open-settings")!.height).toBeLessThanOrEqual(
    PHONE.height - PHONE.safeArea.bottom,
  );

  // Tapping unlinked notice opens Settings -> Connection Level 2 directly.
  await app.press("id:conn-mobile-unlinked");
  await app.waitFor("id:mobile-settings-page");
  await app.waitFor("id:settings-connection");

  // Invalid code surfaces writer error copy without saving credentials.
  await app.type("id:connection-url", "https://hub.test");
  await app.type("id:connection-code", "BD22-2222");
  await app.press("id:connection-submit");
  await app.waitFor("text:Pairing code is invalid or expired");
  expect(app.storage()[MOBILE_LINK_KEY]).toBeUndefined();

  // Valid pairing code pairs device, persists credentials to Storage, polls /api/machines, and reaches CONNECTED.
  await app.clear("id:connection-code");
  await app.type("id:connection-code", "AB23-CD45");
  await app.press("id:connection-submit");
  await app.waitFor("text:CONNECTED");
  expect(pairCount).toBe(2);
  expect(machinesCalls).toBeGreaterThanOrEqual(1);
  expect(JSON.parse(app.storage()[MOBILE_LINK_KEY])).toEqual({
    via: "cloudflare",
    url: "https://hub.test",
    id: "dev-phone",
    token: "phone-tok",
  });

  // Return to Settings directory, switch language to zh-CN, and verify mobile copy updates cleanly.
  await app.press("id:settings-page-back");
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  await app.press("id:settings-tab-language");
  await app.waitFor("id:lang-zh-CN");
  await app.press("id:lang-zh-CN");
  await app.waitFor("text:语言");
  await app.press("id:settings-page-back");
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:mobile-settings-dir"));
  await app.waitFor("text:新会话");
  expect(app.shows("id:conn-mobile-unlinked")).toBe(false);
});

test("phone App surfaces revoked device notice when stored Cloudflare credentials return 401 and opens Connection with URL prefilled", async () => {
  const app = await open("../App.tsx", {
    ...PHONE,
    platform: "android",
    storage: {
      [MOBILE_LINK_KEY]: JSON.stringify({
        via: "cloudflare",
        url: "https://hub.revoked",
        id: "dev-old",
        token: "dead-tok",
      }),
    },
    network: {
      "GET https://hub.revoked/api/machines": { status: 401, body: { error: "unauthorized" } },
    },
  });

  await app.waitFor("id:conn-mobile-revoked");
  expect(app.shows("text:Device revoked. Pair again")).toBe(true);
  await app.press("id:conn-mobile-revoked");
  await app.waitFor("id:mobile-settings-page");
  await app.waitFor("id:connection-url");
  expect(app.value("id:connection-url")).toBe("https://hub.revoked");
  expect(app.shows("text:NOT CONNECTED")).toBe(true);
});
