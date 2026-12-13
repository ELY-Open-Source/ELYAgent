import {
  colorScheme,
  createAnimatedValue,
  effect,
  platform,
  reduceMotion,
  signal,
  Text,
  token,
  untracked,
  View,
  type JSX,
  type ViewStyle,
} from "nsh";
import type { IconGlyph } from "ely/ui";
import { Icon, Input } from "../ui/kit";
import { duration, slide } from "../ui/motion";
import { dim, icon, row, space, type } from "../ui/tokens";

const SWITCH_W = platform.desktop ? 36 : 44;
const SWITCH_H = platform.desktop ? 20 : 24;
const SWITCH_KNOB = platform.desktop ? 14 : 18;
const SWITCH_INSET = 3;
const SWITCH_TRAVEL = SWITCH_W - SWITCH_KNOB - SWITCH_INSET * 2;
const KEY_H = platform.desktop ? row.control : space(10);
const KEY_R = space(2);

/** Subtle 1 px orthogonal hairline separating sidebar or controls without heavy black outlines. */
export function hairline(): string {
  const base = token("foreground").slice(0, 7);
  return colorScheme() === "dark" ? `${base}1C` : `${base}18`;
}

/** Hover fill on an elevated `bg-card` surface, tuned for both light and dark themes. */
export function rowHover(): string {
  return colorScheme() === "dark" ? `${token("foreground").slice(0, 7)}0F` : `${token("muted").slice(0, 7)}66`;
}

/** Keyboard focus fill on an elevated `bg-card` surface. */
export function rowFocus(): string {
  return colorScheme() === "dark" ? `${token("foreground").slice(0, 7)}1A` : `${token("muted").slice(0, 7)}99`;
}

/** Single-layer opaque `bg-card` settings group: separates from `bg-background` by surface elevation alone, never an outer border. */
export function SettingsGroup(props: { testID?: string; children?: JSX.Element; style?: ViewStyle }) {
  return (
    <View
      testID={props.testID}
      class="bg-card"
      style={{ borderRadius: token("radius"), overflow: "hidden", ...props.style }}
    >
      {props.children}
    </View>
  );
}

/** 1 px machined seam in canvas color between sibling rows inside a `SettingsGroup`. */
export function SettingsSeam() {
  return <View style={{ height: 1, backgroundColor: token("background") }} />;
}

export type SettingsRowProps = {
  testID?: string;
  label: string;
  children?: JSX.Element;
};

/** One horizontal setting row with a leading seam inside a `SettingsGroup`. */
export function SettingsRow(props: SettingsRowProps) {
  return (
    <View testID={props.testID}>
      <SettingsSeam />
      <View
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
            fontWeight: type.bodyStrong.weight,
          }}
        >
          {props.label}
        </Text>
        {props.children}
      </View>
    </View>
  );
}

export type ActionKeyProps = {
  testID?: string;
  label: string;
  variant?: "primary" | "subtle" | "danger";
  icon?: IconGlyph;
  disabled?: boolean;
  insideCard?: boolean;
  onPress: () => void;
};

/** Tactile Inter action button without forced ALL-CAPS or dashed disabled borders. */
export function ActionKey(props: ActionKeyProps) {
  const variant = () => props.variant ?? "subtle";
  const off = () => Boolean(props.disabled);

  const bg = () => {
    switch (variant()) {
      case "primary":
        return token("primary");
      case "subtle":
        return props.insideCard ? token("background") : token("card");
      case "danger":
        return "transparent";
    }
  };

  const hoverBg = () => {
    if (off()) return undefined;
    switch (variant()) {
      case "primary":
        return undefined;
      case "danger":
        return `${token("destructive").slice(0, 7)}1A`;
      case "subtle":
        return rowHover();
    }
  };

  const textClass = () => {
    switch (variant()) {
      case "primary":
        return "text-primary-foreground";
      case "danger":
        return "text-destructive";
      case "subtle":
        return "text-foreground";
    }
  };

  return (
    <View
      testID={props.testID}
      role="button"
      focusable={!off()}
      disabled={off()}
      hitSlop={platform.desktop ? undefined : 4}
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: off() }}
      onPress={() => {
        if (!off()) props.onPress();
      }}
      hoverStyle={hoverBg() ? { backgroundColor: hoverBg() } : off() ? undefined : { opacity: 0.88 }}
      activeStyle={off() ? undefined : { opacity: 0.72 }}
      focusVisibleStyle={{ borderWidth: 2, borderColor: token("ring") }}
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
        borderWidth: variant() === "subtle" ? 1 : 0,
        borderColor: variant() === "subtle" ? hairline() : "transparent",
        opacity: off() ? dim : 1,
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

export type ToggleSwitchProps = {
  testID?: string;
  checked: () => boolean;
  disabled?: () => boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
  onChange: (next: boolean) => void;
};

/** Pill switch with GPU-translated thumb, high-contrast accent track across all 10 themes, and `role="switch"`. */
export function ToggleSwitch(props: ToggleSwitchProps) {
  const pos = createAnimatedValue(untracked(props.checked) ? 1 : 0);
  let ready = false;
  effect(() => {
    const to = props.checked() ? 1 : 0;
    untracked(() => {
      if (!ready || reduceMotion()) {
        pos.set(to);
        ready = true;
        return;
      }
      void slide(pos, to, duration("indicator") * 0.55);
    });
  });

  const off = () => Boolean(props.disabled?.());
  const on = () => props.checked();
  const trackBg = () => (on() ? token("accent") : colorScheme() === "dark" ? token("background") : token("muted"));
  const knobBg = () => (on() ? token("accent-foreground") : colorScheme() === "dark" ? token("muted-foreground") : token("card"));

  return (
    <View
      testID={props.testID}
      role="switch"
      focusable={!off()}
      disabled={off()}
      hitSlop={platform.desktop ? 4 : 10}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ checked: on(), disabled: off() }}
      onPress={() => {
        if (!off()) props.onChange(!on());
      }}
      activeStyle={off() ? undefined : { opacity: 0.8 }}
      focusVisibleStyle={{ borderWidth: 2, borderColor: token("ring") }}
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
      }}
    >
      <View
        style={{
          width: SWITCH_KNOB,
          height: SWITCH_KNOB,
          borderRadius: SWITCH_KNOB / 2,
          backgroundColor: knobBg(),
          translate: [pos.interpolate({ inputRange: [0, 1], outputRange: [0, SWITCH_TRAVEL] }), 0],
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
  onChange: (value: string) => void;
  onSubmit?: () => void;
};

/** Clean single-line recessed Inter input without forced ALL-CAPS header labels. */
export function InlineInput(props: InlineInputProps) {
  const focused = signal(false);
  const off = () => Boolean(props.disabled);
  return (
    <View
      style={{
        minHeight: KEY_H,
        justifyContent: "center",
        paddingHorizontal: space(3),
        borderRadius: KEY_R,
        backgroundColor: props.insideCard ? token("background") : token("card"),
        borderWidth: 1,
        borderColor: focused() ? token("ring") : hairline(),
        opacity: off() ? dim : 1,
      }}
    >
      <Input
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        placeholder={props.placeholder}
        value={props.value()}
        disabled={off()}
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        onChange={(e) => props.onChange(e.value)}
        onSubmit={off() ? undefined : props.onSubmit}
        class="text-foreground"
        style={{
          fontSize: type.body.size,
          lineHeight: type.body.line,
          fontWeight: type.body.weight,
          placeholderColor: token("muted-foreground"),
          caretColor: token("ring"),
        }}
      />
    </View>
  );
}
