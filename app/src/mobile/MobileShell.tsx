import {
  cleanup,
  createAnimatedValue,
  effect,
  keyboardFrame,
  reduceMotion,
  safeAreaInsets,
  signal,
  untracked,
  View,
  type JSX,
  type PanEvent,
} from "nsh";
import { BackHandler } from "nsh/mobile";
import { BottomDrawer, type BottomDrawerControl } from "../panel/BottomDrawer";
import { PANEL_MARGIN } from "../panel/model";
import type { SettingsNav, SettingsTab } from "../settings/Settings";
import { crossFade, duration, glide, land, late, nearer } from "../ui/motion";
import { isCompactHeight, space, type } from "../ui/tokens";

const PARALLAX = 0.28;

/** Decides whether a horizontal swipe-back drag pops the screen or springs back, projecting release velocity 0.2 s ahead (A7). */
export function swipeBackDecision(x: number, velocityX: number, width: number): "pop" | "stay" {
  const span = Math.max(1, width);
  return nearer(Math.max(0, x), velocityX, [0, span]) > 0 ? "pop" : "stay";
}

/** Coordinates 1:1 edge swipe-back, predictive back, and slide-in/out on one overlay layer with interruption-safe state. */
export function createSwipeLayer(getWidth: () => number, onPop: () => void, onStay?: () => void) {
  const x = createAnimatedValue(0);
  const shown = createAnimatedValue(1);
  const dragging = signal(false);
  const closing = signal(false);
  let moves = 0;

  const takeOver = () => {
    const id = ++moves;
    closing.set(false);
    shown.set(1);
    return id;
  };

  const reset = () => {
    takeOver();
    dragging.set(false);
    x.set(0);
  };

  const onStart = () => {
    takeOver();
    dragging.set(true);
  };

  const onEnd = (e: PanEvent) => {
    const id = takeOver();
    const w = Math.max(1, getWidth());
    const curX = Math.max(0, e.value?.x ?? e.translation.x);
    const pop = !e.cancelled && swipeBackDecision(curX, e.velocity.x, w) === "pop";
    if (!pop) {
      if (reduceMotion()) {
        void crossFade(shown, () => id === moves, () => {
          x.set(0);
          dragging.set(false);
          onStay?.();
        });
        return;
      }
      void land(x, 0, e.cancelled ? 0 : e.velocity.x).then(() => {
        if (id === moves) {
          dragging.set(false);
          onStay?.();
        }
      });
      return;
    }
    closing.set(true);
    if (reduceMotion()) {
      void crossFade(shown, () => id === moves, () => {
        x.set(0);
        dragging.set(false);
        closing.set(false);
        onPop();
      });
      return;
    }
    void land(x, w, e.velocity.x).then(() => {
      if (id === moves) {
        dragging.set(false);
        closing.set(false);
        x.set(0);
        onPop();
      }
    });
  };

  const animateIn = () => {
    const id = takeOver();
    const w = Math.max(1, getWidth());
    if (reduceMotion()) {
      x.set(0);
      dragging.set(false);
      shown.set(0);
      void shown.timing(1, { duration: 150 });
      return;
    }
    dragging.set(true);
    x.set(w);
    void glide(x, 0, duration("screen")).then(() => {
      if (id === moves) dragging.set(false);
    });
  };

  const animateOut = (after: () => void) => {
    if (closing()) return;
    const id = takeOver();
    const w = Math.max(1, getWidth());
    closing.set(true);
    if (reduceMotion()) {
      void crossFade(shown, () => id === moves, () => {
        x.set(0);
        dragging.set(false);
        closing.set(false);
        after();
      });
      return;
    }
    dragging.set(true);
    void glide(x, w, duration("screen")).then(() => {
      if (id === moves) {
        dragging.set(false);
        closing.set(false);
        x.set(0);
        after();
      }
    });
  };

  const setProgress = (progress: number) => {
    takeOver();
    const w = Math.max(1, getWidth());
    dragging.set(progress > 0);
    x.set(Math.max(0, Math.min(1, progress)) * w);
  };

  const cancelProgress = () => {
    const id = takeOver();
    if (reduceMotion()) {
      x.set(0);
      dragging.set(false);
      onStay?.();
      return;
    }
    void land(x, 0, 0).then(() => {
      if (id === moves) {
        dragging.set(false);
        onStay?.();
      }
    });
  };

  const dispose = () => {
    ++moves;
  };

  return { x, shown, dragging, closing, reset, onStart, onEnd, animateIn, animateOut, setProgress, cancelProgress, dispose };
}

