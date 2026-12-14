import { cleanup, createAnimatedValue, effect, reduceMotion, setAccessibilityFocus, signal, untracked, View, type ViewRef, type ViewStyle } from "nsh";
import { t } from "nsh/i18n";
import { TogglePill } from "../settings/controls";
import { crossFade, curve, duration, promptReveal } from "../ui/motion";
import { dim } from "../ui/tokens";
import { MenuPanel, menuSide, spotOf, type PickerItem } from "./Picker";

export type SwarmControlProps = {
  sessionKey: () => string;
  locked: () => boolean;
  checked: () => boolean;
  disabled: () => boolean;
  online?: () => boolean;
  canEditExisting: () => boolean;
  items: () => readonly PickerItem[];
  canRecover?: () => boolean;
  onRefresh?: () => void;
  onRefreshWorkflows?: () => void;
  onDraftToggle: (on: boolean) => void;
  onSessionSwarm: (workflow: string | null) => void;
  /** Exposes the Swarm pill ref so a vanishing workflow menu can return keyboard focus to it. */
  triggerRef?: (el: ViewRef | undefined) => void;
  style?: ViewStyle;
};

/** Swarm toggle pill: direct checkbox on drafts or when turning Swarm off; shared-bounds workflow chooser when enabling Swarm mid-session (with empty-catalog recovery). */
export function SwarmControl(props: SwarmControlProps) {
  const open = signal(false);
  const closing = signal(false);
  const box = signal({ width: 0, height: 0 });
  const shell = createAnimatedValue(1);
  const reveal = createAnimatedValue(1);
  let trigger: ViewRef | undefined;
  const { spot, locate, reposition, cancel: cancelLocate, dispose: disposeLocate } = spotOf(() => trigger);
  let moves = 0;
  let target = false;

  const chooseMode = () => props.locked() && !props.checked() && props.canEditExisting();
  const canOpen = () => chooseMode() && props.items().length > 0;
  const canRecover = () => chooseMode() && props.items().length === 0 && Boolean(props.onRefreshWorkflows) && (props.canRecover ? props.canRecover() : true);
  const menuMode = () => chooseMode() && (canOpen() || canRecover());

  const pillDisabled = () => {
    if (!props.locked()) return props.disabled();
    if (props.checked()) return !props.canEditExisting();
    return !canOpen() && !canRecover();
  };

  const restoreFocus = () => {
    if (pillDisabled() || !trigger) return;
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
    if (next) props.onRefresh?.();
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

  const onMenuPress = () => {
    if (canRecover()) {
      props.onRefreshWorkflows?.();
      return;
    }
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
    props.triggerRef?.(undefined);
    disposeLocate();
    resetClosed();
  });

  const choose = (workflow: string) => {
    if (!target) return;
    setOpen(false, true);
    props.onSessionSwarm(workflow);
  };

  const onChange = (next: boolean) => {
    if (!props.locked()) {
      props.onDraftToggle(next);
      return;
    }
    if (!next && props.canEditExisting()) props.onSessionSwarm(null);
  };

  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));

  return (
    <View>
      <TogglePill
        ref={(r) => {
          trigger = r;
          props.triggerRef?.(r);
        }}
        testID="composer-swarm"
        label={t("composer.swarm")}
        checked={props.checked}
        disabled={pillDisabled}
        menuMode={menuMode}
        expanded={open}
        onChange={onChange}
        onMenuPress={onMenuPress}
        sharedBounds={() => (canOpen() && !open() ? "composer-swarm" : undefined)}
        sharedTransition={transition}
        onLayout={(e) => box.set(e.bounds.size)}
        shellOpacity={() => (open() ? 0 : !pillDisabled() ? shell : shell.interpolate({ inputRange: [0, 1], outputRange: [0, dim] }))}
        style={props.style}
      />
      {open() ? (
        <MenuPanel
          testID="composer-swarm"
          sharedId="composer-swarm"
          label={() => t("composer.workflow")}
          items={props.items}
          value={() => null}
          anchor={trigger}
          box={box}
          side={() => menuSide(spot())}
          onPosition={() => void reposition()}
          shell={shell}
          reveal={reveal}
          placement="top"
          showCheck={false}
          closing={closing}
          onChoose={choose}
          onClose={() => setOpen(false, true)}
        />
      ) : null}
    </View>
  );
}
