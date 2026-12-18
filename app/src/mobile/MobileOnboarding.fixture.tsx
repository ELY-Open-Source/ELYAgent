import { cleanup, host, keyboardFrame, mount, safeAreaInsets, signal, Text, View } from "nsh";
import type { BackHandler } from "nsh/mobile";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import { Failed } from "../net/core";
import { MobileOnboarding } from "./MobileOnboarding";

type BackListener = (() => boolean) | ((e: { phase: "start" | "move" | "end" | "cancel"; progress: number }) => void);

function makeBackStub() {
  const pressListeners = new Set<() => boolean>();
  const progressListeners = new Set<(e: { phase: "start" | "move" | "end" | "cancel"; progress: number }) => void>();
  const stub = {
    on(event: "press" | "progress", fn: BackListener) {
      if (event === "press") {
        pressListeners.add(fn as () => boolean);
        return () => pressListeners.delete(fn as () => boolean);
      }
      progressListeners.add(fn as (e: { phase: "start" | "move" | "end" | "cancel"; progress: number }) => void);
      return () => progressListeners.delete(fn as (e: { phase: "start" | "move" | "end" | "cancel"; progress: number }) => void);
    },
  } as unknown as typeof BackHandler;

  return {
    stub,
    press: () => {
      let handled = false;
      for (const fn of pressListeners) {
        if (fn()) handled = true;
      }
      return handled;
    },
    progress: (phase: "start" | "move" | "end" | "cancel", progress: number) => {
      for (const fn of progressListeners) fn({ phase, progress });
    },
  };
}

