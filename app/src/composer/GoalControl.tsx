import { cleanup, createAnimatedValue, effect, reduceMotion, setAccessibilityFocus, signal, untracked, View, type ViewRef, type ViewStyle } from "nsh";
import { t } from "nsh/i18n";
import type { GoalLimit } from "../protocol/GoalLimit";
import { TogglePill } from "../settings/controls";
import { crossFade, curve, duration, promptReveal } from "../ui/motion";
import { dim } from "../ui/tokens";
import { MenuPanel, menuSide, spotOf, type PickerItem } from "./Picker";

const TURNS = [20, 50, 100];
const MILLION = 1_000_000;
const BUDGETS = [1, 5, 20].map((m) => m * MILLION);

/** The presets plus the limit in force when it is not one of them, in order. */
function withCurrent(presets: readonly number[], current: number | undefined): number[] {
  return current && !presets.includes(current) ? [...presets, current].sort((a, b) => a - b) : [...presets];
}

export type GoalControlProps = {
  sessionKey: () => string;
  locked: () => boolean;
  checked: () => boolean;
  running: () => boolean;
  disabled: () => boolean;
  online?: () => boolean;
  onToggle: (on: boolean) => void;
  onReplace: () => void;
  limit: () => GoalLimit | null;
  onLimit: (limit: GoalLimit) => void;
  style?: ViewStyle;
};

/** Goal toggle pill: direct checkbox on drafts or when Goal is off; shared-bounds Replace / Turn off menu when Goal is active on an existing session. */
export function GoalControl(props: GoalControlProps) {
  const open = signal(false);
  const closing = signal(false);
  const box = signal({ width: 0, height: 0 });
  const shell = createAnimatedValue(1);
  const reveal = createAnimatedValue(1);
  let trigger: ViewRef | undefined;
  const { spot, locate, reposition, cancel: cancelLocate, dispose: disposeLocate } = spotOf(() => trigger);
  let moves = 0;
  let target = false;

  const menuMode = () => props.locked() && props.checked();
  const canOpen = () => !props.disabled() && menuMode();

  const restoreFocus = () => {
    if (props.disabled() || !trigger) return;
    trigger.focus();
    setAccessibilityFocus(trigger);
  };

  const resetClosed = () => {
    ++moves;
    cancelLocate();
    target = false;
    closing.set(false);
    shell.set(1);
    reveal.set(1);
    open.set(false);
  };

  const setOpen = (next: boolean, refocus: boolean) => {
    if (next && !canOpen()) return;
    if (next === target) return;
    target = next;
    closing.set(!next && reduceMotion());
    const id = ++moves;
    if (reduceMotion()) {
      void crossFade(shell, () => id === moves, () => {
        if (next && !canOpen()) {
          target = false;
          return;
        }
        closing.set(false);
        reveal.set(1);
        open.set(next);
        if (!next && refocus) restoreFocus();
      });
      return;
    }
    shell.set(1);
    if (next) {
      reveal.set(0);
      open.set(true);
      void promptReveal(reveal, duration("sheet"));
    } else {
      closing.set(false);
      open.set(false);
      if (refocus) restoreFocus();
    }
  };

  const toggleMenu = () => {
    if (!canOpen()) return;
    void locate(() => {
      if (canOpen()) setOpen(!target, true);
    });
  };

  let lastKey = untracked(props.sessionKey);
  effect(() => {
    const nextKey = props.sessionKey();
    const online = props.online ? props.online() : true;
    const ok = canOpen();
    if (nextKey !== lastKey) {
      lastKey = nextKey;
      resetClosed();
      return;
    }
    if (!online) {
      resetClosed();
      return;
    }
    if (!ok) {
      cancelLocate();
      if (target) resetClosed();
    }
  });
  cleanup(() => {
    disposeLocate();
    resetClosed();
  });

  const items = (): readonly PickerItem[] => {
    const turns = t("composer.goal.turns");
    const tokens = t("composer.goal.tokens");
    return [
      { value: "replace", label: t("composer.goal.replace"), disabled: props.running() },
      { value: "off", label: t("composer.goal.off") },
      { value: "turns:0", label: t("composer.goal.unlimited"), group: turns },
      ...withCurrent(TURNS, props.limit()?.turns).map((n) => ({ value: `turns:${n}`, label: t("composer.goal.turns_n", { n }), group: turns })),
      { value: "tokens:0", label: t("composer.goal.unlimited"), group: tokens },
      ...withCurrent(BUDGETS, props.limit()?.tokens).map((n) => ({ value: `tokens:${n}`, label: t("composer.goal.tokens_n", { m: n / MILLION }), group: tokens })),
    ];
  };
  const chosen = () => [`turns:${props.limit()?.turns ?? 0}`, `tokens:${props.limit()?.tokens ?? 0}`];

  const choose = (val: string) => {
    if (!target) return;
    setOpen(false, true);
    const [kind, amount] = val.split(":");
    const n = Number(amount) || undefined;
    if (val === "replace") props.onReplace();
    else if (val === "off") props.onToggle(false);
    else if (kind === "turns") props.onLimit({ turns: n, tokens: props.limit()?.tokens });
    else if (kind === "tokens") props.onLimit({ turns: props.limit()?.turns, tokens: n });
  };

  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));

  return (
    <View>
      <TogglePill
        ref={(r) => (trigger = r)}
        testID="composer-goal"
        label={t("composer.goal")}
        checked={props.checked}
        disabled={props.disabled}
        menuMode={menuMode}
        expanded={open}
        onChange={props.onToggle}
        onMenuPress={toggleMenu}
        sharedBounds={() => (menuMode() && !open() ? "composer-goal" : undefined)}
        sharedTransition={transition}
        onLayout={(e) => box.set(e.bounds.size)}
        shellOpacity={() => (open() ? 0 : !props.disabled() ? shell : shell.interpolate({ inputRange: [0, 1], outputRange: [0, dim] }))}
        style={props.style}
      />
      {open() ? (
        <MenuPanel
          testID="composer-goal"
          sharedId="composer-goal"
          label={() => t("composer.goal")}
          items={items}
          value={chosen}
          anchor={trigger}
          box={box}
          side={() => menuSide(spot())}
          onPosition={() => void reposition()}
          shell={shell}
          reveal={reveal}
          placement="top"
          closing={closing}
          onChoose={choose}
          onClose={() => setOpen(false, true)}
        />
      ) : null}
    </View>
  );
}
