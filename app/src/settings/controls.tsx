import {
  cleanup,
  colorScheme,
  createAnimatedValue,
  effect,
  Path2D,
  platform,
  reduceMotion,
  signal,
  Text,
  token,
  untracked,
  View,
  type AnimatedNode,
  type JSX,
  type PressEvent,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import type { IconGlyph } from "ely/ui";
import { t } from "nsh/i18n";
import { Canvas, Icon, Input, StatusDot } from "../ui/kit";
import { crossFade, duration, NUDGE, press, rise, slide, tactile } from "../ui/motion";
import { dim, icon, radius, row, space, type } from "../ui/tokens";
import type { AgentErrorDisplay } from "./agents";
import type { LinkErrorDisplay } from "./connection";

/** A89: a phone reaches Core remotely, so it never shows controls that change settings or automations. */
export const configurable = platform.desktop;

const SWITCH_W = platform.desktop ? 36 : 44;
const SWITCH_H = platform.desktop ? 20 : 24;
const SWITCH_KNOB = platform.desktop ? 14 : 18;
const SWITCH_INSET = 3;
const SWITCH_TRAVEL = SWITCH_W - SWITCH_KNOB - SWITCH_INSET * 2;
const KEY_H = platform.desktop ? row.control : space(10);
const KEY_R = radius.key;

/** Subtle 1 px orthogonal hairline separating sidebar or controls without heavy black outlines. */
export function hairline(): string {
  const base = token("foreground").slice(0, 7);
  return colorScheme() === "dark" ? `${base}1C` : `${base}18`;
}

/** An error's own words, then what the agent or Core said. */
export function errorText(err: AgentErrorDisplay | LinkErrorDisplay): string {
  return err.raw ? `${t(err.key)}: ${err.raw}` : t(err.key);
}

/** A hover tooltip of one line of text: NSH's `tooltip` takes an element. */
export function tip(text: string) {
  return (
    <View class="bg-card" style={{ borderWidth: 1, borderColor: hairline(), borderRadius: radius.control, paddingHorizontal: space(2), paddingVertical: space(1) }}>
      <Text class="text-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
        {text}
      </Text>
    </View>
  );
}

/** Hover fill on an elevated `bg-card` surface, tuned for both light and dark themes. */
export function rowHover(): string {
  return colorScheme() === "dark" ? `${token("foreground").slice(0, 7)}0F` : `${token("muted").slice(0, 7)}66`;
}

/** Keyboard focus fill on an elevated `bg-card` surface. */
export function rowFocus(): string {
  return colorScheme() === "dark" ? `${token("foreground").slice(0, 7)}1A` : `${token("muted").slice(0, 7)}99`;
}

/** Flat settings group: rows sit on the canvas with no fill, border or seam; their padding insets them under the page title. */
export function SettingsGroup(props: { testID?: string; hidden?: boolean; children?: JSX.Element; style?: ViewStyle }) {
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden={props.hidden}
      importantForAccessibility={props.hidden ? "no-hide-descendants" : undefined}
      style={props.style}
    >
      {props.children}
    </View>
  );
}

export type SettingsRowProps = {
  testID?: string;
  label: string;
  children?: JSX.Element;
};

/** One horizontal setting row inside a `SettingsGroup`. */
export function SettingsRow(props: SettingsRowProps) {
  return (
    <View
      testID={props.testID}
      style={{
        paddingHorizontal: space(4),
        paddingVertical: platform.desktop ? space(2) : space(3),
        minHeight: platform.desktop ? space(11) : space(13),
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space(4),
      }}
    >
      <Text
        class="text-foreground"
        style={{
          flexShrink: 1,
          minWidth: 0,
          fontSize: type.body.size,
          lineHeight: type.body.line,
          fontWeight: type.body.weight,
        }}
      >
        {props.label}
      </Text>
      {props.children}
    </View>
  );
}

