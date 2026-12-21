import {
  cleanup,
  computed,
  effect,
  openUrl,
  Overlay,
  platform,
  safeAreaInsets,
  signal,
  Text,
  View,
  WebView,
  type JSX,
} from "nsh";
import { t } from "nsh/i18n";
import { Failed } from "../net/core";
import type { DeployState } from "../protocol/DeployState";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import { IconButton, StatusDot } from "../ui/kit";
import { Shimmer } from "../ui/running";
import { row, space, type } from "../ui/tokens";
import { classifyLinkError, normalizeHubUrl, normalizePairingCode, type LinkErrorDisplay } from "./connection";
import { ActionKey, hairline, InlineInput, SegmentedPill, SettingsGroup } from "./controls";

const LINK_POLL_MS = 2000;
const LINK_IDLE_POLL_MS = 4000;
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const FIELD_GAP = platform.desktop ? space(3) : space(4);

type Method = "cloudflare" | "tailscale";
const MINUTE_MS = 60_000;

/** A deploy Core runs for this computer; Core holds its step and outcome, so they outlive this page and its connection. */
export type DeployControl = {
  start: () => void;
  cancel: () => Promise<void>;
  state: () => DeployState | null;
  starting: () => boolean;
  refused: () => string | null;
};

function formatLinkError(err: LinkErrorDisplay): string {
  return err.raw ? `${t(err.key)}: ${err.raw}` : t(err.key);
}

export type ConnectionPageProps = {
  online: () => boolean;
  onGet: () => Promise<Link>;
  onSet: (choice: LinkChoice) => Promise<{ login: string | null; id?: string | null }>;
  onLinked: () => void;
  /** Optional hook receiving every polled Link snapshot so App stays in sync on expiry. */
  onStatus?: (link: Link) => void;
  /** Override URL opener for external Tailscale sign-in (defaults to NSH `openUrl`). */
  onOpenUrl?: (url: string) => Promise<{ opened: boolean }>;
  /** Override whether phone in-app WebView sign-in is available (defaults to `WebView.available()` on mobile). */
  inAppAuth?: () => Promise<boolean>;
  /** Optional custom in-app WebView renderer for headless tests. */
  renderAuthWebView?: (url: string, onError: (detail: string) => void) => JSX.Element;
  /** Lock to a single connection method and hide the method switcher (used by mobile first-launch step 2). */
  fixedMethod?: Method;
  /** Invoked when pairing or Tailscale sign-in completes so first-launch can transition into the main workspace. */
  onComplete?: () => void;
  /** Reports whether a pairing or sign-in request is currently in flight. */
  onSavingChange?: (saving: boolean) => void;
  /** Reports whether the full-screen in-app Tailscale auth WebView overlay is open. */
  onAuthOverlayChange?: (open: boolean) => void;
  /** Suppresses submissions while a containing mobile layer is dragging or closing. */
  suppressSubmit?: () => boolean;
  /** Override poll interval for live status sync (tests use a short interval). */
  pollMs?: number;
  /** Deploys the bundled hub from this computer and pairs it; given only where Core can run wrangler. */
  deploy?: DeployControl;
};

