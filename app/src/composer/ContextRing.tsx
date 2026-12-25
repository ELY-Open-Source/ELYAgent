import { inputModality, platform, signal, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import type { Cost } from "../protocol/Cost";
import type { Window } from "../protocol/Window";
import { hairline, rowFocus } from "../settings/controls";
import { Canvas } from "../ui/kit";
import { radius, row, space, type } from "../ui/tokens";

/** An agent-reported cost as "1.25 USD", grouped like the token counts: two decimals for a three-letter currency code, otherwise up to two. */
export function costText(cost: Cost): string {
  const money = /^[A-Z]{3}$/.test(cost.unit);
  return `${cost.amount.toLocaleString(undefined, { minimumFractionDigits: money ? 2 : 0, maximumFractionDigits: 2 })} ${cost.unit}`;
}

/** The tooltips of macOS follow only the pointer, so the ring opens the hint itself when the keyboard reaches it. */
const macos = platform.os === "macos";

/** Nearly full: the ring warns, and the key that compacts the context shows. */
export const full = (window: Window) => window.used / Math.max(1, window.size) >= 0.9;

/** The share of the agent's context window in use, as a ring that turns to the warning color past 90%; hover or keyboard focus shows the percent, the tokens and the cost the agent reports, a tap on a phone the percent (A106). */
export function ContextRing(props: { window: () => Window }) {
  const open = signal(false);
  const share = () => Math.min(1, props.window().used / Math.max(1, props.window().size));
  const percent = () => Math.round(share() * 100);
  const lines = () => {
    const cost = props.window().cost;
    const usage = t("composer.context", { percent: percent(), used: props.window().used.toLocaleString(), size: props.window().size.toLocaleString() });
    return cost ? [usage, t("composer.context.cost", { cost: costText(cost) })] : [usage];
  };
  const hint = () => (
    <View testID="composer-context-hint" class="bg-card" style={{ borderWidth: 1, borderColor: hairline(), borderRadius: radius.control, paddingHorizontal: space(2), paddingVertical: space(1) }}>
      {(platform.desktop ? lines() : [`${percent()}%`]).map((line) => (
        <Text class="text-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontVariant: ["tabular-nums"] }}>
          {line}
        </Text>
      ))}
    </View>
  );
  return (
    <View
      testID="composer-context"
      accessible
      role={platform.desktop ? undefined : "button"}
      accessibilityLabel={lines().join("\n")}
      tooltip={platform.desktop ? hint() : undefined}
      focusable
      hitSlop={platform.desktop ? undefined : 6}
      onPress={platform.desktop ? undefined : () => open.set(!open())}
      onFocus={macos ? () => open.set(inputModality() === "keyboard") : undefined}
      onBlur={macos ? () => open.set(false) : undefined}
      focusVisibleStyle={{ backgroundColor: rowFocus() }}
      style={{ alignItems: "center", justifyContent: "center", width: row.control, height: row.control, borderRadius: radius.control, flexShrink: 0 }}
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
          cx.strokeStyle = token(full(props.window()) ? "destructive" : "foreground");
          cx.lineCap = "round";
          cx.beginPath();
          cx.arc(c.x, c.y, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * share());
          cx.stroke();
        }}
      />
      {open() ? (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ position: "absolute", right: 0, bottom: row.control, width: "max-content", pointerEvents: "none" }}>
          {hint()}
        </View>
      ) : null}
    </View>
  );
}
