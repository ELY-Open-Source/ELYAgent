import { effect, platform, signal, Text, token, View, type JSX, type PressEvent, type ViewRef } from "nsh";
import { rowHover } from "../settings/controls";
import { press, tactile } from "../ui/motion";
import { radius, row, space, type } from "../ui/tokens";

/** One option of a request or a question as a full-width row: its number, its mark, its label, which wraps so that options differing only at the end read in full, and what it means. `words`: the label as drawn, when parts of it differ in font. `aim`: takes the focus whenever it becomes so. */
export function OptionRow(props: { testID: string; role: "button" | "checkbox" | "radio"; label: string; words?: JSX.Element; about?: string; number: number | null; mark?: JSX.Element; checked?: boolean; aim?: boolean; off: boolean; onFocus?: () => void; onPressDown?: (e: PressEvent) => void; onPressUp?: () => void; onPress: (e: PressEvent) => void }) {
  const over = signal(false);
  let ref: ViewRef | undefined;
  effect(() => {
    if (props.aim) queueMicrotask(() => ref?.focus());
  });
  return (
    <View
      ref={(r) => (ref = r)}
      testID={props.testID}
      role={props.role}
      accessibilityLabel={props.about ? `${props.label}, ${props.about}` : props.label}
      accessibilityState={props.role === "button" ? { disabled: props.off, selected: props.aim } : { disabled: props.off, checked: props.checked }}
      disabled={props.off}
      focusable={!props.off}
      onFocus={() => props.onFocus?.()}
      onPressDown={(e) => props.onPressDown?.(e)}
      onPressUp={() => props.onPressUp?.()}
      onPress={(e) => {
        if (!props.off) props.onPress(e);
      }}
      onMouseEnter={() => over.set(true)}
      onMouseLeave={() => over.set(false)}
      activeStyle={props.off ? undefined : press()}
      focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: -2 }}
      style={{
        minHeight: platform.desktop ? row.control : space(11),
        flexDirection: "row",
        alignItems: "center",
        gap: space(3),
        paddingHorizontal: space(2),
        paddingVertical: space(1.5),
        borderRadius: radius.control,
        backgroundColor: props.aim || props.checked ? token("muted") : over() && !props.off ? rowHover() : "transparent",
        ...tactile("background-color, transform"),
      }}
    >
      {props.number !== null ? (
        <Text accessibilityElementsHidden importantForAccessibility="no-hide-descendants" class="text-muted-foreground" style={{ width: space(3), fontSize: type.small.size, lineHeight: type.body.line, fontVariant: ["tabular-nums"] }}>
          {String(props.number)}
        </Text>
      ) : null}
      {props.mark}
      <View style={{ flexShrink: 1, minWidth: 0 }}>
        <Text class={props.off ? "text-muted-foreground" : "text-foreground"} style={{ fontSize: type.body.size, lineHeight: type.body.line }}>
          {props.words ?? props.label}
        </Text>
        {props.about ? (
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
            {props.about}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