/** A state's dot with its word beside it in the app's type; the library's own word is monospace capitals. */
export function StatusLabel(props: { testID: string; label: string; variant: "online" | "idle" | "busy" | "offline" }) {
  return (
    <View testID={props.testID} role="status" accessibilityLabel={props.label} style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
      <StatusDot label="" variant={props.variant} size="small" />
      <Text class={props.variant === "offline" ? "text-muted-foreground" : "text-foreground"} style={{ fontSize: type.small.size, lineHeight: type.small.line, numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

export type ActionKeyProps = {
  ref?: (el: ViewRef | undefined) => void;
  testID?: string;
  label: string;
  variant?: "primary" | "subtle" | "danger";
  icon?: IconGlyph;
  disabled?: boolean;
  insideCard?: boolean;
  onPress: (e: PressEvent) => void;
  onPressDown?: (e: PressEvent) => void;
  onPressUp?: () => void;
};

/** Tactile action button; `primary` is the one accent key of its screen (A104), and a disabled key is neutral gray whatever its look. */
export function ActionKey(props: ActionKeyProps) {
  const pointerOver = signal(false);
  const variant = () => props.variant ?? "subtle";
  const off = () => Boolean(props.disabled);

  const bg = () => {
    const lit = pointerOver() && !off();
    switch (variant()) {
      case "primary":
        return off() ? token("muted") : lit ? token("foreground") : token("accent");
      case "subtle":
        return lit ? rowHover() : props.insideCard ? token("background") : token("card");
      case "danger":
        return lit ? `${token("destructive").slice(0, 7)}1A` : "transparent";
    }
  };

  const textClass = () => {
    if (off()) return "text-muted-foreground";
    switch (variant()) {
      case "primary":
        return pointerOver() ? "text-background" : "text-accent-foreground";
      case "danger":
        return "text-destructive";
      case "subtle":
        return "text-foreground";
    }
  };

  return (
    <View
      ref={props.ref}
      testID={props.testID}
      role="button"
      focusable={!off()}
      disabled={off()}
      hitSlop={platform.desktop ? undefined : 4}
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: off() }}
      onMouseEnter={() => pointerOver.set(true)}
      onMouseLeave={() => pointerOver.set(false)}
      onPressDown={(e) => props.onPressDown?.(e)}
      onPressUp={() => props.onPressUp?.()}
      onPress={(e) => {
        if (!off()) props.onPress(e);
      }}
      activeStyle={off() ? undefined : press()}
      focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: 2 }}
      class={textClass()}
      style={{
        height: KEY_H,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: space(1),
        paddingHorizontal: space(3),
        borderRadius: KEY_R,
        backgroundColor: bg(),
        borderWidth: variant() === "subtle" && !props.insideCard ? 1 : 0,
        borderColor: variant() === "subtle" && !props.insideCard ? hairline() : "transparent",
        ...tactile("background-color, border-color, transform"),
      }}
    >
      {props.icon ? (
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph={props.icon} size="small" variant="current" label={null} />
        </View>
      ) : null}
      <Text
        class={textClass()}
        style={{
          fontSize: type.smallStrong.size,
          lineHeight: type.smallStrong.line,
          fontWeight: type.smallStrong.weight,
          numberOfLines: 1,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export type IconKeyProps = {
  testID?: string;
  glyph: IconGlyph | "panelLeft" | "panelRight" | "arrowLeft";
  label: string;
  focusable?: boolean;
  disabled?: boolean;
  /** 24 by 16 pt instead of 32 by 32, to stand between rows. */
  small?: boolean;
  onPress: () => void;
};

/** A sidebar on either side, which the library has no glyph for, drawn as its small ones are: round 1.5 pt strokes on a 24 pt grid at 16 pt. */
function PanelGlyph(props: { side: "left" | "right" }) {
  return (
    <Canvas
      testID={`glyph-panel-${props.side}`}
      style={{ width: 16, height: 16, flexShrink: 0 }}
      draw={(cx, size) => {
        const scale = size.width / 24;
        cx.scale(scale, scale);
        cx.lineWidth = 1.5 / scale;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.strokeStyle = token("muted-foreground");
        cx.stroke(new Path2D(props.side === "right" ? "M4 5H20V19H4ZM15 5V19" : "M4 5H20V19H4ZM9 5V19"));
      }}
    />
  );
}

/** Quiet borderless 32x32 icon button matching the Orthographic hairline shell without heavy black outlines. */
export function IconKey(props: IconKeyProps) {
  const off = () => Boolean(props.disabled);
  return (
    <View
      testID={props.testID}
      role="button"
      focusable={props.focusable === undefined ? !off() : props.focusable && !off()}
      disabled={off()}
      hitSlop={platform.desktop ? undefined : 6}
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: off() }}
      onPress={() => {
        if (!off()) props.onPress();
      }}
      hoverStyle={off() ? undefined : { backgroundColor: rowHover() }}
      activeStyle={off() ? undefined : press()}
      focusVisibleStyle={{ backgroundColor: rowFocus() }}
      class="text-muted-foreground"
      style={{
        width: space(props.small ? 6 : 8),
        height: space(props.small ? 4 : 8),
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.control,
        opacity: off() ? dim : 1,
        flexShrink: 0,
        ...tactile("background-color, opacity, transform"),
      }}
    >
      {props.glyph === "panelLeft" || props.glyph === "panelRight" ? <PanelGlyph side={props.glyph === "panelLeft" ? "left" : "right"} /> : (
        <View style={{ rotate: props.glyph === "arrowLeft" ? "180deg" : "0deg" }}>
          <Icon glyph={props.glyph === "arrowLeft" ? "arrowRight" : props.glyph} size="small" variant="current" label={null} />
        </View>
      )}
    </View>
  );
}

export type ToggleSwitchProps = {
  testID?: string;
  checked: () => boolean;
  disabled?: () => boolean;
  /** Its change is on the way: it takes no press and looks disabled, but keeps the focus, which NSH takes from a disabled view. */
  busy?: () => boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
  onChange: (next: boolean) => void;
};

/** Pill switch whose thumb fades in at its new end (A54), high-contrast accent track across all 10 themes, and `role="switch"`. */
export function ToggleSwitch(props: ToggleSwitchProps) {
  const knob = createAnimatedValue(1);
  const shift = createAnimatedValue(0);
  let ready = false;
  effect(() => {
    const on = props.checked();
    untracked(() => {
      if (!ready) {
        ready = true;
        return;
      }
      knob.set(0);
      shift.set(on ? -NUDGE / 2 : NUDGE / 2);
      void rise(knob, shift, duration("indicator"));
    });
  });

  const disabled = () => Boolean(props.disabled?.());
  const off = () => disabled() || Boolean(props.busy?.());
  const on = () => props.checked();
  const trackBg = () => (on() ? token("accent") : colorScheme() === "dark" ? token("background") : token("muted"));
  const knobBg = () => (on() ? token("accent-foreground") : colorScheme() === "dark" ? token("muted-foreground") : token("card"));

  return (
    <View
      testID={props.testID}
      role="switch"
      focusable={!disabled()}
      disabled={disabled()}
      hitSlop={platform.desktop ? 4 : 10}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ checked: on(), disabled: disabled(), busy: Boolean(props.busy?.()) }}
      onPress={() => {
        if (!off()) props.onChange(!on());
      }}
      activeStyle={off() ? undefined : press()}
      focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: 2 }}
      style={{
        width: SWITCH_W,
        height: SWITCH_H,
        borderRadius: SWITCH_H / 2,
        backgroundColor: trackBg(),
        borderWidth: on() ? 0 : 1,
        borderColor: on() ? "transparent" : hairline(),
        justifyContent: "center",
        paddingHorizontal: SWITCH_INSET,
        opacity: off() ? dim : 1,
        flexShrink: 0,
        ...tactile("background-color, border-color, opacity, transform"),
      }}
    >
      <View
        style={{
          width: SWITCH_KNOB,
          height: SWITCH_KNOB,
          borderRadius: SWITCH_KNOB / 2,
          backgroundColor: knobBg(),
          marginLeft: on() ? SWITCH_TRAVEL : 0,
          opacity: knob,
          translate: [shift, 0],
          ...tactile("background-color"),
        }}
      />
    </View>
  );
}