function Fixture() {
  const mode = signal<"normal" | "ts-instant" | "slow-save">("normal");
  const link = signal<Link>({ via: null, online: false, revoked: false, expired: false });
  const failStorageOnGet = signal(false);
  const revealing = signal(false);
  const done = signal(false);
  const linkedCount = signal(0);
  const backHandled = signal<string>("none");
  const lastChoice = signal<string>("none");
  const pings = signal(0);
  const kbOverride = signal<number | null>(null);
  const motionLine = signal("");
  const insets = safeAreaInsets();

  let resolveSlow: (() => void) | null = null;
  let webviewErrorCb: ((detail: string) => void) | null = null;
  let readMotion: (() => Promise<{ detailX: number; detailShown: number; chooseOpacity: number; exitX: number; exitShown: number; exitCover: number }>) | null = null;
  const back = makeBackStub();

  cleanup(host.on("keyboard", (h) => kbOverride.set(typeof h === "number" ? h : null)));
  cleanup(
    host.on("read-motion", (seq) => {
      if (!readMotion) return;
      void readMotion().then((vals) => motionLine.set(`motion:${seq}:${JSON.stringify(vals)}`));
    }),
  );
  cleanup(
    host.on("ts-online", () => {
      link.set({ via: { via: "tailscale", login: "alice@example.com" }, online: true, revoked: false, expired: false });
    }),
  );
  cleanup(
    host.on("storage-fail", (flag) => {
      failStorageOnGet.set(Boolean(flag));
    }),
  );

  const kb = () => kbOverride() ?? keyboardFrame().height;

  const onGet = async (): Promise<Link> => {
    const cur = link();
    if (failStorageOnGet() && cur.via?.via === "tailscale" && cur.online) {
      throw new Failed({ kind: "io", message: "save mobile link failed: disk full" });
    }
    return cur;
  };

  const onSet = async (choice: LinkChoice): Promise<{ login: string | null; id?: string | null }> => {
    lastChoice.set(choice.via);
    if (mode() === "slow-save") {
      await new Promise<void>((r) => {
        resolveSlow = r;
      });
    }
    if (choice.via === "cloudflare") {
      if (choice.code === "BD222222") {
        throw new Failed({ kind: "invalid_code", message: "invalid_code" });
      }
      link.set({ via: { via: "cloudflare", url: choice.url }, online: true, revoked: false, expired: false });
      return { login: null, id: "dev-1" };
    }
    if (mode() === "ts-instant") {
      link.set({ via: { via: "tailscale", login: "alice@example.com" }, online: true, revoked: false, expired: false });
      return { login: null };
    }
    link.set({ via: { via: "tailscale", login: "" }, online: false, revoked: false, expired: false });
    return { login: "https://login.tailscale.com/a/onboarding-1" };
  };

  return (
    <View class="flex-1 bg-background" style={{ position: "relative" }}>
      <View
        testID="fixture-main"
        class="flex-1 bg-background"
        accessibilityElementsHidden={!done()}
        importantForAccessibility={!done() ? "no-hide-descendants" : "auto"}
        style={{
          paddingTop: Math.max(0, insets().top) + 12,
          paddingLeft: 16,
          paddingRight: 16,
          paddingBottom: Math.max(0, insets().bottom) + 12,
          gap: 8,
          pointerEvents: done() ? "auto" : "none",
        }}
      >
        <Text testID="st-revealing">{`revealing=${revealing()}`}</Text>
        <Text testID="st-done">{`done=${done()}`}</Text>
        <Text testID="st-linked">{`linked=${linkedCount()}`}</Text>
        <Text testID="st-choice">{`choice=${lastChoice()}`}</Text>
        <Text testID="st-back">{`back=${backHandled()}`}</Text>
        <Text testID="st-pings">{`pings=${pings()}`}</Text>
        <Text testID="st-motion">{motionLine()}</Text>
        <View testID="fixture-main-ping" role="button" focusable onPress={() => pings.set(pings() + 1)} style={{ padding: 12 }}>
          <Text>Ping main</Text>
        </View>
      </View>

      {!done() ? (
        <MobileOnboarding
          onGet={onGet}
          onSet={onSet}
          onLinked={() => linkedCount.set(linkedCount() + 1)}
          onRevealing={() => revealing.set(true)}
          onDone={() => done.set(true)}
          inAppAuth={async () => true}
          onOpenUrl={async () => ({ opened: true })}
          renderAuthWebView={(url, onError) => {
            webviewErrorCb = onError;
            return (
              <View testID="mock-onboarding-webview" style={{ padding: 16, gap: 8 }}>
                <Text testID="mock-webview-url">{url}</Text>
                <View
                  testID="mock-webview-complete"
                  role="button"
                  focusable
                  onPress={() => {
                    link.set({ via: { via: "tailscale", login: "alice@example.com" }, online: true, revoked: false, expired: false });
                  }}
                >
                  <Text>Finish login</Text>
                </View>
                <View
                  testID="mock-webview-back"
                  role="button"
                  focusable
                  onPress={() => {
                    backHandled.set(String(back.press()));
                  }}
                >
                  <Text>Back inside webview</Text>
                </View>
                <View testID="mock-webview-fail" role="button" focusable onPress={() => webviewErrorCb?.("net_err")}>
                  <Text>Fail webview</Text>
                </View>
              </View>
            );
          }}
          pollMs={40}
          back={back.stub}
          keyboardHeight={kb}
          onDebugMotion={(reader) => (readMotion = reader)}
        />
      ) : null}

      <View
        testID="fixture-controls"
        style={{
          position: "absolute",
          right: 4,
          bottom: 4,
          zIndex: 100,
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 4,
        }}
      >
        <View testID="ctl-mode-instant" role="button" onPress={() => mode.set("ts-instant")}>
          <Text>I</Text>
        </View>
        <View testID="ctl-mode-slow" role="button" onPress={() => mode.set("slow-save")}>
          <Text>S</Text>
        </View>
        <View
          testID="ctl-resolve-slow"
          role="button"
          onPress={() => {
            const fn = resolveSlow;
            resolveSlow = null;
            fn?.();
          }}
        >
          <Text>R</Text>
        </View>
        <View
          testID="ctl-back-press"
          role="button"
          onPress={() => {
            backHandled.set(String(back.press()));
          }}
        >
          <Text>B</Text>
        </View>
        <View
          testID="ctl-predictive-start"
          role="button"
          onPress={() => {
            back.progress("start", 0.1);
            back.progress("move", 0.55);
          }}
        >
          <Text>P</Text>
        </View>
        <View
          testID="ctl-predictive-end"
          role="button"
          onPress={() => {
            back.progress("end", 1);
            backHandled.set(String(back.press()));
          }}
        >
          <Text>E</Text>
        </View>
        <View
          testID="ctl-ts-online"
          role="button"
          onPress={() => {
            link.set({ via: { via: "tailscale", login: "alice@example.com" }, online: true, revoked: false, expired: false });
          }}
        >
          <Text>O</Text>
        </View>
      </View>
    </View>
  );
}

mount(() => <Fixture />);
