import { cleanup, createAnimatedValue, effect, Overlay, reduceMotion, Scroll, setAccessibilityFocus, signal, Text, token, untracked, View, type JSX, type ViewRef } from "nsh";
import { hairline } from "../settings/controls";
import { Icon } from "../ui/kit";
import { duration, fade, nudge, slide, tactile } from "../ui/motion";
import { dim, icon, radius, row, space, type } from "../ui/tokens";
import { cutName, MENU_MARGIN, menuSide, MIN_MENU_WIDTH, spotOf, TRIGGER } from "./Picker";

export type SetupProps = {
  testID: string;
  label: () => string;
  /** What is set, in one line. */
  shown: () => string;
  spoken: () => string;
  /** No agent is chosen. */
  muted: () => boolean;
  disabled: () => boolean;
  onOpen?: () => void;
  /** The width of the row it sits in, which it never passes; 0 until laid out. */
  width: () => number;
  /** Changing it, or going offline, closes the panel. */
  resetKey: () => string;
  online: () => boolean;
  children: () => JSX.Element;
};

/** The widest the button gets. */
const WIDTH = 320;
const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

/** One setting of the panel: its name, then its picker. */
export function SetupRow(props: { label: string; children: JSX.Element }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(4), minHeight: row.control }}>
      <Text class="text-muted-foreground" style={{ ...small, flexShrink: 0 }}>
        {props.label}
      </Text>
      {props.children}
    </View>
  );
}

/** The agent, model, level and any other setting as one button (T186); pressing it opens a panel that sets each on its own and stays open between them. */
export function Setup(props: SetupProps) {
  const open = signal(false);
  const room = signal(0);
  const shown = createAnimatedValue(1);
  let trigger: ViewRef | undefined;
  const { spot, locate, reposition, cancel, dispose } = spotOf(() => trigger);
  const name = cutName(props.shown, () => type.smallStrong.weight);
  const focus = (el: ViewRef | undefined) => {
    if (!el) return;
    el.focus();
    setAccessibilityFocus(el);
  };
  const close = (refocus: boolean) => {
    cancel();
    if (!untracked(open)) return;
    open.set(false);
    if (refocus && !props.disabled()) focus(trigger);
  };
  const press = () => {
    if (open()) return close(true);
    void locate(() => {
      if (props.disabled()) return;
      props.onOpen?.();
      shown.set(0);
      open.set(true);
      void (reduceMotion() ? fade(shown, 1) : slide(shown, 1, duration("sheet")));
    });
  };
  let key = untracked(props.resetKey);
  effect(() => {
    const next = props.resetKey();
    const online = props.online();
    if (next !== key || !online) close(false);
    key = next;
  });
  cleanup(dispose);
  return (
    <View style={TRIGGER}>
      <View
        ref={(r) => (trigger = r)}
        testID={props.testID}
        role="button"
        disabled={props.disabled()}
        focusable={!props.disabled()}
        accessibilityLabel={props.label()}
        accessibilityValue={{ text: props.spoken() }}
        accessibilityState={{ expanded: open(), disabled: props.disabled() }}
        hoverStyle={props.disabled() ? undefined : { backgroundColor: token("muted") }}
        activeStyle={props.disabled() ? undefined : { opacity: 0.78 }}
        focusVisibleStyle={props.disabled() ? undefined : { backgroundColor: token("muted") }}
        tooltip={open() ? undefined : name.tooltip()}
        onPress={press}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space(1),
          minHeight: space(8),
          maxWidth: props.width() > 0 ? Math.min(WIDTH, props.width()) : WIDTH,
          marginLeft: -space(2),
          paddingHorizontal: space(2),
          borderRadius: radius.control,
          backgroundColor: open() ? token("muted") : undefined,
          opacity: props.disabled() ? dim : 1,
          ...tactile("background-color, opacity"),
        }}
      >
        <Text class={props.muted() ? "text-muted-foreground" : "text-foreground"} onLayout={name.onLayout} style={{ ...small, flexShrink: 1, minWidth: 0, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}>
          {props.shown()}
        </Text>
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
        </View>
      </View>
      {open() ? (
        <Overlay
          anchor={trigger}
          placement="top"
          align={menuSide(spot()).align}
          offset={space(1)}
          margin={MENU_MARGIN}
          onPosition={(e) => {
            room.set(e.available.height);
            void reposition();
          }}
          onPressOutside={() => close(true)}
          onCancel={() => close(true)}
        >
          <View
            ref={focus}
            testID={`${props.testID}:panel`}
            role="group"
            focusable
            accessibilityLabel={props.label()}
            class="bg-card"
            style={{
              overflow: "hidden",
              minWidth: Math.min(MIN_MENU_WIDTH, menuSide(spot()).room),
              maxWidth: menuSide(spot()).room,
              borderWidth: 1,
              borderColor: hairline(),
              borderRadius: radius.panel,
              opacity: shown,
              translate: reduceMotion() ? undefined : [0, nudge(shown)],
            }}
          >
            <Scroll style={{ maxHeight: room() || undefined }} contentStyle={{ paddingVertical: space(2), paddingHorizontal: space(3) }}>
              {props.children()}
            </Scroll>
          </View>
        </Overlay>
      ) : null}
    </View>
  );
}
