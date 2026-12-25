import { computed, platform, setAccessibilityFocus, signal, token, View, type InputRef } from "nsh";
import { rowHover } from "../settings/controls";
import { Icon } from "../ui/kit";
import { press, tactile } from "../ui/motion";
import { radius, space } from "../ui/tokens";

/** The side of Send and Stop. */
export const KEY = platform.desktop ? space(7) : space(9);

/** Send or Stop, also the follow-up panel's Ask: vermilion accent key with hover ink-inversion when `primary` can act, muted when disabled, unframed when secondary. */
export function ComposerKey(props: {
  testID: string;
  glyph: "send" | "stop";
  label: () => string;
  enabled: () => boolean;
  primary: boolean;
  onPress: () => void;
}) {
  const pointerOver = signal(false);
  const on = computed(() => props.enabled());
  const lit = () => pointerOver() && on();
  const bg = () => {
    if (props.primary) return on() ? (lit() ? token("foreground") : token("accent")) : token("muted");
    return lit() ? rowHover() : "transparent";
  };
  const cls = () => {
    if (props.primary) return on() ? (lit() ? "text-background" : "text-accent-foreground") : "text-muted-foreground";
    return on() ? "text-foreground" : "text-muted-foreground";
  };
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label()}
      accessibilityState={{ disabled: !on() }}
      disabled={!on()}
      focusable={on()}
      onMouseEnter={() => pointerOver.set(true)}
      onMouseLeave={() => pointerOver.set(false)}
      onPress={() => {
        if (on()) props.onPress();
      }}
      class={cls()}
      activeStyle={on() ? press() : undefined}
      focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: 2 }}
      style={{
        width: KEY,
        height: KEY,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.key,
        backgroundColor: bg(),
        ...tactile("background-color, opacity, transform"),
      }}
    >
      <Icon glyph={props.glyph} size="small" variant="current" label={null} />
    </View>
  );
}

/** Puts the caret in a composer's input now, or as soon as the input mounts when it is not there yet. */
export function caret() {
  let input: InputRef | undefined;
  let pending = false;
  const focus = () => {
    pending = !input;
    if (!input) return;
    input.focus();
    setAccessibilityFocus(input);
  };
  const ref = (next: InputRef | undefined) => {
    input = next;
    if (next && pending) focus();
  };
  return { ref, focus };
}
