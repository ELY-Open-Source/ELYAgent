import { cleanup, effect, openUrl, platform, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import { Button, StatusDot, TextField } from "../ui/kit";
import { dim, row, space, type } from "../ui/tokens";
import { classifyLinkError, normalizeHubUrl, normalizePairingCode, type LinkErrorDisplay } from "./connection";

const LINK_POLL_MS = 2000;
const LINK_IDLE_POLL_MS = 4000;
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const FIELD_GAP = platform.desktop ? space(3) : space(4);

type Method = "cloudflare" | "tailscale";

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
  /** Override URL opener for Tailscale sign-in (defaults to NSH `openUrl`). */
  onOpenUrl?: (url: string) => Promise<{ opened: boolean }>;
  /** Override poll interval for live status sync (tests use a short interval). */
  pollMs?: number;
};

/** Settings -> Connection page: two-choice Cloudflare pairing or Tailscale sign-in with live status and expiry notice. */
export function ConnectionPage(props: ConnectionPageProps) {
  const link = signal<Link | null>(null);
  const method = signal<Method>("cloudflare");
  const loading = signal(false);
  const saving = signal(false);
  const loadError = signal<LinkErrorDisplay | null>(null);
  const submitError = signal<LinkErrorDisplay | null>(null);
  const urlInput = signal("");
  const codeInput = signal("");
  const pendingAuthUrl = signal<string | null>(null);

  let urlDirty = false;
  let methodDirty = false;
  let gen = 0;
  let loadSeq = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let wasOnline: boolean | null = null;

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
      if (!methodDirty && next.via) {
        method.set(next.via.via);
      }
      if (!urlDirty && next.via?.via === "cloudflare") {
        urlInput.set(next.via.url);
      }
      if (next.via?.via === "tailscale" && next.online && !next.expired) {
        pendingAuthUrl.set(null);
        if (submitError()?.key === "connection.error.open_url") submitError.set(null);
      } else if (next.via?.via !== "tailscale") {
        pendingAuthUrl.set(null);
        if (submitError()?.key === "connection.error.open_url") submitError.set(null);
      }
      const changed = prev ? linkSnapshotKey(prev) !== linkSnapshotKey(next) : next.online || next.expired;
      if (changed) props.onLinked();
      schedulePoll(currentGen, next);
    } catch (e) {
      console.error(`settings.connection: link.get failed: ${e}`);
      if (currentGen !== gen || seq !== loadSeq) return;
      loadError.set(classifyLinkError(e, method()));
      schedulePoll(currentGen, link());
    } finally {
      if (currentGen === gen && seq === loadSeq) loading.set(false);
    }
  };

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
      return;
    }
    void fetchLink(true);
  });

  cleanup(() => {
    ++gen;
    ++loadSeq;
    clearPoll();
  });

  const selectMethod = (next: Method) => {
    if (saving() || method() === next) return;
    methodDirty = true;
    method.set(next);
    submitError.set(null);
  };

  const openBrowser = async (url: string, currentGen: number) => {
    const opener = props.onOpenUrl ?? openUrl;
    try {
      const res = await opener(url);
      if (currentGen === gen && method() === "tailscale" && !res.opened) {
        console.error("settings.connection: openUrl returned opened=false");
        submitError.set({ key: "connection.error.open_url", raw: null });
      }
    } catch (e) {
      console.error(`settings.connection: openUrl failed: ${e}`);
      if (currentGen === gen && method() === "tailscale") submitError.set({ key: "connection.error.open_url", raw: null });
    }
  };

  const submitCloudflare = async () => {
    if (!props.online() || saving()) return;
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
    clearPoll();
    saving.set(true);
    submitError.set(null);
    let ok = false;
    try {
      await props.onSet({ via: "cloudflare", url, code });
      if (currentGen !== gen) return;
      urlDirty = false;
      methodDirty = false;
      pendingAuthUrl.set(null);
      urlInput.set(url);
      codeInput.set("");
      const next: Link = { via: { via: "cloudflare", url }, online: false, revoked: false, expired: false };
      link.set(next);
      props.onStatus?.(next);
      props.onLinked();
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
    if (ok && currentGen === gen) void fetchLink(false);
  };

  const signInTailscale = async () => {
    if (!props.online() || saving()) return;
    const currentGen = gen;
    ++loadSeq;
    clearPoll();
    saving.set(true);
    submitError.set(null);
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
      if (loginUrl) void openBrowser(loginUrl, currentGen);
      void fetchLink(false);
    }
  };

  const error = () => submitError() ?? loadError();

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

  const linkedUrl = () => {
    const cur = link();
    return cur?.via?.via === "cloudflare" && !cur.revoked ? cur.via.url : null;
  };

  const tailscaleLogin = () => {
    const cur = link();
    return cur?.via?.via === "tailscale" && cur.via.login ? cur.via.login : null;
  };

  const tailscaleExpired = () => {
    const cur = link();
    return Boolean(cur?.via?.via === "tailscale" && cur.expired);
  };

  return (
    <View testID="settings-connection-root" style={{ gap: SECTION_GAP }}>
      {!props.online() ? (
        <View testID="connection-offline" style={{ paddingVertical: space(2) }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight }}>
            {t("connection.offline")}
          </Text>
        </View>
      ) : (
        <View testID="settings-connection" style={{ gap: SECTION_GAP, width: "100%", maxWidth: space(120) }}>
          <View style={{ gap: space(1) }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(3), minHeight: row.control }}>
              <View style={{ flexDirection: "row", gap: platform.desktop ? space(4) : space(5) }}>
                {(["cloudflare", "tailscale"] as const).map((choice) => {
                  const active = () => method() === choice;
                  const disabled = () => saving() && !active();
                  const labelKey = choice === "cloudflare" ? "connection.cloudflare" : "connection.tailscale";
                  return (
                    <View
                      testID={`connection-method-${choice}`}
                      role="tab"
                      focusable
                      accessibilityLabel={t(labelKey)}
                      accessibilityState={{ selected: active(), disabled: disabled() }}
                      onPress={() => selectMethod(choice)}
                      style={{ gap: space(1), paddingVertical: space(1), opacity: disabled() ? dim : 1 }}
                    >
                      <Text
                        class={active() ? "text-foreground" : "text-muted-foreground"}
                        style={{
                          fontSize: type.bodyStrong.size,
                          lineHeight: type.bodyStrong.line,
                          fontWeight: active() ? type.bodyStrong.weight : type.body.weight,
                        }}
                      >
                        {t(labelKey)}
                      </Text>
                      <View class={active() ? "bg-primary" : undefined} style={{ height: 2 }} />
                    </View>
                  );
                })}
              </View>
              {loading() && !link() ? (
                <StatusDot testID="connection-loading" label={t("connection.loading")} variant="busy" size="small" />
              ) : link() ? (
                <StatusDot testID="connection-status" label={t(statusKey())} variant={statusVariant()} size="small" />
              ) : null}
            </View>
            {method() === "cloudflare" && linkedUrl() ? (
              <Text
                testID="connection-linked-url"
                class="text-muted-foreground"
                style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight, numberOfLines: 1 }}
              >
                {linkedUrl()!}
              </Text>
            ) : null}
            {method() === "tailscale" && tailscaleLogin() ? (
              <Text
                testID="connection-tailscale-account"
                class="text-muted-foreground"
                style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight, numberOfLines: 1 }}
              >
                {tailscaleLogin()!}
              </Text>
            ) : null}
          </View>

          {method() === "cloudflare" ? (
            <View style={{ gap: FIELD_GAP }}>
              <TextField
                testID="connection-url"
                label={t("connection.url")}
                placeholder={t("connection.url.placeholder")}
                value={urlInput()}
                disabled={saving()}
                onChange={(e) => {
                  urlDirty = true;
                  urlInput.set(e.value);
                  if (submitError() !== null) submitError.set(null);
                }}
              />
              <TextField
                testID="connection-code"
                label={t("connection.code")}
                placeholder={t("connection.code.placeholder")}
                value={codeInput()}
                disabled={saving()}
                onChange={(e) => {
                  codeInput.set(e.value);
                  if (submitError() !== null) submitError.set(null);
                }}
              />
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(3), paddingTop: space(1) }}>
                <Button
                  testID="connection-submit"
                  label={t(saving() ? "connection.connecting" : "connection.connect")}
                  variant="primary"
                  disabled={saving() || !props.online()}
                  onPress={() => void submitCloudflare()}
                />
              </View>
            </View>
          ) : (
            <View style={{ gap: FIELD_GAP }}>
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
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(3), paddingTop: space(1) }}>
                <Button
                  testID="connection-tailscale-signin"
                  label={t(
                    saving()
                      ? "connection.tailscale.signing_in"
                      : tailscaleExpired()
                        ? "connection.tailscale.resignin"
                        : "connection.tailscale.signin",
                  )}
                  variant={link()?.via?.via === "tailscale" && link()?.online && !tailscaleExpired() ? "outline" : "primary"}
                  disabled={saving() || !props.online()}
                  onPress={() => void signInTailscale()}
                />
                {pendingAuthUrl() ? (
                  <Button
                    testID="connection-tailscale-open"
                    label={t("connection.tailscale.open_link")}
                    variant="outline"
                    disabled={saving() || !props.online()}
                    onPress={() => {
                      const url = pendingAuthUrl();
                      if (url) {
                        submitError.set(null);
                        void openBrowser(url, gen);
                      }
                    }}
                  />
                ) : null}
              </View>
              {pendingAuthUrl() ? (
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
    </View>
  );
}
