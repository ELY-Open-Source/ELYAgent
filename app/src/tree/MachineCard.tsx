import { token, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { ConnState } from "../net/core";
import { hairline } from "../settings/controls";
import { StatusDot } from "../ui/kit";
import { press, tactile } from "../ui/motion";
import { radius, row, space, type } from "../ui/tokens";

export type MachineCardProps = {
  name: () => string;
  /** How the machine is reachable from elsewhere; null while Core has not said. */
  link: () => "cloudflare" | "tailscale" | "none" | null;
  core: () => ConnState;
  /** Whether Core's session list has all come in: Core is ready only then. */
  listed: () => boolean;
  /** A newer version on offer. */
  update: () => string | null;
  onOpen: () => void;
};

const CORE_KEY = { open: "machine.core.ready", connecting: "conn.connecting", reconnecting: "conn.reconnecting", unreachable: "conn.offline" } as const;
const LINK_KEY = { cloudflare: "connection.cloudflare", tailscale: "connection.tailscale", none: "machine.link.none" } as const;
const VARIANT = { open: "online", connecting: "busy", reconnecting: "busy", unreachable: "offline" } as const;
const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

/** The sidebar's foot: this machine, how it is reached, its Core and a waiting update; opens the connection settings. */
export function MachineCard(props: MachineCardProps) {
  const core = (): ConnState => (props.core() === "open" && !props.listed() ? "connecting" : props.core());
  const detail = () => [...(props.link() === null ? [] : [t(LINK_KEY[props.link()!])]), t(CORE_KEY[core()])].join(" · ");
  return (
    <View
      testID="machine-card"
      role="button"
      accessibilityLabel={[props.name(), detail(), ...(props.update() ? [t("machine.update", { version: props.update()! })] : [])].join(", ")}
      accessibilityHint={t("machine.open")}
      focusable
      onPress={props.onOpen}
      hoverStyle={{ backgroundColor: `${token("muted").slice(0, 7)}80` }}
      activeStyle={press()}
      focusVisibleStyle={{ borderColor: token("ring") }}
      style={{ minHeight: row.control + space(4), gap: space(0.5), paddingHorizontal: space(2), paddingVertical: space(1.5), borderWidth: 1, borderColor: hairline(), borderRadius: radius.panel, ...tactile("background-color, border-color, transform") }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
        <StatusDot label="" variant={VARIANT[core()]} size="small" />
        <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight, flex: 1, minWidth: 0, numberOfLines: 1 }}>
          {props.name()}
        </Text>
        {props.update() ? (
          <Text testID="machine-update" class="text-accent" style={{ ...small, fontFamily: token("font-mono"), flexShrink: 0, numberOfLines: 1 }}>
            {t("machine.update", { version: props.update()! })}
          </Text>
        ) : null}
      </View>
      <Text testID="machine-detail" class="text-muted-foreground" style={{ ...small, fontFamily: token("font-mono"), numberOfLines: 1 }}>
        {detail()}
      </Text>
    </View>
  );
}
