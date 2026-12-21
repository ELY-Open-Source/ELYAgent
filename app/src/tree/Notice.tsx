import { Text, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { IconGlyph } from "ely/ui";
import type { ConnState } from "../net/core";
import type { MobileConnState } from "../net/mobile";
import { ActionKey, SettingsGroup } from "../settings/controls";
import { Icon, Spinner, StatusDot } from "../ui/kit";
import { icon, space, type } from "../ui/tokens";

const WAITING = { connecting: "conn.connecting", reconnecting: "conn.reconnecting" } as const;

export type NoticeProps =
  | { desktop: false; state: MobileConnState; onOpenConnection: () => void }
  | { desktop: true; state: ConnState; starting?: boolean; tailscaleExpired: boolean; onOpenConnection: () => void; onRetry?: () => void };

export type MobileEmptyProps = {
  state: MobileConnState;
  onlineCount: number;
  onOpenConnection: () => void;
  onRetry: () => void;
  onNewSession: () => void;
};

/** Sidebar connection status notice: offline hint, reconnecting dot, or actionable Tailscale/revocation warning. */
export function renderConnNotice(props: NoticeProps): JSX.Element | null {
  if (!props.desktop) {
    const state = props.state;
    if (state === "open" || state === "unlinked") return null;
    if (state === "revoked" || state === "expired") {
      const key = state === "revoked" ? "conn.mobile.revoked" : "conn.tailscale_expired";
      const id = state === "revoked" ? "conn-mobile-revoked" : "conn-mobile-expired";
      return (
        <View
          testID={id}
          role="button"
          focusable
          accessibilityLabel={t(key)}
          onPress={props.onOpenConnection}
          style={{ paddingVertical: space(1) }}
        >
          <Text
            class="text-destructive"
            style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
          >
            {t(key)}
          </Text>
        </View>
      );
    }
    return <StatusDot testID="conn" label={t(WAITING[state])} variant="busy" />;
  }
  const state = props.state;
  if (state === "unreachable") {
    if (props.starting) {
      return <StatusDot testID="conn" label={t("conn.starting")} variant="busy" />;
    }
    return (
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
        <Text testID="conn" class="text-muted-foreground" style={{ flex: 1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line }}>
          {t("conn.unreachable.desktop")}
        </Text>
        {props.onRetry ? (
          <ActionKey testID="conn-retry" label={t("conn.retry")} variant="subtle" onPress={props.onRetry} />
        ) : null}
      </View>
    );
  }
  if (state === "open") {
    if (!props.tailscaleExpired) return null;
    return (
      <View
        testID="conn-tailscale-expired"
        role="button"
        focusable
        accessibilityLabel={t("conn.tailscale_expired")}
        onPress={props.onOpenConnection}
      >
        <Text class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
          {t("conn.tailscale_expired")}
        </Text>
      </View>
    );
  }
  return <StatusDot testID="conn" label={t(WAITING[state as keyof typeof WAITING])} variant="busy" />;
}

/** Centered loading screen shown on mobile while saved connection credentials restore from storage. */
export function renderMobileBoot(): JSX.Element {
  return (
    <View
      testID="mobile-boot"
      class="flex-1 bg-background"
      style={{ alignItems: "center", justifyContent: "center", gap: space(3), padding: space(6) }}
    >
      <Spinner size="small" label="" />
      <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
        {t("onboarding.loading")}
      </Text>
    </View>
  );
}

/** Flat block filling mobile's main screen when no sessions are listed yet (unlinked, connecting, offline, revoked/expired, or empty). */
export function renderMobileEmptyState(props: MobileEmptyProps): JSX.Element {
  const { state, onlineCount } = props;
  let glyph: IconGlyph | null = "link";
  let iconClass = "text-foreground";
  let iconVariant: "accent" | "muted" | "current" = "accent";
  let titleKey:
    | "mobile.empty.unlinked.title"
    | "mobile.empty.connecting.title"
    | "mobile.empty.offline.title"
    | "mobile.empty.revoked.title"
    | "mobile.empty.expired.title"
    | "mobile.empty.sessions.title";
  let mode: "connect" | "connecting" | "offline" | "sessions" = "connect";

  if (state === "revoked") {
    glyph = "alert";
    iconClass = "text-destructive";
    iconVariant = "current";
    titleKey = "mobile.empty.revoked.title";
  } else if (state === "expired") {
    glyph = "alert";
    iconClass = "text-destructive";
    iconVariant = "current";
    titleKey = "mobile.empty.expired.title";
  } else if (state === "connecting" || state === "reconnecting") {
    glyph = null;
    titleKey = "mobile.empty.connecting.title";
    mode = "connecting";
  } else if (state === "unlinked") {
    glyph = "link";
    titleKey = "mobile.empty.unlinked.title";
  } else if (onlineCount === 0) {
    glyph = "screen";
    iconVariant = "muted";
    titleKey = "mobile.empty.offline.title";
    mode = "offline";
  } else {
    glyph = "chat";
    titleKey = "mobile.empty.sessions.title";
    mode = "sessions";
  }

  return (
    <View testID="mobile-empty-state" style={{ paddingHorizontal: space(2), paddingTop: space(6), paddingBottom: space(4) }}>
      <SettingsGroup style={{ padding: space(5), gap: space(4) }}>
        <View class={iconClass} style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          {glyph ? <Icon glyph={glyph} size="small" variant={iconVariant} label={null} /> : <Spinner size="small" label="" />}
        </View>
        <Text
          testID="mobile-empty-title"
          class="text-foreground"
          style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}
        >
          {t(titleKey)}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
          {mode === "connect" ? (
            <ActionKey
              testID="mobile-empty-connect"
              label={t("mobile.empty.connect_action")}
              variant="primary"
              onPress={props.onOpenConnection}
            />
          ) : mode === "connecting" ? (
            <ActionKey
              testID="mobile-empty-connect"
              label={t("mobile.empty.connect_action")}
              variant="subtle"
              insideCard
              onPress={props.onOpenConnection}
            />
          ) : mode === "offline" ? (
            <>
              <ActionKey
                testID="mobile-empty-retry"
                label={t("mobile.empty.retry_action")}
                variant="primary"
                onPress={props.onRetry}
              />
              <ActionKey
                testID="mobile-empty-connect"
                label={t("mobile.empty.connect_action")}
                variant="subtle"
                insideCard
                onPress={props.onOpenConnection}
              />
            </>
          ) : (
            <ActionKey
              testID="mobile-empty-new"
              label={t("session.new")}
              icon="plus"
              variant="primary"
              onPress={props.onNewSession}
            />
          )}
        </View>
      </SettingsGroup>
    </View>
  );
}
