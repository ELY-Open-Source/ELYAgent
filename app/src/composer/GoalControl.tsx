import { View } from "nsh";
import { t } from "nsh/i18n";
import type { GoalLimit } from "../protocol/GoalLimit";
import { TogglePill } from "../settings/controls";
import { createMenu, MenuPanel, type PickerItem } from "./Picker";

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
};

/** Goal toggle pill: direct checkbox on drafts or when Goal is off; shared-bounds Replace / Turn off menu when Goal is active on an existing session. */
export function GoalControl(props: GoalControlProps) {
  const menuMode = () => props.locked() && props.checked();
  const menu = createMenu({
    canOpen: () => !props.disabled() && menuMode(),
    onClosed: (focus) => {
      if (!props.disabled()) focus();
    },
    resetKey: props.sessionKey,
    online: props.online,
  });

  const items = menu.hold((): readonly PickerItem[] => {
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
  });
  const chosen = menu.hold(() => [`turns:${props.limit()?.turns ?? 0}`, `tokens:${props.limit()?.tokens ?? 0}`]);

  const choose = (val: string) => {
    if (!menu.wanted()) return;
    menu.close();
    const [kind, amount] = val.split(":");
    const n = Number(amount) || undefined;
    if (val === "replace") props.onReplace();
    else if (val === "off") props.onToggle(false);
    else if (kind === "turns") props.onLimit({ turns: n, tokens: props.limit()?.tokens });
    else if (kind === "tokens") props.onLimit({ turns: props.limit()?.turns, tokens: n });
  };

  return (
    <View>
      <TogglePill
        ref={menu.ref}
        testID="composer-goal"
        label={t("composer.goal")}
        checked={props.checked}
        disabled={props.disabled}
        menuMode={menuMode}
        expanded={menu.open}
        onChange={props.onToggle}
        onMenuPress={menu.toggle}
        onLayout={(e) => menu.box.set(e.bounds.size)}
        shellOpacity={() => menu.pill(props.disabled())}
      />
      {menu.open() ? <MenuPanel testID="composer-goal" label={() => t("composer.goal")} items={items} value={chosen} menu={menu} placement="top" onChoose={choose} /> : null}
    </View>
  );
}