export type MobileShellProps = {
  /** Whether Level 2 conversation/draft screen is currently open over Level 1 sessions list. */
  detailOpen: () => boolean;
  /** True when the open Level 2 screen is a new-session draft (hides BottomDrawer). */
  isDraft: () => boolean;
  /** True when a Swarm Worker overlay is open on top of the main thread. */
  isWorker: () => boolean;
  /** True when the Worker overlay opened via a shared element (title continuity) rather than a slide push. */
  workerHasShare?: () => boolean;
  /** True when Composer is visible at the bottom of the main thread. */
  showComposer: () => boolean;
  /** Active shared-element key while a title glides into the active header. */
  flying: () => string | null;
  /** Shared Settings navigation controller. */
  settings: SettingsNav;
  /** Whether Settings Level 2 (individual Settings page) is open over Settings Directory. */
  settingsPageOpen: () => boolean;
  /** Closes Level 2 main/draft back to Level 1 sessions list. */
  onDetailBack: () => void;
  /** Closes the Worker overlay back to the underlying main thread. */
  onWorkerBack: () => void;
  /** Closes Settings Level 1 directory back to Sessions list; `fromSwipe` skips exit fade. */
  onSettingsClose: (fromSwipe?: boolean) => void;
  /** Opens a specific Settings Level 2 page from Settings Directory. */
  onSettingsPageOpen: (tab: SettingsTab) => void;
  /** Closes Settings Level 2 page back to Settings Directory. */
  onSettingsPageBack: () => void;
  /** Renders Level 1 Sessions list (`SessionTree`). */
  list: (opts: { settingsRevealed: () => boolean }) => JSX.Element;
  /** Renders Level 2 Main/Draft Header (`ThreadHeader`), receiving the animated back trigger. */
  header: (opts: { onBack: () => void }) => JSX.Element;
  /** Optional Swarm Worker role bar shown below the main-thread header. */
  workerBar?: () => JSX.Element | null;
  /** Renders Level 2 Main thread conversation stream (`Flow` or null in draft). */
  flow: () => JSX.Element | null;
  /** Renders Level 2 Composer (`Composer`), receiving compact layout flag on tight landscape keyboards. */
  composer: (opts: { compact: () => boolean }) => JSX.Element | null;
  /** Renders Worker overlay Header (`ThreadHeader`), receiving the animated back trigger. */
  workerHeader: (opts: { onBack: () => void }) => JSX.Element;
  /** Renders Worker overlay conversation stream (`Flow`). */
  workerFlow: () => JSX.Element | null;
  /** Renders Follow-up slot inside BottomDrawer. */
  followup: () => JSX.Element | null;
  /** Renders Files slot inside BottomDrawer. */
  files: () => JSX.Element | null;
  /** Renders Settings Level 1 directory (`SettingsSidebar`). */
  settingsDir: (opts: {
    pageShare: (tab: SettingsTab) => string | undefined;
    pageReturnScale: ReturnType<typeof createAnimatedValue>;
    returningTab: () => SettingsTab | null;
    onOpenPage: (tab: SettingsTab) => void;
  }) => JSX.Element;
  /** Renders Settings Level 2 page (`SettingsPane`). */
  settingsPage: (opts: {
    onBack: () => void;
    titleShare: () => string | undefined;
    titleScale: ReturnType<typeof createAnimatedValue>;
    contentOpacity: ReturnType<typeof createAnimatedValue>;
  }) => JSX.Element;
  /** Optional soft-keyboard height override (defaults to `keyboardFrame().height`). */
  keyboardHeight?: () => number;
  /** Optional override for Android BackHandler (used by headless predictive-back tests). */
  back?: Pick<typeof BackHandler, "on">;
  /** Optional hook exposing live AnimatedValue offsets for headless transform tests. */
  onDebugOffsets?: (read: () => Promise<{ detail: number; worker: number; dir: number; page: number }>) => void;
};

