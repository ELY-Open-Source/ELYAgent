import { cleanup, createAnimatedValue, effect, Overlay, reduceMotion, Scroll, setAccessibilityFocus, signal, Text, untracked, View, type JSX, type ViewRef } from "nsh";
import { hairline } from "../settings/controls";
import { menuUp } from "../ui/escape";
import { duration, fade, slide } from "../ui/motion";
import { radius, row, space, type } from "../ui/tokens";
import { GROW, LEAVE, MENU_MARGIN, MenuButton, menuSide, MIN_MENU_WIDTH, spotOf, TRIGGER } from "./Picker";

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
  /** On its way out: it takes no press, and a press on its button brings it back. */
  const closing = signal(false);
  let moves = 0;
  const room = signal(0);
  const shown = createAnimatedValue(1);
  let trigger: ViewRef | undefined;
  const { spot, locate, reposition, cancel, dispose } = spotOf(() => trigger);
  const focus = (el: ViewRef | undefined) => {
    if (!el) return;
    el.focus();
    setAccessibilityFocus(el);
  };
  const close = (refocus: boolean) => {
    cancel();
    if (!untracked(open)) return;
    const id = ++moves;
    const gone = () => {
      closing.set(false);
      open.set(false);
      if (refocus && !props.disabled()) focus(trigger);
    };
    if (!refocus) return gone();
    closing.set(true);
    void (reduceMotion() ? fade(shown, 0) : slide(shown, 0, LEAVE)).then(() => id === moves && gone());
  };
  const press = () => {
    if (open() && !closing()) return close(true);
    void locate(() => {
      if (props.disabled()) return;
      props.onOpen?.();
      ++moves;
      if (!open()) shown.set(0);
      closing.set(false);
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
  effect(() => {
    if (open()) menuUp();
  });
  return (
    <View style={TRIGGER}>
      <MenuButton
        ref={(r) => (trigger = r)}
        testID={props.testID}
        label={props.label()}
        spoken={props.spoken()}
        text={props.shown}
        muted={props.muted()}
        open={open()}
        disabled={props.disabled()}
        maxWidth={props.width() > 0 ? Math.min(WIDTH, props.width()) : WIDTH}
        onPress={press}
      />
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
              scale: reduceMotion() ? undefined : shown.interpolate({ inputRange: [0, 1], outputRange: [GROW, 1] }),
              transformOrigin: `${menuSide(spot()).align === "end" ? "right" : "left"} bottom`,
              pointerEvents: closing() ? "none" : "auto",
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
