import { cleanup, View, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { TogglePill } from "../settings/controls";
import { createMenu, MenuPanel, type PickerItem } from "./Picker";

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
};

/** Swarm toggle pill: direct checkbox on drafts or when turning Swarm off; shared-bounds workflow chooser when enabling Swarm mid-session (with empty-catalog recovery). */
export function SwarmControl(props: SwarmControlProps) {
  const chooseMode = () => props.locked() && !props.checked() && props.canEditExisting();
  const canOpen = () => chooseMode() && props.items().length > 0;
  const canRecover = () => chooseMode() && props.items().length === 0 && Boolean(props.onRefreshWorkflows) && (props.canRecover ? props.canRecover() : true);
  const menuMode = () => chooseMode() && (canOpen() || canRecover());

  const pillDisabled = () => {
    if (!props.locked()) return props.disabled();
    if (props.checked()) return !props.canEditExisting();
    return !canOpen() && !canRecover();
  };

  const menu = createMenu({
    canOpen,
    onOpen: props.onRefresh,
    onClosed: (focus) => {
      if (!pillDisabled()) focus();
    },
    resetKey: props.sessionKey,
    online: props.online,
  });
  const items = menu.hold(() => props.items());
  cleanup(() => props.triggerRef?.(undefined));

  const choose = (workflow: string) => {
    if (!menu.wanted()) return;
    menu.close();
    props.onSessionSwarm(workflow);
  };

  const onChange = (next: boolean) => {
    if (!props.locked()) {
      props.onDraftToggle(next);
      return;
    }
    if (!next && props.canEditExisting()) props.onSessionSwarm(null);
  };

  return (
    <View>
      <TogglePill
        ref={(r) => {
          menu.ref(r);
          props.triggerRef?.(r);
        }}
        testID="composer-swarm"
        label={t("composer.swarm")}
        checked={props.checked}
        disabled={pillDisabled}
        menuMode={menuMode}
        expanded={menu.open}
        onChange={onChange}
        onMenuPress={() => (canRecover() ? props.onRefreshWorkflows?.() : menu.toggle())}
        onLayout={(e) => menu.box.set(e.bounds.size)}
        shellOpacity={() => menu.pill(pillDisabled())}
      />
      {menu.open() ? <MenuPanel testID="composer-swarm" label={() => t("composer.workflow")} items={items} value={() => null} menu={menu} placement="top" showCheck={false} onChoose={choose} /> : null}
    </View>
  );
}
