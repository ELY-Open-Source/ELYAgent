import { Themes } from "ely/ui";
import { locale, mount, signal, Text, View } from "nsh";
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
  const linkState = signal<Link>({ via: null, online: false, revoked: false });
  const linkedCalls = signal(0);
  const lastChoice = signal("");
  let pollsUntilOnline = 0;
  let failNextGet = 0;

  const onGet = async (): Promise<Link> => {
    if (failNextGet > 0) {
      failNextGet -= 1;
      throw new Failed({ kind: "upstream", message: "transient get error" });
    }
    const cur = linkState();
    if (cur.via && !cur.online && !cur.revoked && pollsUntilOnline > 0) {
      pollsUntilOnline -= 1;
      if (pollsUntilOnline === 0) {
        const up: Link = { via: cur.via, online: true, revoked: false };
        linkState.set(up);
        return up;
      }
    }
    return cur;
  };

  const onSet = async (choice: LinkChoice): Promise<{ login: string | null; id?: string | null }> => {
    lastChoice.set(JSON.stringify(choice));
    if (choice.via !== "cloudflare") {
      throw new Failed({ kind: "unavailable", message: "tailscale unavailable" });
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
    linkState.set({ via: { via: "cloudflare", url: choice.url }, online: false, revoked: false });
    return { login: null, id: "m_test0001" };
  };

  return (
    <View class="flex-1 bg-background" style={{ minHeight: 0 }}>
      <View style={{ flexDirection: "row", gap: space(2), padding: space(2) }}>
        <View testID="fixture-toggle-online" role="button" onPress={() => online.set(!online())}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Toggle online</Text>
        </View>
        <View testID="fixture-lang-zh" role="button" onPress={() => void prefs.setLanguage("zh-CN")}>
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>ZH</Text>
        </View>
        <View
          testID="fixture-external-relink"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://cli.example.com" }, online: true, revoked: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>CLI relink</Text>
        </View>
        <View
          testID="fixture-revoke"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://cli.example.com" }, online: false, revoked: true });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Revoke</Text>
        </View>
        <View
          testID="fixture-reconnecting"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://recover.example.com" }, online: false, revoked: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Reconnecting</Text>
        </View>
        <View
          testID="fixture-recover"
          role="button"
          onPress={() => {
            pollsUntilOnline = 0;
            linkState.set({ via: { via: "cloudflare", url: "https://recover.example.com" }, online: true, revoked: false });
          }}
        >
          <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>Recover</Text>
        </View>
        <Text testID="fixture-linked-count" accessibilityLabel={String(linkedCalls())} style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {`linked:${linkedCalls()}`}
        </Text>
        <Text testID="fixture-last-choice" accessibilityLabel={lastChoice()} style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {lastChoice()}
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
