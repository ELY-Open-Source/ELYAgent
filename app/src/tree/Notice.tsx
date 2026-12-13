import { Text, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { ConnState } from "../net/core";
import type { MobileConnState } from "../net/mobile";
import { StatusDot } from "../ui/kit";
import { space, type } from "../ui/tokens";

const WAITING = { connecting: "conn.connecting", reconnecting: "conn.reconnecting" } as const;
/** What starts Core on this machine. */
const START = "ely up";

export type NoticeProps =
  | { desktop: false; state: MobileConnState; onOpenConnection: () => void }
  | { desktop: true; state: ConnState; tailscaleExpired: boolean; onOpenConnection: () => void };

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
    return (
      <Text testID="conn" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
        {t("conn.unreachable", { command: START })}
      </Text>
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
