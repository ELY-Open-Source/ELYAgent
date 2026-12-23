import { token, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { ConnState } from "../net/core";
import { press, tactile } from "../ui/motion";
import { icon, radius, row, space, type } from "../ui/tokens";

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
const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

/** The sidebar's foot: this machine's name and a waiting update; its Core state and how it is reached are read out, not shown; opens the connection settings, or the General page while an update waits. */
export function MachineCard(props: MachineCardProps) {
  const core = (): ConnState => (props.core() === "open" && !props.listed() ? "connecting" : props.core());
  const detail = () => [...(props.link() === null ? [] : [t(LINK_KEY[props.link()!])]), t(CORE_KEY[core()])].join(" · ");
  return (
    <View
      testID="machine-card"
      role="button"
      accessibilityLabel={[props.name(), detail(), ...(props.update() ? [t("machine.update", { version: props.update()! })] : [])].join(", ")}
      accessibilityHint={t(props.update() ? "machine.open.update" : "machine.open")}
      focusable
      onPress={props.onOpen}
      hoverStyle={{ backgroundColor: `${token("muted").slice(0, 7)}80` }}
      activeStyle={press()}
      focusVisibleStyle={{ backgroundColor: `${token("muted").slice(0, 7)}80` }}
      style={{ minHeight: row.control + space(2), justifyContent: "center", paddingHorizontal: space(2), paddingVertical: space(1.5), borderRadius: radius.panel, ...tactile("background-color, transform") }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
        <View style={{ width: icon.box }} />
        <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight, flex: 1, minWidth: 0, numberOfLines: 1 }}>
          {props.name()}
        </Text>
        {props.update() ? (
          <Text testID="machine-update" class="text-accent" style={{ ...small, flexShrink: 0, numberOfLines: 1 }}>
            {t("machine.update", { version: props.update()! })}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
