import type { Signal } from "nsh";
import { t } from "nsh/i18n";
import type { History } from "../chrome/history";
import type { PanelMode } from "../panel/model";
import { LABEL as PANEL_LABEL } from "../panel/Tabs";
import type { Session } from "../protocol/Session";
import type { DeleteTarget } from "../session/DeleteDialog";
import { TAB_LABEL_KEY, type SettingsNav, type SettingsTab } from "../settings/SettingsNav";
import type { ThreadSelection } from "../tree/model";
import type { TreeControls } from "../tree/SessionTree";
import { menuOpen } from "../ui/escape";
import type { Command, Commands } from "./Palette";
import type { Recent } from "./recent";

export type AppCommandDeps = {
  selected: () => ThreadSelection | null;
  session: () => Session | null;
  online: () => boolean;
  canContinue: () => boolean;
  dockOpen: () => boolean;
  setDock: (open: boolean, mode?: PanelMode) => void;
  settings: SettingsNav;
  toggleSettings: () => void;
  canCreate: () => boolean;
  startNewSession: (at: null) => void;
  openAutomations: () => void;
  stopTurn: () => Promise<unknown>;
  resume: () => void;
  deleteTarget: Signal<DeleteTarget | null>;
  tree: () => TreeControls | undefined;
  palette: Signal<boolean>;
  recent: Pick<Recent, "others" | "step">;
  history: History;
  /** Saves a session as Markdown; absent where the system has no way to. */
  exportSession?: (target: { machine: string; session: Session }) => void;
  /** An export runs, and only one does at a time. */
  exporting?: () => boolean;
  /** Folds the sidebar away or brings it back. */
  toggleSidebar?: () => void;
};

/** The app's commands: what each is called now, when it can run, and the existing action it runs. */
export function appCommands(d: AppCommandDeps): Commands {
  const current = () => {
    const sel = d.selected();
    const s = d.session();
    return sel && s && d.online() ? { machine: sel.machine, session: s } : null;
  };
  const at = () => ({ machine: current()!.machine, session: current()!.session.id });
  const hasSession = () => d.selected() !== null && !d.settings.wanted();
  const listed = () => current() !== null && d.tree()?.shows(at().machine, at().session) === true;
  const dockTab = (mode: PanelMode): Command => ({ label: () => t(PANEL_LABEL[mode]), can: hasSession, run: () => d.setDock(true, mode) });
  const page = (tab: SettingsTab): Command => ({
    label: () => t("palette.settings.page", { page: t(TAB_LABEL_KEY[tab]) }),
    can: () => true,
    run: () => (d.settings.wanted() ? d.settings.select(tab) : d.settings.show(tab)),
  });
  return {
    palette: { label: () => t("palette.title"), can: () => true, run: () => d.palette.set(!d.palette()) },
    new: { label: () => t("session.new"), can: d.canCreate, run: () => d.startNewSession(null) },
    automations: { label: () => t("automations.title"), can: () => true, run: d.openAutomations },
    search: { label: () => t("tree.search"), can: () => !d.settings.wanted(), run: () => d.tree()?.search() },
    next_session: { label: () => t("command.next_session"), can: () => !menuOpen() && d.recent.others().length > 0, run: () => d.recent.step(1) },
    previous_session: { label: () => t("command.previous_session"), can: () => !menuOpen() && d.recent.others().length > 0, run: () => d.recent.step(-1) },
    back: { label: () => t("history.back"), can: () => !menuOpen() && d.history.can(-1), run: () => d.history.step(-1) },
    forward: { label: () => t("history.forward"), can: () => !menuOpen() && d.history.can(1), run: () => d.history.step(1) },
    sidebar: { label: () => t("command.sidebar"), can: () => d.toggleSidebar !== undefined && !d.settings.wanted(), run: () => d.toggleSidebar?.() },
    settings: { label: () => t("settings.title"), can: () => true, run: d.toggleSettings },
    panel: { label: () => t(d.dockOpen() ? "panel.close" : "panel.open"), can: hasSession, run: () => d.setDock(!d.dockOpen()) },
    changes: dockTab("changes"),
    files: dockTab("files"),
    workers: { ...dockTab("workers"), can: () => hasSession() && (d.session()?.workers?.length ?? 0) > 0 },
    followup: dockTab("followup"),
    stop: {
      label: () => t("composer.stop"),
      can: () => d.session()?.status === "running" && d.online(),
      run: () => void d.stopTurn().catch((e: unknown) => console.error(`app: stopping from a command failed: ${e}`)),
    },
    continue: { label: () => t("flow.continue"), can: () => d.session()?.status === "stuck" && d.canContinue(), run: d.resume },
    rename: { label: () => t("session.rename"), can: listed, run: () => d.tree()?.rename(at().machine, at().session) },
    pin: { label: () => t(d.session()?.pinned ? "session.unpin" : "session.pin"), can: () => current() !== null && !d.settings.wanted(), run: () => d.tree()?.update(at(), { pinned: !current()!.session.pinned }) },
    archive: {
      label: () => t(d.session()?.archived ? "session.unarchive" : "session.archive"),
      can: () => current() !== null && !d.settings.wanted(),
      run: () => d.tree()?.update(at(), { archived: !current()!.session.archived }),
    },
    export: { label: () => t("session.export"), can: () => d.exportSession !== undefined && !d.exporting?.() && current() !== null && !d.settings.wanted(), run: () => d.exportSession?.(current()!) },
    delete: { label: () => t("session.delete"), can: () => current() !== null, run: () => d.deleteTarget.set(current()) },
    "page:connection": page("connection"),
    "page:agents": page("agents"),
    "page:workflows": page("workflows"),
    "page:mcp": page("mcp"),
    "page:skills": page("skills"),
    "page:appearance": page("appearance"),
    "page:language": page("general"),
    "page:shortcuts": page("shortcuts"),
  };
}
