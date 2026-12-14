import {
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  platform,
  reduceMotion,
  signal,
  Text,
  token,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { t } from "nsh/i18n";
import { acceptCatalogReply, agentSignature } from "../net/catalog";
import type { AgentChange } from "../protocol/AgentChange";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Catalog } from "../protocol/Catalog";
import { Icon, StatusDot } from "../ui/kit";
import { duration, fade, land, press, promptReveal, shift, tactile } from "../ui/motion";
import { dim, icon, space, type } from "../ui/tokens";
import {
  agentModels,
  buildCustomDecl,
  canEnableAgent,
  classifyAgentError,
  EMPTY_CUSTOM_DRAFT,
  fitKey,
  formatVersion,
  isValidModelId,
  type AgentErrorDisplay,
  type CustomAgentDraft,
} from "./agents";
import { ActionKey, InlineInput, rowFocus, rowHover, SettingsGroup, SettingsSeam, ToggleSwitch } from "./controls";

const CHECK_POLL_MS = 2000;
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const FIELD_GAP = platform.desktop ? space(3) : space(4);
const box = { width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" } as const;

function renderAgentError(err: AgentErrorDisplay): string {
  return err.raw ? `${t(err.key)}: ${err.raw}` : t(err.key);
}

export type AgentsPageProps = {
  machineId: () => string | null;
  online: (machineId: string | null) => boolean;
  onList: (machineId: string, catalog?: string, refresh?: boolean) => Promise<Agents>;
  onUpdate: (machineId: string, change: AgentChange) => Promise<Agents | void>;
  /** Optional already-cached agents for instant first paint before background refresh returns. */
  initialAgents?: (machineId: string) => readonly AgentInfo[];
  /** Optional already-cached per-agent catalog for instant display when expanding models. */
  initialCatalog?: (machineId: string, agentId: string) => Catalog | null;
  /** Override poll interval for self-check and retry updates (tests use a short interval). */
  pollMs?: number;
};

type AgentRowProps = {
  id: string;
  first: () => boolean;
  narrow: () => boolean;
  info: () => AgentInfo | undefined;
  catalog: () => Catalog | undefined;
  loadingCatalog: () => boolean;
  catalogError: () => AgentErrorDisplay | null;
  busy: () => boolean;
  onEnable: (on: boolean) => void;
  onRemove: () => void;
  onLoadCatalog: () => void;
  onModel: (model: string, on: boolean) => void;
  onAddModel: (model: string) => Promise<boolean>;
  onLayoutShift?: () => void;
};

function AgentRow(props: AgentRowProps) {
  const expanded = signal(false);
  const drawerMounted = signal(false);
  const manualInput = signal("");
  const localError = signal<AgentErrorDisplay | null>(null);
  const turn = createAnimatedValue(0);
  const drawerOpacity = createAnimatedValue(0);
  let drawerMoves = 0;
  cleanup(() => {
    ++drawerMoves;
  });

  const installed = computed(() => (props.info()?.found ?? null) !== null);
  const enabledOn = computed(() => props.info()?.enabled.on ?? false);
  const checking = computed(() => props.info()?.checking ?? false);
  const isCustom = computed(() => {
    const cur = props.info();
    return cur !== undefined && !cur.builtin;
  });
  const fit = computed(() => props.info()?.fit ?? "unusable");
  const enableAllowed = () => {
    const cur = props.info();
    return cur ? canEnableAgent(cur) : false;
  };
  const versionText = () => {
    const cur = props.info();
    if (!cur) return "";
    const ver = formatVersion(cur);
    return ver.text ?? t(ver.key!);
  };
  const enabledModelsCount = () => props.info()?.enabled.models.length ?? 0;
  const modelsLabel = () => {
    const count = enabledModelsCount();
    if (count === 1) return t("agents.models.one");
    return count > 1 ? t("agents.models.count", { count }) : t("agents.models");
  };
  const isExpanded = computed(() => enabledOn() && expanded());
  let ready = false;
  effect(() => {
    const open = isExpanded();
    const to = open ? 1 : 0;
    untracked(() => {
      if (!ready) {
        ready = true;
        turn.set(to);
        drawerOpacity.set(to);
        drawerMounted.set(open);
        return;
      }
      const id = ++drawerMoves;
      if (reduceMotion()) {
        turn.set(to);
        if (open) {
          const wasMounted = drawerMounted();
          drawerMounted.set(true);
          if (!wasMounted) drawerOpacity.set(0);
          void fade(drawerOpacity, 1);
        } else {
          void fade(drawerOpacity, 0).then(() => {
            if (id === drawerMoves) drawerMounted.set(false);
          });
        }
        return;
      }
      props.onLayoutShift?.();
      void land(turn, to);
      if (open) {
        drawerMounted.set(true);
        drawerOpacity.set(0);
        void promptReveal(drawerOpacity, duration("sheet"));
      } else {
        drawerMounted.set(false);
        drawerOpacity.set(0);
      }
    });
  });

  const models = computed(() => {
    const cur = props.info();
    if (!cur || !drawerMounted()) return [];
    return agentModels(cur, props.catalog());
  });
  const hasModels = computed(() => models().length > 0);
  const modelError = () => localError() ?? props.catalogError();
  const dotVariant = () => {
    if (checking()) return "busy" as const;
    if (!installed()) return "offline" as const;
    return enabledOn() ? ("online" as const) : ("idle" as const);
  };

  const submitManual = async () => {
    if (props.busy()) return;
    const raw = manualInput().trim();
    if (!isValidModelId(raw)) {
      localError.set({ key: "agents.error.invalid", raw: null });
      return;
    }
    localError.set(null);
    const ok = await props.onAddModel(raw);
    if (ok && manualInput().trim() === raw) manualInput.set("");
  };

  const displayName = () => props.info()?.decl.name ?? props.id;

  const metaNodes = () => (
    <>
      <Text
        testID={`agent-version-${props.id}`}
        class="text-muted-foreground"
        style={{
          fontFamily: token("font-mono"),
          fontSize: type.small.size,
          lineHeight: type.small.line,
          fontWeight: type.small.weight,
        }}
      >
        {versionText()}
      </Text>
      {checking() ? (
        <StatusDot testID={`agent-checking-${props.id}`} label={t("agents.checking")} variant="busy" size="small" />
      ) : (
        <Text
          testID={`agent-fit-${props.id}`}
          class={fit() === "unusable" ? "text-destructive" : "text-muted-foreground"}
          style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
        >
          {t(fitKey(fit()))}
        </Text>
      )}
    </>
  );

  const actionNodes = () => (
    <>
      {enabledOn() ? (
        <View
          testID={`agent-models-btn-${props.id}`}
          role="button"
          focusable
          hitSlop={platform.desktop ? undefined : 6}
          accessibilityLabel={modelsLabel()}
          accessibilityState={{ expanded: isExpanded() }}
          onPress={() => expanded.set(!expanded())}
          hoverStyle={{ backgroundColor: rowHover() }}
          activeStyle={press()}
          focusVisibleStyle={{ backgroundColor: rowFocus() }}
          style={{
            height: platform.desktop ? space(7) : space(9),
            flexDirection: "row",
            alignItems: "center",
            gap: space(1),
            paddingHorizontal: space(2),
            borderRadius: space(1),
            ...tactile("background-color, opacity, transform"),
          }}
        >
          <Text
            class={isExpanded() ? "text-foreground" : "text-muted-foreground"}
            style={{
              fontSize: type.smallStrong.size,
              lineHeight: type.smallStrong.line,
              fontWeight: type.smallStrong.weight,
              numberOfLines: 1,
            }}
          >
            {modelsLabel()}
          </Text>
          <View style={{ ...box, rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["-90deg", "0deg"] }) }}>
            <Icon glyph="chevronDown" size="small" variant="muted" label={null} />
          </View>
        </View>
      ) : null}
      {isCustom() ? (
        <ActionKey
          testID={`agent-remove-${props.id}`}
          label={t("agents.remove")}
          variant="danger"
          disabled={props.busy()}
          onPress={props.onRemove}
        />
      ) : null}
    </>
  );

  const enableSwitch = () => (
    <ToggleSwitch
      testID={`agent-enable-${props.id}`}
      accessibilityLabel={displayName()}
      accessibilityHint={t("agents.enable")}
      checked={enabledOn}
      disabled={() => props.busy() || (!enabledOn() && !enableAllowed())}
      onChange={props.onEnable}
    />
  );

  return (
    <View testID={`agent-row-${props.id}`} style={{ overflow: "hidden" }}>
      {props.first() ? null : <SettingsSeam />}
      <View
        style={{
          paddingHorizontal: space(4),
          paddingVertical: platform.desktop ? space(2) : space(3),
          minHeight: platform.desktop ? space(11) : space(13),
          gap: props.narrow() ? space(2) : 0,
          opacity: installed() ? 1 : dim,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(3) }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space(2), flexWrap: props.narrow() ? "nowrap" : "wrap" }}>
            <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <StatusDot label="" variant={dotVariant()} size="small" />
            </View>
            <Text
              testID={`agent-name-${props.id}`}
              class={installed() ? "text-foreground" : "text-muted-foreground"}
              style={{
                ...(props.narrow() ? { flexShrink: 1, minWidth: 0, numberOfLines: 1 } : null),
                fontSize: type.bodyStrong.size,
                lineHeight: type.bodyStrong.line,
                fontWeight: type.bodyStrong.weight,
              }}
            >
              {displayName()}
            </Text>
            {props.narrow() ? null : metaNodes()}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flexShrink: 0 }}>
            {props.narrow() ? null : actionNodes()}
            {enableSwitch()}
          </View>
        </View>

        {props.narrow() ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space(2), paddingLeft: space(5) }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>{metaNodes()}</View>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>{actionNodes()}</View>
          </View>
        ) : null}
      </View>

      {drawerMounted() ? (
        <View
          testID={`agent-models-${props.id}`}
          accessibilityElementsHidden={!isExpanded()}
          importantForAccessibility={isExpanded() ? "yes" : "no-hide-descendants"}
          style={{
            marginLeft: space(6),
            marginRight: space(4),
            marginBottom: space(3),
            paddingLeft: space(3),
            borderLeftWidth: 2,
            borderLeftColor: token("accent"),
            gap: platform.desktop ? space(2) : space(3),
            opacity: drawerOpacity,
            pointerEvents: isExpanded() ? "auto" : "none",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
            <ActionKey
              testID={`agent-load-models-${props.id}`}
              label={t(props.loadingCatalog() ? "agents.models.loading" : props.catalog() !== undefined ? "agents.models.refresh" : "agents.models.load")}
              variant="subtle"
              icon="loop"
              insideCard
              disabled={props.loadingCatalog() || !isExpanded()}
              onPress={props.onLoadCatalog}
            />
          </View>

          {modelError() !== null ? (
            <Text
              testID={`agent-models-error-${props.id}`}
              class="text-destructive"
              style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
            >
              {renderAgentError(modelError()!)}
            </Text>
          ) : null}

          {!hasModels() ? (
            <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
              {t("agents.models.empty")}
            </Text>
          ) : (
            <View style={{ gap: platform.desktop ? space(1) : space(2) }}>
              <Each of={models()} key={(m) => m.id}>
                {(model) => (
                  <View
                    style={{
                      minHeight: platform.desktop ? space(8) : space(11),
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space(3),
                    }}
                  >
                    <Text
                      class={model().enabled ? "text-foreground" : "text-muted-foreground"}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: type.body.size,
                        lineHeight: type.body.line,
                        fontWeight: model().enabled ? type.bodyStrong.weight : type.body.weight,
                        numberOfLines: 1,
                      }}
                    >
                      {model().name}
                    </Text>
                    <ToggleSwitch
                      testID={`agent-model-${props.id}-${untracked(model).id}`}
                      accessibilityLabel={model().name}
                      checked={() => model().enabled}
                      disabled={() => props.busy() || !isExpanded()}
                      onChange={(on) => props.onModel(untracked(model).id, on)}
                    />
                  </View>
                )}
              </Each>
            </View>
          )}

          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), maxWidth: space(100) }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <InlineInput
                testID={`agent-manual-model-${props.id}`}
                insideCard
                disabled={props.busy() || !isExpanded()}
                accessibilityLabel={t("agents.models.add_placeholder")}
                placeholder={t("agents.models.add_placeholder")}
                value={manualInput}
                onChange={(v) => {
                  manualInput.set(v);
                  if (localError() !== null) localError.set(null);
                }}
                onSubmit={() => void submitManual()}
              />
            </View>
            <ActionKey
              testID={`agent-add-model-${props.id}`}
              label={t("agents.models.add")}
              variant="subtle"
              insideCard
              disabled={props.busy() || !isExpanded()}
              onPress={() => void submitManual()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

function FormField(props: { testID: string; label: string; value: () => string; onChange: (v: string) => void; flex?: number; disabled?: boolean }) {
  return (
    <View style={{ ...(props.flex !== undefined ? { flex: props.flex } : null), minWidth: 0, gap: space(1) }}>
      <Text
        class="text-muted-foreground"
        style={{ fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}
      >
        {props.label}
      </Text>
      <InlineInput
        testID={props.testID}
        insideCard
        disabled={props.disabled}
        accessibilityLabel={props.label}
        value={props.value}
        onChange={props.onChange}
      />
    </View>
  );
}

/** Settings Agents page: PATH-detected agents & versions, per-agent/model switches, manual models, and custom ACP agents with auto self-check. */
export function AgentsPage(props: AgentsPageProps) {
  const agents = signal<AgentInfo[]>([]);
  const agentIds = signal<string[]>([]);
  const loading = signal(false);
  const pageError = signal<AgentErrorDisplay | null>(null);
  const catalogs = signal<ReadonlyMap<string, { catalog: Catalog; signature: string }>>(new Map());
  const latestSigs = signal<ReadonlyMap<string, string>>(new Map());
  const catalogLoading = signal<ReadonlySet<string>>(new Set());
  const catalogErrors = signal<ReadonlyMap<string, AgentErrorDisplay>>(new Map());
  const busyAgents = signal<ReadonlySet<string>>(new Set());
  const narrow = signal(!platform.desktop);

  const customOpen = signal(false);
  const customMounted = signal(false);
  const customOpacity = createAnimatedValue(0);
  const customDraft = signal<CustomAgentDraft>({ ...EMPTY_CUSTOM_DRAFT });
  const customError = signal<AgentErrorDisplay | null>(null);
  const customBusy = signal(false);

  let loadSeq = 0;
  let listSeq = 0;
  let machineGen = 0;
  let customMoves = 0;
  let listRef: ViewRef | undefined;
  let pageRef: ViewRef | undefined;
  let lastMachine: string | null = null;
  let lastOnline = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const catalogSeqs = new Map<string, number>();

  const resetCustom = () => {
    ++customMoves;
    customOpen.set(false);
    customMounted.set(false);
    customOpacity.set(0);
  };

  const setCustomOpen = (next: boolean) => {
    if (next === customOpen()) return;
    customOpen.set(next);
    const id = ++customMoves;
    if (reduceMotion()) {
      if (next) {
        const wasMounted = customMounted();
        customMounted.set(true);
        if (!wasMounted) customOpacity.set(0);
        void fade(customOpacity, 1);
      } else {
        void fade(customOpacity, 0).then(() => {
          if (id === customMoves) customMounted.set(false);
        });
      }
      return;
    }
    pageRef?.animateLayout(shift(duration("sheet")));
    if (next) {
      customMounted.set(true);
      customOpacity.set(0);
      void promptReveal(customOpacity, duration("sheet"));
    } else {
      customMounted.set(false);
      customOpacity.set(0);
    }
  };

  const invalidateCatalog = (id: string) => {
    catalogSeqs.set(id, (catalogSeqs.get(id) ?? 0) + 1);
    if (catalogs().has(id)) {
      const next = new Map(catalogs());
      next.delete(id);
      catalogs.set(next);
    }
    if (catalogErrors().has(id)) {
      const next = new Map(catalogErrors());
      next.delete(id);
      catalogErrors.set(next);
    }
    if (catalogLoading().has(id)) {
      const next = new Set(catalogLoading());
      next.delete(id);
      catalogLoading.set(next);
    }
  };

  const catalogFor = (id: string): Catalog | undefined => catalogs().get(id)?.catalog;

  const setAgentsList = (list: AgentInfo[]) => {
    listSeq += 1;
    const nextSigs = new Map<string, string>();
    for (const item of list) {
      nextSigs.set(item.decl.id, agentSignature(item));
    }
    latestSigs.set(nextSigs);

    // Prune only entries whose signature no longer matches; never bump catalogSeqs so concurrent valid upgrades survive both arrival orders.
    const curCats = catalogs();
    if (curCats.size > 0) {
      let changed = false;
      const nextCats = new Map<string, { catalog: Catalog; signature: string }>();
      for (const [id, entry] of curCats) {
        if (nextSigs.get(id) === entry.signature) nextCats.set(id, entry);
        else changed = true;
      }
      if (changed) catalogs.set(nextCats);
    }

    agents.set(list);
    const nextIds = list.map((a) => a.decl.id);
    const prevIds = agentIds();
    if (prevIds.length !== nextIds.length || prevIds.some((v, i) => v !== nextIds[i])) {
      agentIds.set(nextIds);
    }
  };

  const clearPoll = () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const schedulePoll = (machine: string, seq: number, gen: number, active: boolean) => {
    clearPoll();
    if (!active) return;
    pollTimer = setTimeout(() => {
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine || !props.online(machine)) return;
      void fetchAgents(machine, false);
    }, props.pollMs ?? CHECK_POLL_MS);
  };

  const fetchAgents = async (machine: string, showLoading: boolean, refresh = false) => {
    const seq = ++loadSeq;
    const gen = machineGen;
    clearPoll();
    if (showLoading) {
      loading.set(true);
      pageError.set(null);
    }
    try {
      const res = await props.onList(machine, undefined, refresh);
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine) return;
      setAgentsList(res.agents);
      pageError.set(null);
      schedulePoll(machine, seq, gen, res.agents.some((a) => a.checking));
    } catch (e) {
      console.error(`settings.agents: agents.list failed for ${machine}: ${e}`);
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine) return;
      pageError.set(classifyAgentError(e));
      schedulePoll(machine, seq, gen, true);
    } finally {
      if (seq === loadSeq && gen === machineGen) loading.set(false);
    }
  };

  effect(() => {
    const machine = props.machineId();
    const isOnline = props.online(machine);
    const machineChanged = machine !== lastMachine;
    const cameOnline = isOnline && !lastOnline;
    lastMachine = machine;
    lastOnline = isOnline;

    if (machineChanged) {
      ++machineGen;
      ++loadSeq;
      listSeq = 0;
      clearPoll();
      setAgentsList([]);
      pageError.set(null);
      catalogs.set(new Map());
      latestSigs.set(new Map());
      catalogLoading.set(new Set());
      catalogErrors.set(new Map());
      busyAgents.set(new Set());
      resetCustom();
      customDraft.set({ ...EMPTY_CUSTOM_DRAFT });
      customError.set(null);
      customBusy.set(false);
    }

    if (!machine || !isOnline) {
      ++loadSeq;
      clearPoll();
      if (customOpen() || customMounted()) resetCustom();
      loading.set(false);
      return;
    }

    if (machineChanged || cameOnline) {
      const cached = untracked(() => props.initialAgents?.(machine) ?? []);
      if (cached.length > 0) {
        setAgentsList([...cached]);
        if (props.initialCatalog) {
          const seeded = new Map<string, { catalog: Catalog; signature: string }>();
          for (const a of cached) {
            const cat = untracked(() => props.initialCatalog!(machine, a.decl.id));
            if (cat) seeded.set(a.decl.id, { catalog: cat, signature: agentSignature(a) });
          }
          if (seeded.size > 0) catalogs.set(seeded);
        }
        void fetchAgents(machine, false, true);
      } else {
        void fetchAgents(machine, true, true);
      }
    }
  });

  cleanup(() => {
    ++machineGen;
    ++loadSeq;
    ++customMoves;
    clearPoll();
  });

  const withAgentBusy = async (agentId: string, gen: number, fn: () => Promise<void>) => {
    if (busyAgents().has(agentId)) return;
    const next = new Set(busyAgents());
    next.add(agentId);
    busyAgents.set(next);
    try {
      await fn();
    } finally {
      if (gen === machineGen) {
        const done = new Set(busyAgents());
        done.delete(agentId);
        busyAgents.set(done);
      }
    }
  };

  const applyUpdated = (machine: string, gen: number, res: Agents) => {
    const seq = ++loadSeq;
    clearPoll();
    setAgentsList(res.agents);
    pageError.set(null);
    loading.set(false);
    schedulePoll(machine, seq, gen, res.agents.some((a) => a.checking));
  };

  const mutate = async (machine: string, agentId: string, change: AgentChange) => {
    const gen = machineGen;
    pageError.set(null);
    await withAgentBusy(agentId, gen, async () => {
      let updated: Agents | void;
      try {
        updated = await props.onUpdate(machine, change);
      } catch (e) {
        console.error(`settings.agents: agents.update(${change.op}) failed for ${machine}/${agentId}: ${e}`);
        if (gen === machineGen && props.machineId() === machine) {
          pageError.set(classifyAgentError(e));
          agents.set([...agents()]);
        }
        return;
      }
      if (gen !== machineGen || props.machineId() !== machine) return;
      if (change.op === "remove") invalidateCatalog(agentId);
      if (updated) applyUpdated(machine, gen, updated);
      else await fetchAgents(machine, false);
    });
  };

  const loadCatalog = async (machine: string, agentId: string) => {
    if (catalogLoading().has(agentId)) return;
    const gen = machineGen;
    const cseq = (catalogSeqs.get(agentId) ?? 0) + 1;
    catalogSeqs.set(agentId, cseq);
    const startListSeq = listSeq;
    const refresh = catalogFor(agentId) !== undefined;
    const nextLoading = new Set(catalogLoading());
    nextLoading.add(agentId);
    catalogLoading.set(nextLoading);
    const clearedErr = new Map(catalogErrors());
    clearedErr.delete(agentId);
    catalogErrors.set(clearedErr);

    try {
      const res = await props.onList(machine, agentId, refresh);
      if (gen !== machineGen || catalogSeqs.get(agentId) !== cseq || props.machineId() !== machine) return;
      // Only read `res.catalog` after shared signature validation; `res.agents` was snapshotted before the slow ACP probe.
      if (res.catalog) {
        const replyInfo = res.agents.find((a) => a.decl.id === agentId);
        const signature = acceptCatalogReply(replyInfo, startListSeq, listSeq, latestSigs().get(agentId));
        if (signature) {
          const nextCats = new Map(catalogs());
          nextCats.set(agentId, { catalog: res.catalog, signature });
          catalogs.set(nextCats);
        }
      }
    } catch (e) {
      console.error(`settings.agents: catalog load failed for ${machine}/${agentId}: ${e}`);
      if (gen !== machineGen || catalogSeqs.get(agentId) !== cseq || props.machineId() !== machine) return;
      const nextErr = new Map(catalogErrors());
      nextErr.set(agentId, classifyAgentError(e));
      catalogErrors.set(nextErr);
    } finally {
      if (gen === machineGen && catalogSeqs.get(agentId) === cseq) {
        const done = new Set(catalogLoading());
        done.delete(agentId);
        catalogLoading.set(done);
      }
    }
  };

  const addManualModel = async (machine: string, agentId: string, model: string): Promise<boolean> => {
    const gen = machineGen;
    let ok = false;
    const clearedErr = new Map(catalogErrors());
    clearedErr.delete(agentId);
    catalogErrors.set(clearedErr);

    await withAgentBusy(agentId, gen, async () => {
      let updated: Agents | void;
      try {
        updated = await props.onUpdate(machine, { op: "add_model", agent: agentId, model });
      } catch (e) {
        console.error(`settings.agents: add_model(${model}) failed for ${machine}/${agentId}: ${e}`);
        if (gen === machineGen && props.machineId() === machine) {
          const nextErr = new Map(catalogErrors());
          nextErr.set(agentId, classifyAgentError(e));
          catalogErrors.set(nextErr);
        }
        return;
      }
      ok = true;
      if (gen !== machineGen || props.machineId() !== machine) return;
      if (updated) applyUpdated(machine, gen, updated);
      else await fetchAgents(machine, false);
    });
    return ok;
  };

  const submitCustom = async () => {
    const machine = props.machineId();
    if (!machine || !props.online(machine) || customBusy()) return;
    const gen = machineGen;
    const decl = buildCustomDecl(customDraft());
    if (!decl) {
      customError.set({ key: "agents.error.invalid", raw: null });
      return;
    }
    customBusy.set(true);
    customError.set(null);
    try {
      const updated = await props.onUpdate(machine, { op: "add", decl });
      if (gen !== machineGen || props.machineId() !== machine) return;
      invalidateCatalog(decl.id);
      setCustomOpen(false);
      customDraft.set({ ...EMPTY_CUSTOM_DRAFT });
      if (updated) applyUpdated(machine, gen, updated);
      else await fetchAgents(machine, false);
    } catch (e) {
      console.error(`settings.agents: add custom agent ${decl.id} failed for ${machine}: ${e}`);
      if (gen === machineGen && props.machineId() === machine) customError.set(classifyAgentError(e));
    } finally {
      if (gen === machineGen) customBusy.set(false);
    }
  };

  const updateDraft = (patch: Partial<CustomAgentDraft>) => {
    customDraft.set({ ...customDraft(), ...patch });
    if (customError() !== null) customError.set(null);
  };

  const machine = () => props.machineId();
  const available = computed(() => {
    const m = props.machineId();
    return Boolean(m) && props.online(m);
  });
  const showEmptyLoading = computed(() => loading() && agentIds().length === 0);
  const rowDir = () => (narrow() ? "column" : "row") as "column" | "row";

  return (
    <View
      testID="settings-agents-root"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) narrow.set(e.bounds.size.width < 480);
      }}
      style={{ gap: SECTION_GAP }}
    >
      {!available() ? (
        <View testID="agents-offline" style={{ paddingVertical: space(2) }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight }}>
            {t("agents.offline")}
          </Text>
        </View>
      ) : (
        <View ref={(r) => (pageRef = r)} testID="settings-agents" style={{ gap: SECTION_GAP }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2), flexWrap: "wrap" }}>
            <ActionKey
              testID="agents-refresh"
              label={t("agents.refresh")}
              variant="subtle"
              icon="loop"
              disabled={loading()}
              onPress={() => {
                const m = machine();
                if (m) void fetchAgents(m, true, true);
              }}
            />
            <ActionKey
              testID="agents-custom-toggle"
              label={t(customOpen() ? "agents.custom.cancel" : "agents.custom.open")}
              variant={customOpen() ? "subtle" : "primary"}
              icon={customOpen() ? "close" : "plus"}
              onPress={() => {
                setCustomOpen(!customOpen());
                customError.set(null);
              }}
            />
          </View>

          {customMounted() ? (
            <SettingsGroup
              testID="agents-custom-form"
              hidden={!customOpen()}
              style={{ padding: space(4), gap: FIELD_GAP, opacity: customOpacity, pointerEvents: customOpen() ? "auto" : "none" }}
            >
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-id" label={t("agents.custom.id")} value={() => customDraft().id} onChange={(id) => updateDraft({ id })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField testID="custom-agent-name" label={t("agents.custom.name")} value={() => customDraft().name} onChange={(name) => updateDraft({ name })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
              </View>
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-detect" label={t("agents.custom.detect")} value={() => customDraft().detect} onChange={(detect) => updateDraft({ detect })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField
                  testID="custom-agent-command"
                  label={t("agents.custom.command")}
                  value={() => customDraft().command}
                  onChange={(command) => updateDraft({ command })}
                  flex={narrow() ? undefined : 2}
                  disabled={customBusy() || !customOpen()}
                />
              </View>
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-main-mode" label={t("agents.custom.main_mode")} value={() => customDraft().mainMode} onChange={(mainMode) => updateDraft({ mainMode })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField testID="custom-agent-main-args" label={t("agents.custom.main_args")} value={() => customDraft().mainArgs} onChange={(mainArgs) => updateDraft({ mainArgs })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
              </View>
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-worker-mode" label={t("agents.custom.worker_mode")} value={() => customDraft().workerMode} onChange={(workerMode) => updateDraft({ workerMode })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField testID="custom-agent-worker-args" label={t("agents.custom.worker_args")} value={() => customDraft().workerArgs} onChange={(workerArgs) => updateDraft({ workerArgs })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
              </View>
              {customError() !== null ? (
                <Text
                  testID="agents-custom-error"
                  class="text-destructive"
                  style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                >
                  {renderAgentError(customError()!)}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space(2) }}>
                <ActionKey
                  testID="custom-agent-submit"
                  label={t("agents.custom.submit")}
                  variant="primary"
                  disabled={customBusy() || !customOpen()}
                  onPress={() => void submitCustom()}
                />
              </View>
            </SettingsGroup>
          ) : null}

          {pageError() !== null ? (
            <Text
              testID="agents-error"
              class="text-destructive"
              style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
            >
              {renderAgentError(pageError()!)}
            </Text>
          ) : null}

          {showEmptyLoading() ? (
            <View testID="agents-loading" style={{ paddingVertical: space(2) }}>
              <StatusDot label={t("agents.loading")} variant="busy" size="small" />
            </View>
          ) : (
            <SettingsGroup ref={(r) => (listRef = r)} testID="agents-list">
              <Each of={agentIds()} key={(id) => id}>
                {(idRef) => {
                  const id = untracked(idRef);
                  return (
                    <AgentRow
                      id={id}
                      first={() => agentIds()[0] === id}
                      narrow={narrow}
                      info={() => agents().find((a) => a.decl.id === id)}
                      catalog={() => catalogFor(id)}
                      loadingCatalog={() => catalogLoading().has(id)}
                      catalogError={() => catalogErrors().get(id) ?? null}
                      busy={() => busyAgents().has(id)}
                      onEnable={(on) => {
                        const m = machine();
                        if (m) void mutate(m, id, { op: "enable", id, on });
                      }}
                      onRemove={() => {
                        const m = machine();
                        if (m) void mutate(m, id, { op: "remove", id });
                      }}
                      onLoadCatalog={() => {
                        const m = machine();
                        if (m) void loadCatalog(m, id);
                      }}
                      onModel={(model, on) => {
                        const m = machine();
                        if (m) void mutate(m, id, { op: "model", agent: id, model, on });
                      }}
                      onAddModel={(model) => {
                        const m = machine();
                        return m ? addManualModel(m, id, model) : Promise.resolve(false);
                      }}
                      onLayoutShift={() => {
                        if (!reduceMotion()) listRef?.animateLayout(shift(duration("sheet")));
                      }}
                    />
                  );
                }}
              </Each>
            </SettingsGroup>
          )}
        </View>
      )}
    </View>
  );
}