/** Settings -> Connection page: liquid Cloudflare / Tailscale selector, single-layer form group, and live status. */
export function ConnectionPage(props: ConnectionPageProps) {
  const link = signal<Link | null>(null);
  const method = signal<Method>(props.fixedMethod ?? "cloudflare");
  const loading = signal(false);
  const saving = signal(false);
  const loadError = signal<LinkErrorDisplay | null>(null);
  const submitError = signal<LinkErrorDisplay | null>(null);
  const urlInput = signal("");
  const codeInput = signal("");
  const pendingAuthUrl = signal<string | null>(null);
  const cancelFailed = signal<{ started: number; reason: string } | null>(null);
  const now = signal(Date.now());
  const inAppAuth = signal<{ url: string; seq: number } | null>(null);
  const insets = safeAreaInsets();

  let urlDirty = false;
  let methodDirty = false;
  let gen = 0;
  let loadSeq = 0;
  let openSeq = 0;
  let webviewFailed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let wasOnline: boolean | null = null;
  const codeTimer = props.deploy ? setInterval(() => now.set(Date.now()), 1000) : null;
  const deployState = () => props.deploy?.state() ?? null;
  const deploying = computed(() => Boolean(props.deploy && (props.deploy.starting() || deployState()?.state === "running")));
  const busy = () => saving() || deploying();

  effect(() => {
    props.onSavingChange?.(saving());
  });

  effect(() => {
    props.onAuthOverlayChange?.(inAppAuth() !== null);
  });

  const closeInAppAuth = () => {
    ++openSeq;
    inAppAuth.set(null);
  };

  const handleWebViewError = (activeGen: number, seq: number, detail: string) => {
    console.error(`settings.connection: in-app auth webview failed: ${detail}`);
    if (activeGen !== gen || seq !== openSeq || method() !== "tailscale" || inAppAuth()?.seq !== seq) return;
    webviewFailed = true;
    inAppAuth.set(null);
    submitError.set({ key: "connection.error.open_url", raw: null });
  };

  const clearPoll = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const schedulePoll = (currentGen: number, cur: Link | null) => {
    clearPoll();
    const fast = Boolean(pendingAuthUrl()) || Boolean(cur?.via && !cur.online && !cur.revoked && !cur.expired);
    const delay = props.pollMs ?? (fast ? LINK_POLL_MS : LINK_IDLE_POLL_MS);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (currentGen === gen && props.online() && !saving()) void fetchLink(false);
    }, delay);
  };

  const linkSnapshotKey = (cur: Link | null) => {
    if (!cur?.via) return "none";
    const id = cur.via.via === "cloudflare" ? cur.via.url : cur.via.login;
    return `${cur.via.via}:${id}:${cur.online}:${cur.revoked}:${cur.expired}`;
  };

  const fetchLink = async (showLoading: boolean) => {
    if (!props.online()) return;
    const currentGen = gen;
    const seq = ++loadSeq;
    if (showLoading) loading.set(true);
    try {
      const next = await props.onGet();
      if (currentGen !== gen || seq !== loadSeq) return;
      const prev = link();
      link.set(next);
      loadError.set(null);
      props.onStatus?.(next);
      if (!props.fixedMethod && !methodDirty && next.via && method() !== next.via.via) {
        method.set(next.via.via);
      }
      if (!urlDirty && next.via?.via === "cloudflare") {
        urlInput.set(next.via.url);
      }
      const tailscaleReady = next.via?.via === "tailscale" && next.online && !next.expired;
      if (tailscaleReady) {
        pendingAuthUrl.set(null);
        closeInAppAuth();
        webviewFailed = false;
        if (submitError()?.key === "connection.error.open_url") submitError.set(null);
      } else if (next.via?.via !== "tailscale") {
        pendingAuthUrl.set(null);
        closeInAppAuth();
        webviewFailed = false;
        if (submitError()?.key === "connection.error.open_url") submitError.set(null);
      }
      const changed = prev ? linkSnapshotKey(prev) !== linkSnapshotKey(next) : next.online || next.expired;
      if (changed) props.onLinked();
      if (tailscaleReady && method() === "tailscale" && props.onComplete) {
        props.onComplete();
        return;
      }
      schedulePoll(currentGen, next);
    } catch (e) {
      console.error(`settings.connection: link.get failed: ${e}`);
      if (currentGen !== gen || seq !== loadSeq) return;
      if (e instanceof Failed && e.failure.kind === "io") closeInAppAuth();
      loadError.set(classifyLinkError(e, method()));
      schedulePoll(currentGen, link());
    } finally {
      if (currentGen === gen && seq === loadSeq) loading.set(false);
    }
  };

  let seenDeploy: string | null = null;
  effect(() => {
    const state = deployState();
    const key = state ? `${state.started} ${state.state}` : null;
    if (key === seenDeploy) return;
    seenDeploy = key;
    if (!state || props.fixedMethod) return;
    now.set(Date.now());
    methodDirty = true;
    method.set("cloudflare");
    if (state.state !== "done") return;
    urlDirty = false;
    urlInput.set(state.url);
    codeInput.set("");
    void fetchLink(false);
  });

  effect(() => {
    const isOnline = props.online();
    if (isOnline === wasOnline) return;
    wasOnline = isOnline;
    ++gen;
    ++loadSeq;
    clearPoll();
    if (!isOnline) {
      loading.set(false);
      saving.set(false);
      loadError.set(null);
      submitError.set(null);
      pendingAuthUrl.set(null);
      closeInAppAuth();
      webviewFailed = false;
      return;
    }
    void fetchLink(true);
  });

  cleanup(() => {
    ++gen;
    ++loadSeq;
    ++openSeq;
    clearPoll();
    if (codeTimer !== null) clearInterval(codeTimer);
    props.onSavingChange?.(false);
    props.onAuthOverlayChange?.(false);
  });

  const selectMethod = (next: Method) => {
    if (props.fixedMethod || busy() || method() === next) return;
    methodDirty = true;
    closeInAppAuth();
    webviewFailed = false;
    method.set(next);
    submitError.set(null);
  };

  const openBrowser = async (url: string, currentGen: number, seq: number) => {
    const opener = props.onOpenUrl ?? openUrl;
    try {
      const res = await opener(url);
      if (currentGen === gen && seq === openSeq && method() === "tailscale" && pendingAuthUrl() === url && !res.opened) {
        console.error("settings.connection: openUrl returned opened=false");
        submitError.set({ key: "connection.error.open_url", raw: null });
      }
    } catch (e) {
      console.error(`settings.connection: openUrl failed: ${e}`);
      if (currentGen === gen && seq === openSeq && method() === "tailscale" && pendingAuthUrl() === url) {
        submitError.set({ key: "connection.error.open_url", raw: null });
      }
    }
  };

  const launchAuthPage = async (url: string, currentGen: number, forceExternal = false) => {
    const seq = ++openSeq;
    if (!forceExternal && !webviewFailed) {
      let canInApp = false;
      try {
        canInApp = props.inAppAuth ? await props.inAppAuth() : !platform.desktop ? await WebView.available() : false;
      } catch (e) {
        console.warn(`settings.connection: WebView.available failed: ${e}`);
      }
      if (currentGen !== gen || seq !== openSeq || method() !== "tailscale" || pendingAuthUrl() !== url) return;
      if (canInApp) {
        inAppAuth.set({ url, seq });
        return;
      }
    }
    void openBrowser(url, currentGen, seq);
  };

  const submitCloudflare = async () => {
    if (!props.online() || busy() || props.suppressSubmit?.()) return;
    const url = normalizeHubUrl(urlInput());
    if (!url) {
      submitError.set({ key: "connection.error.url", raw: null });
      return;
    }
    const code = normalizePairingCode(codeInput());
    if (!code) {
      submitError.set({ key: "connection.error.code", raw: null });
      return;
    }
    const currentGen = gen;
    ++loadSeq;
    ++openSeq;
    clearPoll();
    saving.set(true);
    submitError.set(null);
    inAppAuth.set(null);
    webviewFailed = false;
    let ok = false;
    try {
      await props.onSet({ via: "cloudflare", url, code });
      if (currentGen !== gen) return;
      urlDirty = false;
      methodDirty = false;
      pendingAuthUrl.set(null);
      closeInAppAuth();
      webviewFailed = false;
      urlInput.set(url);
      codeInput.set("");
      const next: Link = { via: { via: "cloudflare", url }, online: false, revoked: false, expired: false };
      link.set(next);
      props.onStatus?.(next);
      props.onLinked();
      props.onComplete?.();
      ok = true;
    } catch (e) {
      console.error(`settings.connection: link.set(cloudflare) failed: ${e}`);
      if (currentGen === gen) submitError.set(classifyLinkError(e, "cloudflare"));
    } finally {
      if (currentGen === gen) {
        saving.set(false);
        if (!ok && props.online() && pollTimer === null) schedulePoll(currentGen, link());
      }
    }
    if (ok && currentGen === gen && !props.onComplete) void fetchLink(false);
  };

  const deploy = () => {
    if (!props.deploy || !props.online() || busy() || props.suppressSubmit?.()) return;
    submitError.set(null);
    props.deploy.start();
  };

  const cancelDeploy = () => {
    if (!props.deploy) return;
    const running = deployState();
    props.deploy.cancel().catch((e: unknown) => {
      console.error(`settings.connection: link.deploy.cancel failed: ${e}`);
      if (e instanceof Failed && running?.state === "running") cancelFailed.set({ started: running.started, reason: e.failure.message });
    });
  };

  const deployError = () => {
    const state = deployState();
    const failed = props.deploy?.refused() ?? (state?.state === "failed" ? state.message : null);
    const stuck = cancelFailed();
    const reason = stuck && state?.state === "running" && state.started === stuck.started ? stuck.reason : failed;
    return reason ? t("connection.deploy.failed", { reason }) : null;
  };

  const phoneCode = computed(() => {
    const done = deployState();
    const via = link()?.via;
    if (done?.state !== "done" || deploying() || via?.via !== "cloudflare" || via.url !== done.url || now() >= done.expires) return null;
    return done;
  });

  const stepLabel = () => {
    const state = deployState();
    switch (state?.state === "running" ? state.step : "deploy") {
      case "login":
        return t("connection.deploy.step.login");
      case "secret":
        return t("connection.deploy.step.secret");
      case "pair":
        return t("connection.deploy.step.pair");
      default:
        return t("connection.deploy.step.deploy");
    }
  };

  const signInTailscale = async () => {
    if (!props.online() || busy() || props.suppressSubmit?.()) return;
    const currentGen = gen;
    ++loadSeq;
    ++openSeq;
    clearPoll();
    saving.set(true);
    submitError.set(null);
    inAppAuth.set(null);
    webviewFailed = false;
    let ok = false;
    let loginUrl: string | null = null;
    try {
      const reply = await props.onSet({ via: "tailscale" });
      if (currentGen !== gen) return;
      methodDirty = false;
      loginUrl = reply.login && reply.login.trim().length > 0 ? reply.login.trim() : null;
      pendingAuthUrl.set(loginUrl);
      const curVia = link()?.via;
      const prevLogin = curVia?.via === "tailscale" ? curVia.login : "";
      const next: Link = { via: { via: "tailscale", login: prevLogin }, online: loginUrl === null, revoked: false, expired: false };
      link.set(next);
      props.onStatus?.(next);
      props.onLinked();
      if (loginUrl === null) props.onComplete?.();
      ok = true;
    } catch (e) {
      console.error(`settings.connection: link.set(tailscale) failed: ${e}`);
      if (currentGen === gen) submitError.set(classifyLinkError(e, "tailscale"));
    } finally {
      if (currentGen === gen) {
        saving.set(false);
        if (!ok && props.online() && pollTimer === null) schedulePoll(currentGen, link());
      }
    }
    if (ok && currentGen === gen) {
      if (loginUrl) {
        void launchAuthPage(loginUrl, currentGen);
        void fetchLink(false);
      } else if (!props.onComplete) {
        void fetchLink(false);
      }
    }
  };

  const isOnline = computed(() => props.online());
  const isCloudflare = computed(() => method() === "cloudflare");
  const error = () => submitError() ?? loadError();
  const canDeploy = computed(() => Boolean(props.deploy) && !props.fixedMethod);

  const statusVariant = (): "online" | "busy" | "offline" => {
    const cur = link();
    const shown = method();
    if (!cur?.via || cur.via.via !== shown) return "offline";
    if (cur.via.via === "cloudflare") {
      if (cur.revoked) return "offline";
      return cur.online ? "online" : "busy";
    }
    if (cur.online && !cur.expired) return "online";
    if (pendingAuthUrl()) return "busy";
    return cur.expired ? "offline" : "busy";
  };

  const statusKey = () => {
    const cur = link();
    const shown = method();
    if (!cur?.via || cur.via.via !== shown) return "connection.status.unlinked";
    if (cur.via.via === "cloudflare") {
      if (cur.revoked) return "connection.status.unlinked";
      return cur.online ? "connection.status.online" : "connection.status.offline";
    }
    if (cur.online && !cur.expired) return "connection.status.online";
    if (pendingAuthUrl()) return "connection.status.awaiting_login";
    return cur.expired ? "connection.status.expired" : "connection.status.offline";
  };

  const linkedUrl = computed(() => {
    const cur = link();
    return cur?.via?.via === "cloudflare" && !cur.revoked ? cur.via.url : null;
  });
  const showLinkedUrl = computed(() => !props.fixedMethod && linkedUrl() !== null);

  const tailscaleLogin = computed(() => {
    const cur = link();
    return cur?.via?.via === "tailscale" && cur.via.login ? cur.via.login : null;
  });
  const hasTailscaleLogin = computed(() => tailscaleLogin() !== null);

  const tailscaleExpired = computed(() => {
    const cur = link();
    return Boolean(cur?.via?.via === "tailscale" && cur.expired);
  });
  const hasPendingUrl = computed(() => pendingAuthUrl() !== null);
  const showFixedStatus = computed(() => Boolean(props.fixedMethod && (link()?.via?.via === props.fixedMethod || pendingAuthUrl())));
  const showLoadingDot = computed(() => loading() && !link());
  const hasLink = computed(() => link() !== null);

  const methodOptions = [
    {
      id: "cloudflare" as const,
      testID: "connection-method-cloudflare",
      label: () => t("connection.cloudflare"),
      disabled: () => busy() && method() !== "cloudflare",
    },
    {
      id: "tailscale" as const,
      testID: "connection-method-tailscale",
      label: () => t("connection.tailscale"),
      disabled: () => busy() && method() !== "tailscale",
    },
  ] as const;

  return (
    <View testID="settings-connection-root" style={{ gap: SECTION_GAP }}>
      {!isOnline() ? (
        <View testID="connection-offline" style={{ paddingVertical: space(2) }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight }}>
            {t("connection.offline")}
          </Text>
        </View>
      ) : (
        <View testID="settings-connection" style={{ gap: SECTION_GAP, width: "100%" }}>
          {!props.fixedMethod ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space(3) }}>
              <SegmentedPill
                indicatorTestID="connection-method-indicator"
                items={methodOptions}
                value={method}
                onChange={selectMethod}
              />
              {showLoadingDot() ? (
                <StatusDot testID="connection-loading" label={t("connection.loading")} variant="busy" size="small" />
              ) : hasLink() ? (
                <StatusDot testID="connection-status" label={t(statusKey())} variant={statusVariant()} size="small" />
              ) : null}
            </View>
          ) : showFixedStatus() ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
              <StatusDot testID="connection-status" label={t(statusKey())} variant={statusVariant()} size="small" />
            </View>
          ) : null}

          {isCloudflare() ? (
            <SettingsGroup>
              {canDeploy() ? (
                <View testID="connection-deploy-row" style={{ padding: space(4), gap: FIELD_GAP }}>
                  {deploying() ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
                      <Shimmer testID="connection-deploy-step">
                        <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight, numberOfLines: 1 }}>
                          {stepLabel()}
                        </Text>
                      </Shimmer>
                      <ActionKey testID="connection-deploy-cancel" label={t("connection.deploy.cancel")} variant="subtle" onPress={cancelDeploy} />
                    </View>
                  ) : (
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-start" }}>
                      <ActionKey
                        testID="connection-deploy"
                        label={t("connection.deploy")}
                        variant="primary"
                        disabled={busy() || !props.online()}
                        onPress={() => void deploy()}
                      />
                    </View>
                  )}
                  {phoneCode() ? (
                    <View testID="connection-phone-code" style={{ gap: space(1) }}>
                      <Text class="text-muted-foreground" style={{ fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
                        {t("connection.deploy.code")}
                      </Text>
                      <View selectable>
                        <Text
                          testID="connection-phone-code-value"
                          class="text-foreground font-mono"
                          style={{ fontSize: type.title.size * 1.5, lineHeight: type.title.line * 1.5, fontWeight: "700", letterSpacing: 2 }}
                        >
                          {phoneCode()!.code}
                        </Text>
                      </View>
                      <Text testID="connection-phone-code-expires" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
                        {t("connection.deploy.expires", { minutes: Math.max(1, Math.ceil((phoneCode()!.expires - now()) / MINUTE_MS)) })}
                      </Text>
                    </View>
                  ) : null}
                  {deployError() ? (
                    <Text
                      testID="connection-deploy-error"
                      role="alert"
                      class="text-destructive"
                      style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
                    >
                      {deployError()!}
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {showLinkedUrl() ? (
                <View>
                  <View style={{ paddingHorizontal: space(4), paddingVertical: space(3) }}>
                    <Text
                      testID="connection-linked-url"
                      class="text-muted-foreground font-mono"
                      style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight, numberOfLines: 1 }}
                    >
                      {linkedUrl()!}
                    </Text>
                  </View>
                </View>
              ) : null}
              <View style={{ padding: space(4), gap: FIELD_GAP }}>
                <View style={{ gap: space(1) }}>
                  <Text
                    class="text-muted-foreground"
                    style={{ fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}
                  >
                    {t("connection.url")}
                  </Text>
                  <InlineInput
                    testID="connection-url"
                    mono
                    accessibilityLabel={t("connection.url")}
                    placeholder={t("connection.url.placeholder")}
                    value={urlInput}
                    disabled={busy()}
                    onChange={(v) => {
                      urlDirty = true;
                      urlInput.set(v);
                      if (submitError() !== null) submitError.set(null);
                    }}
                    onSubmit={() => void submitCloudflare()}
                  />
                </View>
                <View style={{ gap: space(1) }}>
                  <Text
                    class="text-muted-foreground"
                    style={{ fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}
                  >
                    {t("connection.code")}
                  </Text>
                  <InlineInput
                    testID="connection-code"
                    mono
                    accessibilityLabel={t("connection.code")}
                    placeholder={t("connection.code.placeholder")}
                    value={codeInput}
                    disabled={busy()}
                    onChange={(v) => {
                      codeInput.set(v);
                      if (submitError() !== null) submitError.set(null);
                    }}
                    onSubmit={() => void submitCloudflare()}
                  />
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingTop: space(1) }}>
                  <ActionKey
                    testID="connection-submit"
                    label={t(saving() ? "connection.connecting" : "connection.connect")}
                    variant={canDeploy() ? "subtle" : "primary"}
                    disabled={busy() || !props.online()}
                    onPress={() => void submitCloudflare()}
                  />
                </View>
              </View>
            </SettingsGroup>
          ) : (
            <SettingsGroup>
              {hasTailscaleLogin() ? (
                <View>
                  <View style={{ paddingHorizontal: space(4), paddingVertical: space(3) }}>
                    <Text
                      testID="connection-tailscale-account"
                      class="text-foreground font-mono"
                      style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}
                    >
                      {tailscaleLogin()!}
                    </Text>
                  </View>
                </View>
              ) : null}
              <View style={{ padding: space(4), gap: FIELD_GAP }}>
                {tailscaleExpired() ? (
                  <Text
                    testID="connection-tailscale-expired"
                    role="alert"
                    class="text-destructive"
                    style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                  >
                    {t("connection.tailscale.expired")}
                  </Text>
                ) : null}
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>
                  <ActionKey
                    testID="connection-tailscale-signin"
                    label={t(
                      saving()
                        ? "connection.tailscale.signing_in"
                        : tailscaleExpired()
                          ? "connection.tailscale.resignin"
                          : "connection.tailscale.signin",
                    )}
                    variant={link()?.via?.via === "tailscale" && link()?.online && !tailscaleExpired() ? "subtle" : "primary"}
                    disabled={busy() || !props.online()}
                    onPress={() => void signInTailscale()}
                  />
                  {hasPendingUrl() ? (
                    <ActionKey
                      testID="connection-tailscale-open"
                      label={t("connection.tailscale.open_link")}
                      variant="subtle"
                      disabled={busy() || !props.online()}
                      onPress={() => {
                        if (props.suppressSubmit?.()) return;
                        const url = pendingAuthUrl();
                        if (url) {
                          submitError.set(null);
                          void launchAuthPage(url, gen, webviewFailed);
                        }
                      }}
                    />
                  ) : null}
                </View>
                {hasPendingUrl() ? (
                  <View selectable>
                    <Text
                      testID="connection-tailscale-url"
                      class="text-muted-foreground font-mono"
                      style={{ fontSize: type.small.size, lineHeight: type.small.line, numberOfLines: 2 }}
                    >
                      {pendingAuthUrl()!}
                    </Text>
                  </View>
                ) : null}
              </View>
            </SettingsGroup>
          )}

          {error() ? (
            <Text
              testID="connection-error"
              role="alert"
              class="text-destructive"
              style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
            >
              {formatLinkError(error()!)}
            </Text>
          ) : null}
        </View>
      )}
      {(() => {
        const active = inAppAuth();
        if (!active) return null;
        const { url, seq } = active;
        const activeGen = gen;
        return (
          <Overlay
            onCancel={closeInAppAuth}
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
          >
            <View
              testID="tailscale-auth-sheet"
              class="flex-1 bg-background"
              style={{
                paddingTop: Math.max(0, insets().top),
                paddingLeft: Math.max(0, insets().left),
                paddingRight: Math.max(0, insets().right),
                paddingBottom: Math.max(0, insets().bottom),
              }}
            >
              <View
                testID="tailscale-auth-bar"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space(2),
                  paddingHorizontal: space(4),
                  paddingVertical: space(2),
                  minHeight: row.control + space(4),
                  borderBottomWidth: 1,
                  borderBottomColor: hairline(),
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flex: 1, minWidth: 0 }}>
                  <IconButton
                    testID="tailscale-auth-close"
                    glyph="close"
                    label={t("panel.close")}
                    variant="quiet"
                    size="small"
                    onPress={closeInAppAuth}
                  />
                  <Text
                    class="text-foreground"
                    style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}
                  >
                    {t("connection.tailscale")}
                  </Text>
                </View>
                <ActionKey
                  testID="tailscale-auth-external"
                  label={t("connection.tailscale.open_link")}
                  variant="subtle"
                  onPress={() => {
                    closeInAppAuth();
                    void launchAuthPage(url, gen, true);
                  }}
                />
              </View>
              <View class="flex-1" style={{ minHeight: 0 }}>
                {props.renderAuthWebView ? (
                  props.renderAuthWebView(url, (detail) => handleWebViewError(activeGen, seq, detail))
                ) : (
                  <WebView
                    testID="tailscale-auth-webview"
                    src={url}
                    style={{ flex: 1 }}
                    onError={(e) => handleWebViewError(activeGen, seq, e.message ?? e.code ?? "error")}
                  />
                )}
              </View>
            </View>
          </Overlay>
        );
      })()}
    </View>
  );
}
