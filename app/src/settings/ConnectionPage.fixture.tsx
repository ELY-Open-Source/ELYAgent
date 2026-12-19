import { Themes } from "ely/ui";
import { locale, mount, platform, signal, Text, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { Failed } from "../net/core";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import { space, type } from "../ui/tokens";
import { ConnectionPage } from "./ConnectionPage";
import { PrefsStore, type PrefsStorage } from "./prefs";
import { SettingsPane } from "./Settings";

const mem = new Map<string, string>();
const storage: PrefsStorage = {
  getItem: async (k) => mem.get(k) ?? null,
  setItem: async (k, v) => void mem.set(k, v),
};

const prefs = new PrefsStore({
  storage,
  themes: Themes,
  currentLocale: locale,
  setLocale: (tag) => setLocale(tag),
});

function Fixture() {
  const online = signal(true);
  const linkState = signal<Link>({ via: null, online: false, revoked: false, expired: false });
  const linkedCalls = signal(0);
  const lastChoice = signal("");
  const openedUrl = signal("");
  const failOpenUrl = signal(false);
  const tailscaleMissing = signal(false);
  const tailscaleStartFail = signal(false);
  const holdSet = signal(false);
  const holdOpen = signal(false);
  const openCount = signal(0);
  let releaseOpen: (() => void) | null = null;
  const holdInApp = signal(false);
  const webviewMode = signal(!platform.desktop);
  let releaseHold: (() => void) | null = null;
  let releaseInApp: ((ok: boolean) => void) | null = null;
  let webviewErrorCb: ((detail: string) => void) | null = null;
  let staleWebviewErrorCb: ((detail: string) => void) | null = null;
  let pollsUntilOnline = 0;
  let failNextGet = 0;

  const onGet = async (): Promise<Link> => {
    if (failNextGet > 0) {
      failNextGet -= 1;
      throw new Failed({ kind: "upstream", message: "transient get error" });
    }
    const cur = linkState();
    if (cur.via && !cur.online && !cur.revoked && !cur.expired && pollsUntilOnline > 0) {
      pollsUntilOnline -= 1;
      if (pollsUntilOnline === 0) {
        const up: Link = { via: cur.via, online: true, revoked: false, expired: false };
        linkState.set(up);
        return up;
      }
    }
    return cur;
  };

  const onSet = async (choice: LinkChoice): Promise<{ login: string | null; id?: string | null }> => {
    lastChoice.set(JSON.stringify(choice));
    if (holdSet()) {
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      releaseHold = null;
    }
    if (choice.via === "tailscale") {
      if (tailscaleMissing()) {
        throw new Failed({ kind: "unavailable", message: "Cannot find the ely-tailnet helper binary" });
      }
      if (tailscaleStartFail()) {
        throw new Failed({ kind: "upstream", message: "Tailscale helper failed: exited (1)" });
      }
      const cur = linkState();
      const login = cur.via?.via === "tailscale" ? cur.via.login : "";
      linkState.set({ via: { via: "tailscale", login }, online: false, revoked: false, expired: false });
      return { login: "https://login.tailscale.com/a/test-node" };
    }
    if (choice.code === "22222222") {
      throw new Failed({ kind: "invalid_code", message: "invalid" });
    }
    if (choice.code === "99999999") {
      throw new Failed({ kind: "rate_limited", message: "too many" });
    }
    if (choice.url.includes("down.example")) {
      throw new Failed({ kind: "upstream", message: "connection refused" });
    }
    if (choice.url.includes("flaky.example")) {
      failNextGet = 1;
    }
    pollsUntilOnline = 2;
    linkState.set({ via: { via: "cloudflare", url: choice.url }, online: false, revoked: false, expired: false });
    return { login: null, id: "m_test0001" };
  };

  const onOpenUrl = async (url: string): Promise<{ opened: boolean }> => {
    openedUrl.set(url);
    openCount.set(openCount() + 1);
    if (holdOpen()) {
      holdOpen.set(false);
      await new Promise<void>((done) => (releaseOpen = done));
      return { opened: false };
    }
    return { opened: !failOpenUrl() };
  };

  return (
    <View class="flex-1 bg-background" style={{ minHeight: 0 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2), padding: space(2) }}>
        <View testID="fixture-toggle-online" role="button" onPress={() => online.set(!online())}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Toggle online</Text>
        </View>
        <View testID="fixture-lang-zh" role="button" onPress={() => void prefs.setLanguage("zh-CN")}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>ZH</Text>
        </View>
        <View testID="fixture-lang-en" role="button" onPress={() => void prefs.setLanguage("en")}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>EN</Text>
        </View>
        <View
          testID="fixture-external-relink"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://cli.example.com" }, online: true, revoked: false, expired: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>CLI relink</Text>
        </View>
        <View
          testID="fixture-revoke"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://cli.example.com" }, online: false, revoked: true, expired: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Revoke</Text>
        </View>
        <View
          testID="fixture-reconnecting"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://recover.example.com" }, online: false, revoked: false, expired: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Reconnecting</Text>
        </View>
        <View
          testID="fixture-recover"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://recover.example.com" }, online: true, revoked: false, expired: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Recover</Text>
        </View>
        <View
          testID="fixture-ts-complete"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "tailscale", login: "alice@example.com" }, online: true, revoked: false, expired: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>TS Complete</Text>
        </View>
        <View
          testID="fixture-ts-expire"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "tailscale", login: "alice@example.com" }, online: false, revoked: false, expired: true });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>TS Expire</Text>
        </View>
        <View testID="fixture-ts-missing" role="button" onPress={() => tailscaleMissing.set(!tailscaleMissing())}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>TS Missing</Text>
        </View>
        <View testID="fixture-ts-start-fail" role="button" onPress={() => tailscaleStartFail.set(!tailscaleStartFail())}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>TS Fail</Text>
        </View>
        <View testID="fixture-ts-open-fail" role="button" onPress={() => failOpenUrl.set(!failOpenUrl())}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Open Fail</Text>
        </View>
        <View testID="fixture-hold-set" role="button" onPress={() => holdSet.set(!holdSet())}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Hold Set</Text>
        </View>
        <View testID="fixture-hold-open" role="button" onPress={() => holdOpen.set(true)}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Hold Open</Text>
        </View>
        <View testID="fixture-release-open" role="button" onPress={() => releaseOpen?.()}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Release Open</Text>
        </View>
        <Text testID="fixture-open-count" accessibilityLabel={String(openCount())} style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {`opens:${openCount()}`}
        </Text>
        <View testID="fixture-release-set" role="button" onPress={() => releaseHold?.()}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Release Set</Text>
        </View>
        <View testID="fixture-hold-inapp" role="button" onPress={() => holdInApp.set(!holdInApp())}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Hold InApp</Text>
        </View>
        <View testID="fixture-release-inapp" role="button" onPress={() => releaseInApp?.(true)}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Release InApp</Text>
        </View>
        <Text testID="fixture-linked-count" accessibilityLabel={String(linkedCalls())} style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {`linked:${linkedCalls()}`}
        </Text>
        <Text testID="fixture-last-choice" accessibilityLabel={lastChoice()} style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {lastChoice()}
        </Text>
        <Text testID="fixture-opened-url" accessibilityLabel={openedUrl()} style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {openedUrl()}
        </Text>
      </View>
      <View class="flex-1" style={{ minHeight: 0 }}>
        <SettingsPane
          prefs={prefs}
          machines={() => [{ id: "local", name: "local", online: online() }]}
          tab={() => "connection"}
          connection={() => (
            <ConnectionPage
              online={online}
              onGet={onGet}
              onSet={onSet}
              onOpenUrl={onOpenUrl}
              inAppAuth={async () => {
                if (holdInApp()) {
                  return new Promise<boolean>((resolve) => {
                    releaseInApp = resolve;
                  });
                }
                return webviewMode();
              }}
              renderAuthWebView={(url, onError) => {
                if (!staleWebviewErrorCb) staleWebviewErrorCb = onError;
                webviewErrorCb = onError;
                return (
                  <View testID="tailscale-auth-webview" style={{ flex: 1, padding: space(4), gap: space(3) }}>
                    <Text testID="mock-webview-url">{url}</Text>
                    <View
                      testID="mock-webview-complete"
                      role="button"
                      onPress={() => {
                        pollsUntilOnline = 0;
                        linkState.set({ via: { via: "tailscale", login: "alice@example.com" }, online: true, revoked: false, expired: false });
                      }}
                    >
                      <Text>Approve</Text>
                    </View>
                    <View testID="mock-webview-error" role="button" onPress={() => webviewErrorCb?.("load failed")}>
                      <Text>Fail</Text>
                    </View>
                    <View testID="mock-webview-stale-error" role="button" onPress={() => staleWebviewErrorCb?.("stale load error")}>
                      <Text>Stale Fail</Text>
                    </View>
                  </View>
                );
              }}
              onLinked={() => linkedCalls.set(linkedCalls() + 1)}
              pollMs={25}
            />
          )}
        />
      </View>
    </View>
  );
}

setLocale("en");
mount(() => <Fixture />);