export type InlineInputProps = {
  testID?: string;
  value: () => string;
  placeholder?: string;
  accessibilityLabel: string;
  disabled?: boolean;
  insideCard?: boolean;
  mono?: boolean;
  multiline?: boolean;
  minHeight?: number;
  maxHeight?: number;
  onChange: (value: string) => void;
  onSubmit?: () => void;
};

/** Clean recessed input (single-line or multiline) without forced ALL-CAPS header labels; a mono one holds an address or code, which the keyboard leaves as typed. */
export function InlineInput(props: InlineInputProps) {
  const focused = signal(false);
  const off = () => Boolean(props.disabled);
  const multi = Boolean(props.multiline);
  return (
    <View
      style={{
        minHeight: multi ? undefined : KEY_H,
        justifyContent: multi ? "flex-start" : "center",
        paddingHorizontal: space(3),
        paddingVertical: multi ? space(2) : 0,
        borderRadius: radius.control,
        backgroundColor: props.insideCard ? token("background") : token("card"),
        borderWidth: 1,
        borderColor: focused() ? token("ring") : hairline(),
        opacity: off() ? dim : 1,
        ...tactile("border-color, background-color, opacity"),
      }}
    >
      <Input
        testID={props.testID}
        multiline={multi}
        autoCapitalize={props.mono ? "none" : "sentences"}
        accessibilityLabel={props.accessibilityLabel}
        placeholder={props.placeholder}
        value={props.value()}
        disabled={off()}
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        onChange={(e) => props.onChange(e.value)}
        onSubmit={off() || multi ? undefined : props.onSubmit}
        class="text-foreground"
        style={{
          ...(props.mono ? { fontFamily: token("font-mono") } : null),
          fontSize: props.mono && multi ? type.small.size : type.body.size,
          lineHeight: props.mono && multi ? type.small.line : type.body.line,
          fontWeight: type.body.weight,
          ...(props.minHeight !== undefined ? { minHeight: props.minHeight } : null),
          ...(props.maxHeight !== undefined ? { maxHeight: props.maxHeight } : null),
          placeholderColor: token("muted-foreground"),
          caretColor: token("ring"),
        }}
      />
    </View>
  );
}