export const SETTINGS_PAGE_SHARE = (tab: SettingsTab) => `settings:page:${tab}`;

/** Phone two-level navigation shell: Sessions <-> Thread <-> Worker and Settings Dir <-> Settings Page, with 1:1 edge swipe-back, BottomDrawer, and safe areas. */
export function MobileShell(props: MobileShellProps) {
  const insets = safeAreaInsets();
  const area = signal({ width: 390, height: 844 });
  const composerHeight = signal(0);
  const drawerOpen = signal(false);
  const returningTab = signal<SettingsTab | null>(null);

  const detailBg = createAnimatedValue(1);
  const detailBody = createAnimatedValue(1);
  const workerBg = createAnimatedValue(1);
  const workerBody = createAnimatedValue(1);
  const pageTitleScale = createAnimatedValue(1);
  const pageReturnScale = createAnimatedValue(1);
  const pageContentOpacity = createAnimatedValue(1);

  let drawerCtrl: BottomDrawerControl | null = null;
  let pageMoves = 0;
  let wasDetailOpen = untracked(props.detailOpen);
  let wasWorkerOpen = untracked(() => props.detailOpen() && props.isWorker());

  const width = () => area().width || 390;
  const kb = () => (props.keyboardHeight ? props.keyboardHeight() : keyboardFrame().height);
  const topPad = () => Math.max(0, insets().top);
  const leftPad = () => Math.max(0, insets().left);
  const rightPad = () => Math.max(0, insets().right);
  const bottomPad = () => (kb() > 0 ? 0 : Math.max(0, insets().bottom));
  const availableHeight = () => (area().height || 844) - topPad() - (kb() > 0 ? kb() : bottomPad());
  const tightHeight = () => isCompactHeight(availableHeight());

  const detailSwipe = createSwipeLayer(width, () => props.onDetailBack());
  const workerSwipe = createSwipeLayer(width, () => props.onWorkerBack());
  const settingsDirSwipe = createSwipeLayer(
    width,
    () => props.onSettingsClose(true),
    () => {
      if (props.settings.open()) props.settings.treeOpacity.set(0);
    },
  );
  const settingsPageSwipe = createSwipeLayer(width, () => finishCloseSettingsPage(true));

  props.onDebugOffsets?.(async () => ({
    detail: await detailSwipe.x.getValue(),
    worker: await workerSwipe.x.getValue(),
    dir: await settingsDirSwipe.x.getValue(),
    page: await settingsPageSwipe.x.getValue(),
  }));

  // Coordinate Level 2 main entrance (shared-element title vs draft push) and clean reset on external close.
  effect(() => {
    const open = props.detailOpen();
    if (open === wasDetailOpen) return;
    wasDetailOpen = open;
    untracked(() => {
      if (!open) {
        detailSwipe.reset();
        workerSwipe.reset();
        detailBg.set(1);
        detailBody.set(1);
        workerBg.set(1);
        workerBody.set(1);
        drawerOpen.set(false);
        return;
      }
      if (props.isDraft()) {
        detailBg.set(1);
        detailBody.set(1);
        detailSwipe.animateIn();
        return;
      }
      detailSwipe.reset();
      if (reduceMotion()) {
        detailBg.set(0);
        detailBody.set(0);
        void detailBg.timing(1, { duration: 150 });
        void detailBody.timing(1, { duration: 150 });
      } else {
        const ms = duration("sheet");
        detailBg.set(0);
        detailBody.set(0);
        void detailBg.timing(1, { duration: Math.round(ms * 0.45), easing: "easeOut" });
        void late(detailBody, ms);
      }
    });
  });

  // Coordinate Worker overlay entrance over the mounted main thread and clean reset on close.
  effect(() => {
    const open = props.detailOpen() && props.isWorker();
    if (open === wasWorkerOpen) return;
    wasWorkerOpen = open;
    untracked(() => {
      if (!open) {
        workerSwipe.reset();
        workerBg.set(1);
        workerBody.set(1);
        return;
      }
      if (!props.workerHasShare?.()) {
        workerBg.set(1);
        workerBody.set(1);
        workerSwipe.animateIn();
        return;
      }
      workerSwipe.reset();
      if (reduceMotion()) {
        workerBg.set(0);
        workerBody.set(0);
        void workerBg.timing(1, { duration: 150 });
        void workerBody.timing(1, { duration: 150 });
      } else {
        const ms = duration("sheet");
        workerBg.set(0);
        workerBody.set(0);
        void workerBg.timing(1, { duration: Math.round(ms * 0.45), easing: "easeOut" });
        void late(workerBody, ms);
      }
    });
  });

  // Clear any residual swipe/predictive-back offset whenever a Settings layer closes.
  effect(() => {
    if (!props.settingsPageOpen()) untracked(() => settingsPageSwipe.reset());
  });
  effect(() => {
    if (!props.settings.open() || !props.settings.navMounted()) untracked(() => settingsDirSwipe.reset());
  });

  const handleDetailBack = (fromPredictive = false) => {
    if (!props.detailOpen()) return;
    detailBg.set(1);
    detailBody.set(1);
    if (fromPredictive) {
      detailSwipe.reset();
      props.onDetailBack();
      return;
    }
    detailSwipe.animateOut(() => props.onDetailBack());
  };

  const handleWorkerBack = (fromPredictive = false) => {
    if (!props.detailOpen() || !props.isWorker()) return;
    workerBg.set(1);
    workerBody.set(1);
    if (fromPredictive) {
      workerSwipe.reset();
      props.onWorkerBack();
      return;
    }
    workerSwipe.animateOut(() => props.onWorkerBack());
  };

  const onDetailPanStart = () => {
    detailBg.set(1);
    detailBody.set(1);
    detailSwipe.onStart();
  };

  const onWorkerPanStart = () => {
    workerBg.set(1);
    workerBody.set(1);
    workerSwipe.onStart();
  };

  const onSettingsDirPanStart = () => {
    props.settings.treeOpacity.set(1);
    settingsDirSwipe.onStart();
  };

  const finishCloseSettingsPage = (fromSwipe: boolean) => {
    const tab = props.settings.tab();
    const id = ++pageMoves;
    settingsPageSwipe.reset();
    if (fromSwipe || reduceMotion()) {
      returningTab.set(null);
      pageReturnScale.set(1);
      props.onSettingsPageBack();
      return;
    }
    returningTab.set(tab);
    props.onSettingsPageBack();
    const ms = duration("screen");
    pageReturnScale.set(type.title.size / type.body.size);
    void glide(pageReturnScale, 1, ms).then(() => {
      if (id === pageMoves) returningTab.set(null);
    });
  };

  const openSettingsPage = (tab: SettingsTab) => {
    ++pageMoves;
    returningTab.set(null);
    settingsPageSwipe.reset();
    props.settings.navOpacity.set(1);
    props.onSettingsPageOpen(tab);
    if (reduceMotion()) {
      pageTitleScale.set(1);
      pageContentOpacity.set(0);
      void pageContentOpacity.timing(1, { duration: 150 });
      return;
    }
    const ms = duration("screen");
    pageTitleScale.set(type.body.size / type.title.size);
    pageContentOpacity.set(0);
    void glide(pageTitleScale, 1, ms);
    void late(pageContentOpacity, ms);
  };

  // Android hardware back button & predictive back gesture support.
  const backHandler = props.back ?? BackHandler;
  let predictiveCommitted = false;
  const stopBackPress = backHandler.on("press", () => {
    const fromPredictive = predictiveCommitted;
    predictiveCommitted = false;
    if (drawerCtrl?.isOpen()) {
      drawerCtrl.close();
      return true;
    }
    if (props.settingsPageOpen()) {
      finishCloseSettingsPage(fromPredictive);
      return true;
    }
    if (props.settings.wanted()) {
      settingsDirSwipe.reset();
      props.onSettingsClose(fromPredictive);
      return true;
    }
    if (props.detailOpen() && props.isWorker()) {
      handleWorkerBack(fromPredictive);
      return true;
    }
    if (props.detailOpen()) {
      handleDetailBack(fromPredictive);
      return true;
    }
    return false;
  });

  const stopBackProgress = backHandler.on("progress", (e) => {
    const active = props.settingsPageOpen()
      ? settingsPageSwipe
      : props.settings.wanted()
        ? settingsDirSwipe
        : props.detailOpen() && props.isWorker()
          ? workerSwipe
          : props.detailOpen()
            ? detailSwipe
            : null;
    if (!active || drawerCtrl?.isOpen()) return;
    if (active === detailSwipe) {
      detailBg.set(1);
      detailBody.set(1);
    } else if (active === workerSwipe) {
      workerBg.set(1);
      workerBody.set(1);
    } else if (active === settingsDirSwipe && (e.phase === "start" || e.phase === "move")) {
      props.settings.treeOpacity.set(1);
    }
    if (e.phase === "start" || e.phase === "move") {
      predictiveCommitted = false;
      active.setProgress(e.progress);
    } else if (e.phase === "cancel") {
      predictiveCommitted = false;
      active.cancelProgress();
    } else if (e.phase === "end") {
      predictiveCommitted = true;
      active.setProgress(e.progress);
    }
  });

  cleanup(() => {
    ++pageMoves;
    stopBackPress();
    stopBackProgress();
    detailSwipe.dispose();
    workerSwipe.dispose();
    settingsDirSwipe.dispose();
    settingsPageSwipe.dispose();
  });

  const listCovered = () => props.detailOpen() || props.settings.open();
  const dirCovered = () => props.settingsPageOpen();
  const activeTopSwipeX = () => (props.settings.open() ? settingsDirSwipe.x : detailSwipe.x);
  const activeTopDragging = () => (props.settings.open() ? settingsDirSwipe.dragging() : detailSwipe.dragging());
  const detailCanSwipe = () => !drawerOpen() && !props.settings.wanted() && !props.isWorker();
  const workerCanSwipe = () => !drawerOpen() && !props.settings.wanted();
  const dirCanSwipe = () => props.settings.wanted() && !dirCovered();

  return (
    <View testID="mobile-root" class="flex-1 bg-background" style={{ position: "relative", overflow: "hidden" }} onLayout={(e) => area.set(e.bounds.size)}>
      {/* Level 1: Sessions list (always mounted underneath for continuous parallax reveal and preserved scroll state). */}
      <View
        testID="mobile-list"
        accessibilityElementsHidden={listCovered() && !activeTopDragging()}
        importantForAccessibility={listCovered() && !activeTopDragging() ? "no-hide-descendants" : "auto"}
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          paddingTop: topPad() + space(2),
          paddingLeft: leftPad() + space(3),
          paddingRight: rightPad() + space(3),
          paddingBottom: bottomPad() + space(2),
          pointerEvents: listCovered() ? "none" : "auto",
          translate: [
            activeTopDragging()
              ? activeTopSwipeX().interpolate({
                  inputRange: [0, Math.max(1, width())],
                  outputRange: [-Math.round(width() * PARALLAX), 0],
                  extrapolate: "clamp",
                })
              : 0,
            0,
          ],
        }}
      >
        {props.list({ settingsRevealed: () => settingsDirSwipe.dragging() })}
      </View>

      {/* Subtle scrim revealed only while dragging a Level 2 screen back over Level 1. */}
      {activeTopDragging() ? (
        <View
          accessibilityElementsHidden={true}
          importantForAccessibility="no-hide-descendants"
          class="bg-foreground"
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: props.settings.open() ? 29 : 1,
            pointerEvents: "none",
            opacity: activeTopSwipeX().interpolate({
              inputRange: [0, Math.max(1, width())],
              outputRange: [0.16, 0],
              extrapolate: "clamp",
            }),
          }}
        />
      ) : null}

      {/* Level 2: Main thread conversation or New-session Draft screen (stays mounted under Worker overlay). */}
      {props.detailOpen() ? (
        <View
          testID="mobile-detail"
          accessibilityElementsHidden={props.settings.wanted() || (props.isWorker() && !workerSwipe.dragging())}
          importantForAccessibility={props.settings.wanted() || (props.isWorker() && !workerSwipe.dragging()) ? "no-hide-descendants" : "auto"}
          pan={detailCanSwipe() ? { x: detailSwipe.x } : undefined}
          panActivation={detailCanSwipe() ? { edge: "left" } : undefined}
          onPanStart={detailCanSwipe() ? onDetailPanStart : undefined}
          onPanEnd={detailCanSwipe() ? detailSwipe.onEnd : undefined}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: props.flying() !== null && !props.isWorker() ? 4 : 2,
            opacity: detailSwipe.shown,
            pointerEvents: props.settings.wanted() || props.isWorker() || detailSwipe.closing() ? "none" : "auto",
            translate: [
              workerSwipe.dragging()
                ? workerSwipe.x.interpolate({
                    inputRange: [0, Math.max(1, width())],
                    outputRange: [-Math.round(width() * PARALLAX), 0],
                    extrapolate: "clamp",
                  })
                : detailSwipe.x.interpolate({
                    inputRange: [0, Math.max(1, width())],
                    outputRange: [0, Math.max(1, width())],
                    extrapolate: "clamp",
                  }),
              0,
            ],
          }}
        >
          <View
            accessibilityElementsHidden={true}
            importantForAccessibility="no-hide-descendants"
            class="bg-background"
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, opacity: detailBg, pointerEvents: "none" }}
          />
          <View
            class="flex-1"
            style={{
              paddingTop: topPad(),
              paddingLeft: leftPad(),
              paddingRight: rightPad(),
              paddingBottom: kb(),
              minHeight: 0,
            }}
          >
            {props.header({ onBack: () => handleDetailBack(false) })}
            {!props.isDraft() && !(kb() > 0 && tightHeight()) && props.workerBar ? (
              <View style={{ opacity: detailBody }}>{props.workerBar()}</View>
            ) : null}
            <View class="flex-1" style={{ minHeight: 0, opacity: detailBody }}>
              {props.flow()}
            </View>
            {props.showComposer() ? (
              <View
                style={{ paddingBottom: bottomPad(), opacity: detailBody }}
                onLayout={(e) => composerHeight.set(e.bounds.size.height)}
              >
                {props.composer({ compact: tightHeight })}
              </View>
            ) : (
              <View style={{ height: bottomPad() }} />
            )}
          </View>
        </View>
      ) : null}

      {/* Scrim over main thread while dragging Worker overlay back. */}
      {props.detailOpen() && props.isWorker() && workerSwipe.dragging() ? (
        <View
          accessibilityElementsHidden={true}
          importantForAccessibility="no-hide-descendants"
          class="bg-foreground"
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: 3,
            pointerEvents: "none",
            opacity: workerSwipe.x.interpolate({
              inputRange: [0, Math.max(1, width())],
              outputRange: [0.16, 0],
              extrapolate: "clamp",
            }),
          }}
        />
      ) : null}

      {/* Level 2B: Swarm Worker thread overlay over the mounted main thread for 1:1 continuous swipe-back reveal. */}
      {props.detailOpen() && props.isWorker() ? (
        <View
          testID="mobile-worker"
          accessibilityElementsHidden={props.settings.wanted()}
          importantForAccessibility={props.settings.wanted() ? "no-hide-descendants" : "auto"}
          pan={workerCanSwipe() ? { x: workerSwipe.x } : undefined}
          panActivation={workerCanSwipe() ? { edge: "left" } : undefined}
          onPanStart={workerCanSwipe() ? onWorkerPanStart : undefined}
          onPanEnd={workerCanSwipe() ? workerSwipe.onEnd : undefined}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: props.flying() !== null && props.isWorker() ? 6 : 4,
            opacity: workerSwipe.shown,
            pointerEvents: props.settings.wanted() || workerSwipe.closing() ? "none" : "auto",
            translate: [
              workerSwipe.x.interpolate({
                inputRange: [0, Math.max(1, width())],
                outputRange: [0, Math.max(1, width())],
                extrapolate: "clamp",
              }),
              0,
            ],
          }}
        >
          <View
            accessibilityElementsHidden={true}
            importantForAccessibility="no-hide-descendants"
            class="bg-background"
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, opacity: workerBg, pointerEvents: "none" }}
          />
          <View
            class="flex-1"
            style={{
              paddingTop: topPad(),
              paddingLeft: leftPad(),
              paddingRight: rightPad(),
              paddingBottom: bottomPad(),
              minHeight: 0,
            }}
          >
            {props.workerHeader({ onBack: () => handleWorkerBack(false) })}
            <View class="flex-1" style={{ minHeight: 0, opacity: workerBody }}>
              {props.workerFlow()}
            </View>
          </View>
        </View>
      ) : null}

      {/* Floating Follow-up / Files bottom drawer sits above both Main and Worker layers, below Settings. */}
      {props.detailOpen() && !props.isDraft() && !props.settings.wanted() ? (
        <BottomDrawer
          area={area}
          fabBottom={() => (!props.isWorker() && props.showComposer() ? composerHeight() : bottomPad()) + kb() + PANEL_MARGIN}
          keyboardHeight={kb}
          onControl={(c) => (drawerCtrl = c)}
          onOpenChange={(open) => drawerOpen.set(open)}
          followup={props.followup}
          files={props.files}
        />
      ) : null}

      {/* Settings Level 1: Settings directory (5 pages) over Sessions list. */}
      {props.settings.navMounted() ? (
        <View
          testID="mobile-settings-dir"
          accessibilityElementsHidden={!props.settings.wanted() || (dirCovered() && !settingsPageSwipe.dragging())}
          importantForAccessibility={!props.settings.wanted() || (dirCovered() && !settingsPageSwipe.dragging()) ? "no-hide-descendants" : "auto"}
          pan={dirCanSwipe() ? { x: settingsDirSwipe.x } : undefined}
          panActivation={dirCanSwipe() ? { edge: "left" } : undefined}
          onPanStart={dirCanSwipe() ? onSettingsDirPanStart : undefined}
          onPanEnd={dirCanSwipe() ? settingsDirSwipe.onEnd : undefined}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: 30,
            paddingTop: topPad() + space(2),
            paddingLeft: leftPad() + space(3),
            paddingRight: rightPad() + space(3),
            paddingBottom: bottomPad() + space(2),
            opacity: settingsDirSwipe.shown,
            pointerEvents: props.settings.wanted() && !dirCovered() ? "auto" : "none",
            translate: [
              settingsPageSwipe.dragging()
                ? settingsPageSwipe.x.interpolate({
                    inputRange: [0, Math.max(1, width())],
                    outputRange: [-Math.round(width() * PARALLAX), 0],
                    extrapolate: "clamp",
                  })
                : settingsDirSwipe.x.interpolate({
                    inputRange: [0, Math.max(1, width())],
                    outputRange: [0, Math.max(1, width())],
                    extrapolate: "clamp",
                  }),
              0,
            ],
          }}
        >
          <View
            accessibilityElementsHidden={true}
            importantForAccessibility="no-hide-descendants"
            class="bg-background"
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              opacity: settingsDirSwipe.dragging() || settingsPageSwipe.dragging() ? 1 : props.settings.navOpacity,
              pointerEvents: "none",
            }}
          />
          {props.settingsDir({
            pageShare: (tab) => (props.settingsPageOpen() && props.settings.tab() === tab ? undefined : SETTINGS_PAGE_SHARE(tab)),
            pageReturnScale,
            returningTab,
            onOpenPage: openSettingsPage,
          })}
        </View>
      ) : null}

      {/* Settings Level 2: Selected Settings page over Settings directory. */}
      {props.settings.open() && props.settingsPageOpen() ? (
        <View
          testID="mobile-settings-page"
          class="bg-background"
          pan={{ x: settingsPageSwipe.x }}
          panActivation={{ edge: "left" }}
          onPanStart={settingsPageSwipe.onStart}
          onPanEnd={settingsPageSwipe.onEnd}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: 32,
            paddingTop: topPad(),
            paddingLeft: leftPad(),
            paddingRight: rightPad(),
            paddingBottom: kb(),
            opacity: settingsPageSwipe.shown,
            translate: [
              settingsPageSwipe.x.interpolate({
                inputRange: [0, Math.max(1, width())],
                outputRange: [0, Math.max(1, width())],
                extrapolate: "clamp",
              }),
              0,
            ],
          }}
        >
          <View class="flex-1" style={{ minHeight: 0, paddingBottom: bottomPad() }}>
            {props.settingsPage({
              onBack: () => finishCloseSettingsPage(false),
              titleShare: () => SETTINGS_PAGE_SHARE(props.settings.tab()),
              titleScale: pageTitleScale,
              contentOpacity: pageContentOpacity,
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}
