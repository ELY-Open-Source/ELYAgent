import { Text, token, View } from "nsh";
import { Icon } from "../ui/kit";
import { tactile } from "../ui/motion";
import { dim, icon, radius, space, type } from "../ui/tokens";

/** The key back to the screen it names, or an arrow alone without `text`. */
export function BackKey(props: { testID: string; label: string; text?: string; maxWidth?: number; hitSlop?: number; disabled?: boolean; pressed?: number; onPress: () => void; onFocus?: () => void }) {
  const off = () => Boolean(props.disabled);
  const named = () => props.text !== undefined;
  const arrow = (
    <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: "180deg" }}>
      <Icon glyph="arrowRight" variant="muted" size="small" label={null} />
    </View>
  );
  return (
    <View
      testID={props.testID}
      role="button"
      focusable={!off()}
      disabled={off()}
      hitSlop={props.hitSlop}
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: off() }}
      hoverStyle={named() ? { backgroundColor: token("muted") } : undefined}
      activeStyle={props.pressed === undefined ? undefined : { opacity: props.pressed }}
      focusVisibleStyle={{ backgroundColor: token("muted") }}
      onFocus={props.onFocus}
      onPress={props.onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space(1),
        marginLeft: -space(2),
        borderRadius: radius.control,
        opacity: off() ? dim : 1,
        ...(named() ? { maxWidth: props.maxWidth, minHeight: space(8), paddingHorizontal: space(2) } : { width: icon.box + space(3), height: icon.box + space(3), justifyContent: "center" }),
        ...tactile("background-color, opacity"),
      }}
    >
      {arrow}
      {named() ? (
        <Text class="text-muted-foreground" style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
          {props.text!}
        </Text>
      ) : null}
    </View>
  );
}