const PILL_INSET = 3;
const PILL_R = radius.panel - PILL_INSET;
const PILL_BASE = 100;

export type SegmentedOption<T extends string> = {
  id: T;
  label: () => string;
  testID?: string;
  disabled?: () => boolean;
};

export type SegmentedPillProps<T extends string> = {
  indicatorTestID?: string;
  items: readonly SegmentedOption<T>[];
  value: () => T;
  onChange: (next: T) => void;
};

/** Horizontal segmented control whose concentric capsule slides to the chosen tab without stretching (A54). */
export function SegmentedPill<T extends string>(props: SegmentedPillProps<T>) {
  const pillLeft = createAnimatedValue(PILL_INSET);
  const pillRight = createAnimatedValue(PILL_INSET + PILL_R * 2 + 1);
  const pillShown = createAnimatedValue(0);

  const rects = new Map<T, { x: number; w: number }>();
  let placed = false;
  let animating = false;
  let moves = 0;
  let lastLeft = Number.NaN;
  let lastRight = Number.NaN;
  let lastValue: T = untracked(props.value);
  let animatedTarget: T | null = null;

  const snap = (id: T) => {
    const r = rects.get(id);
    if (!r) return;
    const left = r.x;
    const right = r.x + Math.max(PILL_R * 2 + 1, r.w);
    if (placed && !animating && lastLeft === left && lastRight === right) return;
    lastLeft = left;
    lastRight = right;
    pillLeft.set(left);
    pillRight.set(right);
    pillShown.set(1);
    placed = true;
    animating = false;
  };

  const animateTo = (from: T, to: T) => {
    const start = rects.get(from);
    const end = rects.get(to);
    if (!end) return;
    if (!start || !placed) {
      snap(to);
      return;
    }
    const moveId = ++moves;
    animating = true;
    const targetOf = () => {
      const latest = rects.get(to) ?? end;
      return { left: latest.x, right: latest.x + Math.max(PILL_R * 2 + 1, latest.w) };
    };
    const initial = targetOf();
    if (reduceMotion()) {
      void crossFade(pillShown, () => moveId === moves, () => {
        const t = targetOf();
        lastLeft = t.left;
        lastRight = t.right;
        pillLeft.set(t.left);
        pillRight.set(t.right);
      }).then(() => {
        if (moveId === moves) animating = false;
      });
      return;
    }
    const ms = duration("indicator");
    void Promise.all([slide(pillLeft, initial.left, ms), slide(pillRight, initial.right, ms)]).then(() => {
      if (moveId === moves) snap(to);
    });
  };

  effect(() => {
    const next = props.value();
    untracked(() => {
      if (next === lastValue) return;
      const prev = lastValue;
      lastValue = next;
      if (animatedTarget === next) {
        animatedTarget = null;
        animateTo(prev, next);
      } else {
        ++moves;
        animating = false;
        snap(next);
      }
    });
  });

  cleanup(() => {
    ++moves;
  });

  const updateRect = (id: T, x: number, w: number) => {
    const prev = rects.get(id);
    if (prev && prev.x === x && prev.w === w) return;
    rects.set(id, { x, w });
    if (id !== props.value()) return;
    if (!placed || !animating) {
      ++moves;
      snap(id);
    }
  };

  const trackBg = () => (colorScheme() === "dark" ? token("card") : token("muted"));
  const capsuleBg = () => (colorScheme() === "dark" ? token("background") : token("card"));
  const part = { position: "absolute", top: PILL_INSET, bottom: PILL_INSET, left: 0 } as const;

  return (
    <View
      role="tablist"
      style={{
        position: "relative",
        flexDirection: "row",
        alignSelf: "flex-start",
        maxWidth: "100%",
        padding: PILL_INSET,
        borderRadius: radius.panel,
        backgroundColor: trackBg(),
        borderWidth: 1,
        borderColor: hairline(),
      }}
    >
      <View
        testID={props.indicatorTestID}
        accessibilityElementsHidden={true}
        importantForAccessibility="no-hide-descendants"
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, opacity: pillShown, pointerEvents: "none" }}
      >
        <View style={{ ...part, width: PILL_R * 2, borderRadius: PILL_R, backgroundColor: capsuleBg(), translate: [pillLeft, 0] }} />
        <View
          style={{
            ...part,
            width: PILL_BASE,
            backgroundColor: capsuleBg(),
            transformOrigin: "0px 50%",
            translate: [pillLeft.add(PILL_R), 0],
            scale: [pillRight.sub(pillLeft).sub(PILL_R * 2).div(PILL_BASE), 1],
          }}
        />
        <View
          style={{
            ...part,
            width: PILL_R * 2,
            borderRadius: PILL_R,
            backgroundColor: capsuleBg(),
            translate: [pillRight.sub(PILL_R * 2), 0],
          }}
        />
      </View>
      {props.items.map((item) => {
        const active = () => props.value() === item.id;
        const off = () => Boolean(item.disabled?.());
        return (
          <View
            testID={item.testID}
            role="tab"
            focusable={!off()}
            disabled={off()}
            accessibilityLabel={item.label()}
            accessibilityState={{ selected: active(), disabled: off() }}
            onPress={() => {
              if (off() || active()) return;
              const before = untracked(props.value);
              animatedTarget = item.id;
              props.onChange(item.id);
              if (untracked(props.value) === before) animatedTarget = null;
            }}
            onLayout={(e) => updateRect(item.id, e.bounds.origin.x, e.bounds.size.width)}
            hoverStyle={active() || off() ? undefined : { opacity: 0.85 }}
            focusVisibleStyle={{ borderWidth: 2, borderColor: token("ring") }}
            style={{
              minHeight: platform.desktop ? space(7) : space(9),
              paddingHorizontal: platform.desktop ? space(3) : space(4),
              alignItems: "center",
              justifyContent: "center",
              borderRadius: PILL_R,
              zIndex: 1,
              opacity: off() ? dim : 1,
              ...tactile("opacity"),
            }}
          >
            <Text
              class={active() ? "text-foreground" : "text-muted-foreground"}
              style={{
                fontSize: type.smallStrong.size,
                lineHeight: type.smallStrong.line,
                fontWeight: active() ? type.smallStrong.weight : type.small.weight,
                numberOfLines: 1,
              }}
            >
              {item.label()}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

const PILL_CHECK_H = platform.desktop ? space(7) : space(8);
const PILL_DOT = 4;

export type TogglePillProps = {
  ref?: (el: ViewRef | undefined) => void;
  testID: string;
  label: string;
  checked: () => boolean;
  disabled: () => boolean;
  onChange: (next: boolean) => void;
  /** When true, pressing opens an attached menu (`role="button"`) instead of toggling directly. */
  menuMode?: () => boolean;
  expanded?: () => boolean;
  onMenuPress?: () => void;
  onLayout?: (e: { bounds: { size: { width: number; height: number } } }) => void;
  shellOpacity?: () => AnimatedNode | number;
};

/** Tactile Orthographic toggle pill (`role="checkbox"` or menu trigger `role="button"`): precision LED pip + Inter label on a strict 4 px grid. */
export function TogglePill(props: TogglePillProps) {
  const on = () => props.checked();
  const off = () => props.disabled();
  const asMenu = () => Boolean(props.menuMode?.());

  return (
    <View style={{ opacity: props.shellOpacity ? props.shellOpacity() : off() ? dim : 1, ...tactile("opacity") }}>
      <View
        ref={props.ref}
        testID={props.testID}
        role={asMenu() ? "button" : "checkbox"}
        accessibilityLabel={props.label}
        accessibilityState={asMenu() ? { expanded: Boolean(props.expanded?.()), disabled: off() } : { checked: on(), disabled: off() }}
        disabled={off()}
        focusable={!off()}
        hitSlop={platform.desktop ? undefined : 4}
        onLayout={props.onLayout}
        onPress={() => {
          if (off()) return;
          if (asMenu()) props.onMenuPress?.();
          else props.onChange(!on());
        }}
        activeStyle={!off() ? press() : undefined}
        focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: 1 }}
        style={{
          height: row.control,
          justifyContent: "center",
          borderRadius: radius.control,
          ...tactile("opacity, transform"),
        }}
      >
        <View
          hoverStyle={!off() ? { backgroundColor: rowHover() } : undefined}
          style={{
            height: PILL_CHECK_H,
            flexDirection: "row",
            alignItems: "center",
            gap: space(1),
            paddingHorizontal: space(2),
            borderRadius: radius.control,
            ...tactile("background-color"),
          }}
        >
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={{
              width: PILL_DOT,
              height: PILL_DOT,
              borderRadius: PILL_DOT / 2,
              backgroundColor: on() ? token("accent") : token("ely-led-off"),
              ...tactile("background-color"),
            }}
          />
          <Text
            class={on() ? "text-foreground" : "text-muted-foreground"}
            style={{
              fontSize: type.small.size,
              lineHeight: type.small.line,
              fontWeight: on() ? type.smallStrong.weight : type.small.weight,
              numberOfLines: 1,
            }}
          >
            {props.label}
          </Text>
        </View>
      </View>
    </View>
  );
}
