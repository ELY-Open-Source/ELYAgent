import { cleanup, effect, platform, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import { Button, StatusDot, TextField } from "../ui/kit";
import { row, space, type } from "../ui/tokens";
import { classifyLinkError, normalizeHubUrl, normalizePairingCode, type LinkErrorDisplay } from "./connection";

const LINK_POLL_MS = 2000;
const LINK_IDLE_POLL_MS = 4000;
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const FIELD_GAP = platform.desktop ? space(3) : space(4);

function formatLinkError(err: LinkErrorDisplay): string {
  return err.raw ? `${t(err.key)}: ${err.raw}` : t(err.key);
}

export type ConnectionPageProps = {
  online: () => boolean;
  onGet: () => Promise<Link>;
  onSet: (choice: LinkChoice) => Promise<{ login: string | null; id?: string | null }>;
  onLinked: () => void;
  /** Override poll interval for live status sync (tests use a short interval). */
  pollMs?: number;
};

/** Settings -> Connection page: displays live remote link status and pairs this machine with a Cloudflare hub. */
export function ConnectionPage(props: ConnectionPageProps) {
  const link = signal<Link | null>(null);
  const loading = signal(false);
  const saving = signal(false);
  const loadError = signal<LinkErrorDisplay | null>(null);
  const submitError = signal<LinkErrorDisplay | null>(null);
  const urlInput = signal("");
  const codeInput = signal("");

  let urlDirty = false;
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
    const delay = props.pollMs ?? (cur?.via && !cur.online && !cur.revoked ? LINK_POLL_MS : LINK_IDLE_POLL_MS);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (currentGen === gen && props.online() && !saving()) void fetchLink(false);
    }, delay);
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
      const prevUrl = prev?.via?.via === "cloudflare" ? prev.via.url : null;
      const nextUrl = next.via?.via === "cloudflare" ? next.via.url : null;
      link.set(next);
      loadError.set(null);
      if (!urlDirty && nextUrl) {
        urlInput.set(nextUrl);
      }
      const changed = prev
        ? prev.online !== next.online || prev.revoked !== next.revoked || prevUrl !== nextUrl
        : next.online;
      if (changed) props.onLinked();
      schedulePoll(currentGen, next);
    } catch (e) {
      console.error(`settings.connection: link.get failed: ${e}`);
      if (currentGen !== gen || seq !== loadSeq) return;
      loadError.set(classifyLinkError(e));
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
      return;
    }
    void fetchLink(true);
  });

  cleanup(() => {
    ++gen;
    ++loadSeq;
    clearPoll();
  });

  const submit = async () => {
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
    try {
      await props.onSet({ via: "cloudflare", url, code });
      if (currentGen !== gen) return;
      urlDirty = false;
      urlInput.set(url);
      codeInput.set("");
      link.set({ via: { via: "cloudflare", url }, online: false, revoked: false });
      props.onLinked();
      await fetchLink(false);
    } catch (e) {
      console.error(`settings.connection: link.set(cloudflare) failed: ${e}`);
      if (currentGen === gen) submitError.set(classifyLinkError(e));
    } finally {
      if (currentGen === gen) {
        saving.set(false);
        if (props.online() && pollTimer === null) schedulePoll(currentGen, link());
      }
    }
  };

  const error = () => submitError() ?? loadError();

  const statusVariant = (): "online" | "busy" | "offline" => {
    const cur = link();
    if (!cur?.via || cur.revoked) return "offline";
    return cur.online ? "online" : "busy";
  };

  const statusKey = () => {
    const cur = link();
    if (!cur?.via || cur.revoked) return "connection.status.unlinked";
    return cur.online ? "connection.status.online" : "connection.status.offline";
  };

  const linkedUrl = () => {
    const cur = link();
    return cur?.via?.via === "cloudflare" && !cur.revoked ? cur.via.url : null;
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
        <View testID="settings-connection" style={{ gap: SECTION_GAP, maxWidth: space(120) }}>
          <View style={{ gap: space(1) }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(3), minHeight: row.control }}>
              <Text
                testID="connection-cloudflare-heading"
                class="text-foreground"
                style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}
              >
                {t("connection.cloudflare")}
              </Text>
              {loading() && !link() ? (
                <StatusDot testID="connection-loading" label={t("connection.loading")} variant="busy" size="small" />
              ) : link() ? (
                <StatusDot testID="connection-status" label={t(statusKey())} variant={statusVariant()} size="small" />
              ) : null}
            </View>
            {linkedUrl() ? (
              <Text
                testID="connection-linked-url"
                class="text-muted-foreground"
                style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight, numberOfLines: 1 }}
              >
                {linkedUrl()!}
              </Text>
            ) : null}
          </View>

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
                onPress={() => void submit()}
              />
            </View>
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
        </View>
      )}
    </View>
  );
}
