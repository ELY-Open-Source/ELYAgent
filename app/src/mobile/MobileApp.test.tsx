import { expect, open, test } from "nsh/test";
import { MOBILE_LINK_KEY } from "../net/mobile";

const PHONE = {
  width: 390,
  height: 844,
  platform: "ios" as const,
  safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
};

test("phone App first launch chooses Cloudflare, pairs into Storage, transitions into MobileShell, and switches language across two-level Settings", async () => {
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

  // Unlinked mobile first launch renders two-choice onboarding with safe-area padding (no desktop sidebar, no main list yet).
  await app.waitFor("id:mobile-onboarding");
  await app.waitFor("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-choose-tailscale");
  expect(app.shows("id:sidebar")).toBe(false);
  expect(app.shows("id:new-session")).toBe(false);
  expect(app.layout("id:onboarding-title")!.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);

  // Choosing Cloudflare transitions into Step 2 pairing form.
  await app.press("id:onboarding-choose-cloudflare");
  await app.waitFor("id:onboarding-detail");
  await app.waitFor("id:connection-url");

  // Invalid code surfaces writer error copy without saving credentials or leaving onboarding.
  await app.type("id:connection-url", "https://hub.test");
  await app.type("id:connection-code", "BD22-2222");
  await app.press("id:connection-submit");
  await app.waitFor("text:Pairing code is invalid or expired");
  expect(app.storage()[MOBILE_LINK_KEY]).toBeUndefined();
  expect(app.shows("id:mobile-onboarding")).toBe(true);

  // Valid pairing code saves credentials, polls /api/machines, and transitions continuously into MobileShell.
  await app.clear("id:connection-code");
  await app.type("id:connection-code", "AB23-CD45");
  await app.press("id:connection-submit");
  await app.waitUntil(() => !app.shows("id:mobile-onboarding"));
  await app.waitFor("id:new-session");
  await app.waitFor("id:mobile-empty-state");
  expect(app.shows("text:No machines online")).toBe(true);
  expect(app.shows("id:mobile-empty-retry")).toBe(true);
  expect(app.shows("id:mobile-empty-connect")).toBe(true);
  expect(pairCount).toBe(2);
  expect(machinesCalls).toBeGreaterThanOrEqual(1);
  expect(JSON.parse(app.storage()[MOBILE_LINK_KEY])).toEqual({
    via: "cloudflare",
    url: "https://hub.test",
    id: "dev-phone",
    token: "phone-tok",
  });
  expect(app.layout("id:new-session")!.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);
  expect(app.layout("id:open-settings")!.y + app.layout("id:open-settings")!.height).toBeLessThanOrEqual(
    PHONE.height - PHONE.safeArea.bottom,
  );

  // Open two-level Settings, verify Connection shows CONNECTED, switch language to zh-CN, and return to session list.
  await app.press("id:open-settings");
  await app.waitFor("id:mobile-settings-dir");
  await app.press("id:settings-tab-connection");
  await app.waitFor("id:settings-connection");
  await app.waitFor("id:connection-status >> text:Connected");
  await app.press("id:settings-page-back");
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  await app.press("id:settings-tab-general");
  await app.waitFor("id:lang-zh-CN");
  await app.press("id:lang-zh-CN");
  await app.waitFor("text:语言");
  expect(app.count("id:settings-update")).toBe(0);
  await app.press("id:settings-page-back");
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  await app.press("id:settings-tab-appearance");
  await app.waitFor("id:settings-appearance");
  await app.press("id:settings-page-back");
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:mobile-settings-dir"));
  await app.waitFor("text:新会话");
});

test("phone App skips onboarding when Cloudflare credentials exist, surfaces revoked once on 401, and opens Connection prefilled", async () => {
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

  await app.waitFor("text:Pairing revoked");
  expect(app.shows("id:mobile-onboarding")).toBe(false);
  expect(app.shows("id:conn-mobile-revoked")).toBe(false);
  await app.press("id:mobile-empty-connect");
  await app.waitFor("id:mobile-settings-page");
  await app.waitFor("id:connection-url");
  expect(app.value("id:connection-url")).toBe("https://hub.revoked");
  expect(app.shows("id:connection-status >> text:Not connected")).toBe(true);
  await app.press("id:settings-page-back");
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-update");
});

test("phone App skips onboarding when Tailscale link is already saved in Storage", async () => {
  const app = await open("../App.tsx", {
    ...PHONE,
    storage: {
      [MOBILE_LINK_KEY]: JSON.stringify({ via: "tailscale" }),
    },
  });

  await app.waitFor("id:new-session");
  expect(app.shows("id:mobile-onboarding")).toBe(false);
});

test("phone App lists Automations under New session; it opens as a second-level page without an input card, and back returns to the list (T130)", async () => {
  const app = await open("../App.tsx", {
    ...PHONE,
    storage: {
      [MOBILE_LINK_KEY]: JSON.stringify({ via: "tailscale" }),
    },
  });

  await app.waitFor("id:automations");
  expect(app.layout("id:automations")!.y).toBeGreaterThan(app.layout("id:new-session")!.y);
  await app.press("id:automations");
  await app.waitFor("id:automations-page");
  await app.waitFor("id:automations-empty");
  expect(app.shows("id:composer-input")).toBe(false);
  await app.press("id:thread-back");
  await app.waitUntil(() => !app.shows("id:automations-page"));
  await app.waitFor("id:new-session");
});

test("B572: a phone still connecting, with no rows, draws no selection fill over its empty list (Android drew the fill unfaded in the zero-height column)", async () => {
  const app = await open("../App.tsx", {
    ...PHONE,
    platform: "android",
    storage: { [MOBILE_LINK_KEY]: JSON.stringify({ via: "cloudflare", url: "https://hub.slow", id: "dev", token: "tok" }) },
    network: { "GET https://hub.slow/api/machines": { status: 200, body: "[]", delay: 60_000 } },
  });
  await app.waitFor("id:mobile-empty-state");
  await app.wait(400);
  expect([app.count("id:session-highlight-rail"), app.layout("id:session-highlight-rail")]).toEqual([0, null]);
});

test("a phone still connecting shows one centered connecting block and no second status line", async () => {
  const app = await open("../App.tsx", {
    ...PHONE,
    storage: { [MOBILE_LINK_KEY]: JSON.stringify({ via: "cloudflare", url: "https://hub.slow", id: "dev", token: "tok" }) },
    network: { "GET https://hub.slow/api/machines": { status: 200, body: "[]", delay: 60_000 } },
  });
  await app.waitFor("id:mobile-empty-state");
  expect(app.shows("id:conn")).toBe(false);
  const box = app.layout("id:mobile-empty-state")!;
  for (const id of ["id:mobile-empty-title", "id:mobile-empty-connect"]) {
    const part = app.layout(id)!;
    expect(Math.abs(part.x + part.width / 2 - (box.x + box.width / 2))).toBeLessThanOrEqual(1);
  }
});

test("a first launch on a system in any form of Chinese shows Chinese, as the general page says (T195)", async () => {
  for (const locale of ["zh-CN", "zh-Hans", "zh-Hans-CN", "zh-Hans-US"]) {
    const app = await open("../App.tsx", { ...PHONE, locale, storage: {} });
    await app.waitFor("id:mobile-onboarding");
    expect([locale, app.shows("text:连接")]).toEqual([locale, true]);
  }
});
