import {
  cleanup,
  createAnimatedValue,
  effect,
  keyboardFrame,
  reduceMotion,
  safeAreaInsets,
  Scroll,
  signal,
  untracked,
  View,
  type JSX,
  type PanEvent,
} from "nsh";
import { BackHandler } from "nsh/mobile";
import { BottomDrawer, type BottomDrawerControl } from "../panel/BottomDrawer";
import { FAB_SIZE, PANEL_MARGIN, type PanelMode } from "../panel/model";
import type { SettingsNav, SettingsTab } from "../settings/SettingsNav";
import { duration, fade, FADE, land, nearer, NUDGE, slide } from "../ui/motion";
import { isCompactHeight, space } from "../ui/tokens";


/** Decides whether a horizontal swipe-back drag pops the screen or settles back, projecting release velocity 0.2 s ahead. */
export function swipeBackDecision(x: number, velocityX: number, width: number): "pop" | "stay" {
  const span = Math.max(1, width);
  return nearer(Math.max(0, x), velocityX, [0, span]) > 0 ? "pop" : "stay";
}

/** Coordinates 1:1 edge swipe-back, predictive back, and the fade-and-nudge in and out (A54) of one overlay layer with interruption-safe state; `cover` is the layer's opaque background, `shown` its content, so the page under it and its own content are never seen in one place at once. */
export function createSwipeLayer(getWidth: () => number, onPop: () => void, onStay?: () => void) {
  const x = createAnimatedValue(0);
  const shown = createAnimatedValue(1);
  const cover = createAnimatedValue(1);
  const dragging = signal(false);
  const closing = signal(false);
  let moves = 0;

  const takeOver = () => {
    const id = ++moves;
    closing.set(false);
    return id;
  };

  /** The one way content comes back: the background is whole first, then the content fades in, both from where they are (half a FADE each under reduced motion); false once another move took over. */
  const showContent = async (id: number) => {
    const ms = reduceMotion() ? FADE / 2 : duration("indicator");
    const { value } = await cover.stop();
    if (id !== moves) return false;
    if (value < 1) await slide(cover, 1, ms);
    if (id !== moves) return false;
    await slide(shown, 1, ms);
    return id === moves;
  };

  /** A drag holds the layer and brings back whatever had faded. */
  const hold = () => {
    const id = takeOver();
    void showContent(id);
    return id;
  };

  const reset = () => {
    takeOver();
    dragging.set(false);
    cover.set(1);
    shown.set(1);
    x.set(0);
  };

  /** Fades the content out, then the background, so the page under it shows only once the content is gone. */
  const leave = async (id: number, ms: number | null) => {
    await (ms === null ? fade(shown, 0) : slide(shown, 0, ms));
    if (id !== moves) return false;
    await (ms === null ? fade(cover, 0) : slide(cover, 0, ms));
    return id === moves;
  };

  /** Settles a drag that did not pop back in place: under reduced motion the content fades out, moves back, and comes back through showContent. */
  const stay = (id: number) => {
    const done = () => {
      dragging.set(false);
      onStay?.();
    };
    if (reduceMotion()) {
      void slide(shown, 0, FADE / 2).then(() => {
        if (id !== moves) return;
        x.set(0);
        done();
        void showContent(id);
      });
      return;
    }
    void showContent(id);
    void land(x, 0).then(() => {
      if (id === moves) done();
    });
  };

  const onStart = () => {
    hold();
    dragging.set(true);
  };

  const onEnd = (e: PanEvent) => {
    const id = takeOver();
    const w = Math.max(1, getWidth());
    const curX = Math.max(0, e.value?.x ?? e.translation.x);
    const pop = !e.cancelled && swipeBackDecision(curX, e.velocity.x, w) === "pop";
    if (!pop) {
      stay(id);
      return;
    }
    closing.set(true);
    if (reduceMotion()) {
      void leave(id, null).then((still) => {
        if (!still) return;
        x.set(0);
        dragging.set(false);
        closing.set(false);
        onPop();
        cover.set(1);
        shown.set(1);
      });
      return;
    }
    void land(x, w).then(() => {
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
    dragging.set(false);
    shown.set(0);
    if (reduceMotion()) {
      x.set(0);
      cover.set(0);
      void showContent(id);
      return;
    }
    cover.set(1);
    const ms = duration("screen");
    x.set(NUDGE);
    void slide(x, 0, ms);
    void slide(shown, 1, ms);
  };

  const animateOut = (after: () => void) => {
    if (closing()) return;
    const id = takeOver();
    closing.set(true);
    dragging.set(false);
    const ms = reduceMotion() ? null : duration("sheet");
    if (ms !== null) void slide(x, NUDGE, ms);
    void leave(id, ms).then((still) => {
      if (!still) return;
      closing.set(false);
      x.set(0);
      after();
      cover.set(1);
      shown.set(1);
    });
  };

  const setProgress = (progress: number) => {
    hold();
    const w = Math.max(1, getWidth());
    dragging.set(progress > 0);
    x.set(Math.max(0, Math.min(1, progress)) * w);
  };

  const cancelProgress = () => {
    stay(takeOver());
  };

  const dispose = () => {
    ++moves;
  };

  return { x, shown, cover, dragging, closing, reset, onStart, onEnd, animateIn, animateOut, setProgress, cancelProgress, dispose };
}

export type MobileShellProps = {
  /** Whether Level 2 conversation/draft screen is currently open over Level 1 sessions list. */
  detailOpen: () => boolean;
  /** True when the open Level 2 screen is a new-session draft (hides BottomDrawer). */
  isDraft: () => boolean;
  /** True when a Swarm Worker overlay is open on top of the main thread. */
  isWorker: () => boolean;
  /** True when Composer is visible at the bottom of the main thread. */
  showComposer: () => boolean;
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
  list: () => JSX.Element;
  /** Renders Level 2 Main/Draft Header (`ThreadHeader`), receiving the animated back trigger. */
  header: (opts: { onBack: () => void }) => JSX.Element;
  /** Optional Swarm Worker role bar shown below the main-thread header. */
  workerBar?: () => JSX.Element | null;
  /** Renders Level 2 Main thread conversation stream (`Flow` or null in draft). */
  flow: () => JSX.Element | null;
  /** Renders Level 2 Composer (`Composer`), receiving compact layout flag on tight landscape keyboards. */
  composer: (opts: { compact: () => boolean; height: () => number }) => JSX.Element | null;
  /** Renders Worker overlay Header (`ThreadHeader`), receiving the animated back trigger. */
  workerHeader: (opts: { onBack: () => void }) => JSX.Element;
  /** Renders Worker overlay conversation stream (`Flow`). */
  workerFlow: () => JSX.Element | null;
  /** The open session has Workers: the drawer then has a Workers tab. */
  hasWorkers: () => boolean;
  /** Renders each BottomDrawer tab's body. */
  panel: (mode: PanelMode) => JSX.Element | null;
  /** Renders Settings Level 1 directory (`SettingsSidebar`). */
  settingsDir: (opts: { onOpenPage: (tab: SettingsTab) => void }) => JSX.Element;
  /** Renders Settings Level 2 page (`SettingsPane`). */
  settingsPage: (opts: { onBack: () => void }) => JSX.Element;
  /** Optional soft-keyboard height override (defaults to `keyboardFrame().height`). */
  keyboardHeight?: () => number;
  /** Optional override for Android BackHandler (used by headless predictive-back tests). */
  back?: Pick<typeof BackHandler, "on">;
  /** Optional hook exposing live AnimatedValue offsets for headless transform tests. */
  onDebugOffsets?: (read: () => Promise<{ detail: number; worker: number; dir: number; page: number; detailCover: number; detailShown: number; pageShown: number; dirShown: number; dirCover: number }>) => void;
};

/** Phone two-level navigation shell: Sessions <-> Thread <-> Worker and Settings Dir <-> Settings Page, with 1:1 edge swipe-back, BottomDrawer, and safe areas. */
export function MobileShell(props: MobileShellProps) {
  const insets = safeAreaInsets();
  const area = signal({ width: 390, height: 844 });
  const composerHeight = signal(0);
  const drawerOpen = signal(false);

  let drawerCtrl: BottomDrawerControl | null = null;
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
  const fabBottom = () => (props.showComposer() ? composerHeight() : bottomPad()) + kb() + PANEL_MARGIN;
  const aboveFlow = signal(0);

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
    detailCover: await detailSwipe.cover.getValue(),
    detailShown: await detailSwipe.shown.getValue(),
    pageShown: await settingsPageSwipe.shown.getValue(),
    dirShown: await settingsDirSwipe.shown.getValue(),
    dirCover: await settingsDirSwipe.cover.getValue(),
  }));

  // Level 2 main and draft screens fade in from a nudge; an external close resets the layers.
  effect(() => {
    const open = props.detailOpen();
    if (open === wasDetailOpen) return;
    wasDetailOpen = open;
    untracked(() => {
      if (open) return detailSwipe.animateIn();
      detailSwipe.reset();
      workerSwipe.reset();
      drawerOpen.set(false);
    });
  });

  // The Worker overlay fades in the same way over the mounted main thread.
  effect(() => {
    const open = props.detailOpen() && props.isWorker();
    if (open === wasWorkerOpen) return;
    wasWorkerOpen = open;
    untracked(() => (open ? workerSwipe.animateIn() : workerSwipe.reset()));
  });

  // The Settings page fades in however it opens (a directory row or a connection prompt) and drops any swipe offset when it closes.
  let wasPageOpen = untracked(() => props.settings.open() && props.settingsPageOpen());
  effect(() => {
    const open = props.settings.open() && props.settingsPageOpen();
    if (open === wasPageOpen) return;
    wasPageOpen = open;
    untracked(() => (open ? settingsPageSwipe.animateIn() : settingsPageSwipe.reset()));
  });
  effect(() => {
    if (!props.settings.open() || !props.settings.navMounted()) untracked(() => settingsDirSwipe.reset());
  });

  const handleDetailBack = (fromPredictive = false) => {
    if (!props.detailOpen()) return;
    if (fromPredictive) {
      detailSwipe.reset();
      props.onDetailBack();
      return;
    }
    detailSwipe.animateOut(() => props.onDetailBack());
  };

  const handleWorkerBack = (fromPredictive = false) => {
    if (!props.detailOpen() || !props.isWorker()) return;
    if (fromPredictive) {
      workerSwipe.reset();
      props.onWorkerBack();
      return;
    }
    workerSwipe.animateOut(() => props.onWorkerBack());
  };

  const onSettingsDirPanStart = () => {
    props.settings.treeOpacity.set(1);
    settingsDirSwipe.onStart();
  };

  const finishCloseSettingsPage = (fromSwipe: boolean) => {
    if (!fromSwipe) return settingsPageSwipe.animateOut(() => props.onSettingsPageBack());
    settingsPageSwipe.reset();
    props.onSettingsPageBack();
  };

  const openSettingsPage = (tab: SettingsTab) => {
    props.settings.navOpacity.set(1);
    props.onSettingsPageOpen(tab);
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
    if (active === settingsDirSwipe && (e.phase === "start" || e.phase === "move")) {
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
            !reduceMotion() && activeTopDragging()
              ? activeTopSwipeX().interpolate({
                  inputRange: [0, Math.max(1, width())],
                  outputRange: [-NUDGE, 0],
                  extrapolate: "clamp",
                })
              : 0,
            0,
          ],
        }}
      >
        {props.list()}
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
          onPanStart={detailCanSwipe() ? detailSwipe.onStart : undefined}
          onPanEnd={detailCanSwipe() ? detailSwipe.onEnd : undefined}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: 2,
            opacity: detailSwipe.cover,
            pointerEvents: props.settings.wanted() || props.isWorker() || detailSwipe.closing() ? "none" : "auto",
            translate: [
              !reduceMotion() && workerSwipe.dragging()
                ? workerSwipe.x.interpolate({
                    inputRange: [0, Math.max(1, width())],
                    outputRange: [-NUDGE, 0],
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
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "none" }}
          />
          <View
            class="flex-1"
            style={{
              paddingTop: topPad(),
              paddingLeft: leftPad(),
              paddingRight: rightPad(),
              paddingBottom: kb(),
              minHeight: 0,
              opacity: detailSwipe.shown,
            }}
          >
            <View onLayout={(e) => aboveFlow.set(e.bounds.size.height)}>
              {props.header({ onBack: () => handleDetailBack(false) })}
              {!props.isDraft() && !(kb() > 0 && tightHeight()) && props.workerBar ? (
                props.workerBar()
              ) : null}
            </View>
            <View class="flex-1" style={{ minHeight: 0 }}>
              {props.flow()}
            </View>
            {props.showComposer() ? (
              <View
                style={{ paddingBottom: bottomPad() }}
                onLayout={(e) => composerHeight.set(e.bounds.size.height)}
              >
                {props.composer({ compact: () => kb() > 0 && tightHeight(), height: () => availableHeight() - aboveFlow() })}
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
          onPanStart={workerCanSwipe() ? workerSwipe.onStart : undefined}
          onPanEnd={workerCanSwipe() ? workerSwipe.onEnd : undefined}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: 4,
            opacity: workerSwipe.cover,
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
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "none" }}
          />
          <View
            class="flex-1"
            style={{
              paddingTop: topPad(),
              paddingLeft: leftPad(),
              paddingRight: rightPad(),
              paddingBottom: bottomPad(),
              minHeight: 0,
              opacity: workerSwipe.shown,
            }}
          >
            {props.workerHeader({ onBack: () => handleWorkerBack(false) })}
            <View class="flex-1" style={{ minHeight: 0 }}>
              {props.workerFlow()}
            </View>
          </View>
        </View>
      ) : null}

      {/* Floating panel bottom drawer over the main thread, below Settings; the Worker page has none, as Core pushes only the Worker's thread then. */}
      {props.detailOpen() && !props.isDraft() && !props.isWorker() && !props.settings.wanted() ? (
        <BottomDrawer
          area={area}
          fabBottom={fabBottom}
          fabFits={() => !detailSwipe.closing() && !detailSwipe.dragging() && (area().height || 844) - fabBottom() - FAB_SIZE - PANEL_MARGIN >= topPad() + aboveFlow()}
          keyboardHeight={kb}
          onControl={(c) => (drawerCtrl = c)}
          onOpenChange={(open) => drawerOpen.set(open)}
          hasWorkers={props.hasWorkers}
          body={props.panel}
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
            pointerEvents: props.settings.wanted() && !dirCovered() && !settingsDirSwipe.closing() ? "auto" : "none",
            translate: [
              !reduceMotion() && settingsPageSwipe.dragging()
                ? settingsPageSwipe.x.interpolate({
                    inputRange: [0, Math.max(1, width())],
                    outputRange: [-NUDGE, 0],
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
            testID="mobile-settings-dir-cover"
            accessibilityElementsHidden={true}
            importantForAccessibility="no-hide-descendants"
            class="bg-background"
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              opacity: settingsDirSwipe.dragging() ? settingsDirSwipe.cover : settingsPageSwipe.dragging() ? 1 : props.settings.navOpacity,
              pointerEvents: "none",
            }}
          />
          <View testID="mobile-settings-content" style={{ flex: 1, minHeight: 0, opacity: settingsDirSwipe.shown }}>
            <Scroll testID="mobile-settings-scroll" style={{ flex: 1, minHeight: 0 }} contentStyle={{ flexGrow: 1 }}>
              {props.settingsDir({ onOpenPage: openSettingsPage })}
            </Scroll>
          </View>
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
            opacity: settingsPageSwipe.cover,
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
          <View class="flex-1" style={{ minHeight: 0, paddingBottom: bottomPad(), opacity: settingsPageSwipe.shown }}>
            {props.settingsPage({ onBack: () => finishCloseSettingsPage(false) })}
          </View>
          {settingsPageSwipe.closing() ? <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }} /> : null}
        </View>
      ) : null}
    </View>
  );
}
