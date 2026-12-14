import { cleanup, createAnimatedValue, effect, reduceMotion, setAccessibilityFocus, signal, untracked, View, type ViewRef, type ViewStyle } from "nsh";
import { t } from "nsh/i18n";
import { TogglePill } from "../settings/controls";
import { crossFade, curve, duration, late } from "../ui/motion";
import { dim } from "../ui/tokens";
import { MenuPanel, menuSide, spotOf, type PickerItem } from "./Picker";

export type GoalControlProps = {
  sessionKey: () => string;
  locked: () => boolean;
  checked: () => boolean;
  running: () => boolean;
  disabled: () => boolean;
  onToggle: (on: boolean) => void;
  onReplace: () => void;
  style?: ViewStyle;
};

/** Goal toggle pill: direct checkbox on drafts or when Goal is off; shared-bounds Replace / Turn off menu when Goal is active on an existing session. */
export function GoalControl(props: GoalControlProps) {
  const open = signal(false);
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
    shell.set(1);
    reveal.set(1);
    open.set(false);
  };

  const setOpen = (next: boolean, refocus: boolean) => {
    if (next && !canOpen()) return;
    if (next === target) return;
    target = next;
    const id = ++moves;
    if (reduceMotion()) {
      void crossFade(shell, () => id === moves, () => {
        if (next && !canOpen()) {
          target = false;
          return;
        }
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
      void late(reveal, duration("sheet"));
    } else {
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
    const ok = canOpen();
    if (nextKey !== lastKey) {
      lastKey = nextKey;
      resetClosed();
      return;
    }
    if (!ok) resetClosed();
  });
  cleanup(() => {
    disposeLocate();
    resetClosed();
  });

  const items = (): readonly PickerItem[] => [
    { value: "replace", label: t("composer.goal.replace"), disabled: props.running() },
    { value: "off", label: t("composer.goal.off") },
  ];

  const choose = (val: string) => {
    setOpen(false, true);
    if (val === "replace") props.onReplace();
    else if (val === "off") props.onToggle(false);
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
        shellOpacity={() => (open() ? 0 : !props.disabled() ? shell : dim)}
        style={props.style}
      />
      {open() ? (
        <MenuPanel
          testID="composer-goal"
          sharedId="composer-goal"
          label={() => t("composer.goal")}
          items={items}
          value={() => null}
          anchor={trigger}
          box={box}
          side={() => menuSide(spot())}
          onPosition={() => void reposition()}
          shell={shell}
          reveal={reveal}
          placement="top"
          showCheck={false}
          onChoose={choose}
          onClose={() => setOpen(false, true)}
        />
      ) : null}
    </View>
  );
}
