import { expect, open, test } from "nsh/test";
import { connect } from "websocket";
import { MOBILE_LINK_KEY } from "../net/mobile";

type E2eConfig = {
  hubUrl: string;
  phoneCode: string;
  machineId: string;
  sessionId: string;
  fileName: string;
};

const PHONE = {
  width: 390,
  height: 844,
  platform: "ios" as const,
  safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
};

test(
  "phone App pairs via real Cloudflare Hub, streams real Core session, uses BottomDrawer, and disconnects within 5s on revocation",
  async () => {
    const ctl = await connect("ws://127.0.0.1:47391");
    await ctl.write(JSON.stringify({ ready: true }));
    try {
      const raw = await ctl.read();
      expect(typeof raw).toBe("string");
      const cfg = JSON.parse(raw as string) as E2eConfig;

      const app = await open("../App.tsx", { ...PHONE, network: "live" });

      // Unlinked startup -> tap notice -> Settings Connection.
      await app.waitFor("id:conn-mobile-unlinked", { timeout: 10_000 });
      await app.press("id:conn-mobile-unlinked");
      await app.waitFor("id:mobile-settings-page", { timeout: 5_000 });
      await app.waitFor("id:settings-connection", { timeout: 5_000 });

      // Pair phone with real hub-cloudflare.
      await app.type("id:connection-url", cfg.hubUrl);
      await app.type("id:connection-code", cfg.phoneCode);
      await app.press("id:connection-submit");
      await app.waitFor("text:CONNECTED", { timeout: 15_000 });
      const saved = JSON.parse(app.storage()[MOBILE_LINK_KEY]) as { id: string; token: string };
      expect(saved.id.length).toBeGreaterThan(0);

      // Return to Level 1 and see real Core session from paired machine.
      await app.press("id:settings-page-back");
      await app.waitUntil(() => !app.shows("id:mobile-settings-page"), { timeout: 5_000 });
      await app.press("id:settings-close");
      await app.waitUntil(() => !app.shows("id:mobile-settings-dir"), { timeout: 5_000 });
      const rowId = `id:session:${cfg.machineId}:${cfg.sessionId}`;
      await app.waitFor(rowId, { timeout: 15_000 });

      // Open Level 2 conversation, send message through real Cloudflare tunnel, receive real stub reply.
      await app.press(rowId);
      await app.waitFor("id:mobile-detail", { timeout: 5_000 });
      await app.waitFor("text:stub: initial hello", { timeout: 15_000 });
      await app.type("id:composer-input", "ping from phone");
      await app.press("id:composer-send");
      await app.waitFor("text:stub: ping from phone", { timeout: 15_000 });

      // Open BottomDrawer -> Follow-up (real fork) and Files (real session directory).
      await app.press("id:panel-toggle");
      await app.waitFor("id:bottom-drawer", { timeout: 5_000 });
      await app.type("id:followup-input", "fork check");
      await app.press("id:followup-ask");
      await app.waitFor("text:stub: fork check", { timeout: 15_000 });
      await app.press("id:panel-tab-files");
      await app.waitFor(`text:${cfg.fileName}`, { timeout: 10_000 });
      await app.press("id:panel-close");
      await app.waitUntil(() => !app.shows("id:bottom-drawer"), { timeout: 5_000 });

      // Type an unsent draft, return to Level 1, reopen session, and verify draft persists.
      await app.type("id:composer-input", "unsent mobile draft");
      await app.press("id:thread-back");
      await app.waitUntil(() => !app.shows("id:mobile-detail"), { timeout: 5_000 });
      await app.press(rowId);
      await app.waitFor("id:mobile-detail", { timeout: 5_000 });
      await app.waitFor("id:composer-input", { timeout: 5_000 });
      expect(app.value("id:composer-input")).toBe("unsent mobile draft");

      // Stay on Level 2 when revoking the phone device on the real Cloudflare Hub: detail must auto-close and show revoked notice within 5 seconds.
      const revokeStart = Date.now();
      await ctl.write(JSON.stringify({ revoke: saved.id }));
      expect(await ctl.read()).toBe("revoked");
      await app.waitUntil(() => !app.shows("id:mobile-detail"), { timeout: 5_000 });
      await app.waitFor("id:conn-mobile-revoked", { timeout: 5_000 });
      await app.waitUntil(() => !app.shows(rowId), { timeout: 2_000 });
      const revokeMs = Date.now() - revokeStart;
      expect(revokeMs).toBeLessThan(5_000);
    } finally {
      ctl.close();
    }
  },
  60_000,
);
