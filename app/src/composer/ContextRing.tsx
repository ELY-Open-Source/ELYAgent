import { Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import type { Cost } from "../protocol/Cost";
import type { Window } from "../protocol/Window";
import { hairline } from "../settings/controls";
import { Canvas } from "../ui/kit";
import { radius, row, space, type } from "../ui/tokens";

/** An agent-reported cost as "1.25 USD", grouped like the token counts: two decimals for a three-letter currency code, otherwise up to two. */
export function costText(cost: Cost): string {
  const money = /^[A-Z]{3}$/.test(cost.unit);
  return `${cost.amount.toLocaleString(undefined, { minimumFractionDigits: money ? 2 : 0, maximumFractionDigits: 2 })} ${cost.unit}`;
}

/** The share of the agent's context window in use, as a ring and a percent; past 90% it turns to the warning color; the hint adds the session's cost when the agent reports one. */
export function ContextRing(props: { window: () => Window }) {
  const share = () => Math.min(1, props.window().used / Math.max(1, props.window().size));
  const percent = () => Math.round(share() * 100);
  const full = () => share() >= 0.9;
  const lines = () => {
    const cost = props.window().cost;
    const usage = t("composer.context", { percent: percent(), used: props.window().used.toLocaleString(), size: props.window().size.toLocaleString() });
    return cost ? [usage, t("composer.context.cost", { cost: costText(cost) })] : [usage];
  };
  return (
    <View
      testID="composer-context"
      accessible
      accessibilityLabel={lines().join("\n")}
      tooltip={
        <View testID="composer-context-hint" class="bg-card" style={{ borderWidth: 1, borderColor: hairline(), borderRadius: radius.control, paddingHorizontal: space(2), paddingVertical: space(1) }}>
          {lines().map((line) => (
            <Text class="text-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontVariant: ["tabular-nums"] }}>
              {line}
            </Text>
          ))}
        </View>
      }
      style={{ flexDirection: "row", alignItems: "center", gap: space(1), height: row.control }}
    >
      <Canvas
        style={{ width: 14, height: 14 }}
        draw={(cx, size) => {
          const r = Math.min(size.width, size.height) / 2 - 1.5;
          const c = { x: size.width / 2, y: size.height / 2 };
          cx.lineWidth = 2;
          cx.strokeStyle = hairline();
          cx.beginPath();
          cx.arc(c.x, c.y, r, 0, Math.PI * 2);
          cx.stroke();
          cx.strokeStyle = token(full() ? "destructive" : "foreground");
          cx.lineCap = "round";
          cx.beginPath();
          cx.arc(c.x, c.y, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * share());
          cx.stroke();
        }}
      />
      <Text class={full() ? "text-destructive" : "text-muted-foreground"} style={{ fontSize: type.small.size, lineHeight: type.small.line, fontVariant: ["tabular-nums"] }}>
        {`${percent()}%`}
      </Text>
    </View>
  );
}
