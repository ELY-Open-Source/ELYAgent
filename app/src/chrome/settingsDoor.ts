import { setAccessibilityFocus, signal, type ViewRef } from "nsh";
import { createSettingsNav, type SettingsTab } from "../settings/SettingsNav";

/** Opens and closes Settings for the app: which page, on a phone whether it covers the directory, and the machine a page is asked to show, which any close forgets. */
export function createSettingsDoor(deps: { desktop: boolean; machine: () => string | null }) {
  const settings = createSettingsNav({ onEscape: () => closeSettings(true) });
  const settingsPageOpen = signal(false);
  const settingsMachine = signal<string | null>(null);
  let button: ViewRef | undefined;
  const refocus = () => {
    if (!button) return;
    button.focus();
    setAccessibilityFocus(button);
  };
  const closeSettings = (restoreFocus: boolean, immediate = false) => {
    settingsPageOpen.set(false);
    settingsMachine.set(null);
    settings.close(restoreFocus ? refocus : undefined, immediate);
  };
  const openPage = (tab: SettingsTab, machine: string | null = null) => {
    if (machine !== null) settingsMachine.set(machine);
    if (settings.wanted()) settings.select(tab);
    else settings.show(tab);
  };
  const openConnectionSettings = () => {
    openPage("connection");
    if (!deps.desktop) settingsPageOpen.set(true);
  };
  /** The agents page of the machine the new session goes to. */
  const openAgentsSettings = () => {
    settingsMachine.set(deps.machine());
    openPage("agents");
  };
  const toggleSettings = () => {
    if (settings.wanted()) return closeSettings(true);
    settingsPageOpen.set(false);
    settings.show();
  };
  return { settings, settingsPageOpen, settingsMachine, settingsButton: (ref: ViewRef) => (button = ref), closeSettings, openPage, openConnectionSettings, openAgentsSettings, toggleSettings };
}
