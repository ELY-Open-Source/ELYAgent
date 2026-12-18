import { cleanup, computed, createAnimatedValue, effect, reduceMotion, signal, Text, token, untracked, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { McpEntry } from "../protocol/McpEntry";
import type { McpCheck } from "../protocol/McpCheck";
import type { McpList } from "../protocol/McpList";
import type { McpSave } from "../protocol/McpSave";
import type { McpServers } from "../protocol/McpServers";
import type { McpTools } from "../protocol/McpTools";
import { StatusDot } from "../ui/kit";
import { duration, fade, nudge, slide, tactile } from "../ui/motion";
import { row, space, type } from "../ui/tokens";
import { ActionKey, hairline, InlineInput, rowHover, SettingsGroup, ToggleSwitch } from "./controls";
import { applyDraft, MASK, mcpProblem, OWN, sameServer, serverJson, serverTarget, unsupportedBy, withEnabled, without, type McpDraft, type McpProblem } from "./mcp";

const JSON_MIN = 120;
const JSON_MAX = 320;
const body = { fontSize: type.body.size, lineHeight: type.body.line } as const;
const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

export type McpPageProps = {
  machineId: () => string | null;
  online: (machineId: string | null) => boolean;
  onList: (machineId: string) => Promise<McpList>;
  onSave: (machineId: string, req: McpSave) => Promise<McpList>;
  onCheck: (machineId: string, req: McpCheck) => Promise<McpTools>;
  onListAgents: (machineId: string) => Promise<Agents>;
};

/** A check that runs, or what the last one found; `id` tells a later check's reply from an earlier one's. */
type Check = { id: number } & ({ running: true } | { tools: number } | { error: string });

const problemText = (p: McpProblem) => t(p.key, { name: p.name ?? "" });

/** Settings -> MCP page: the selected machine's servers with a switch and a check each; a name and a JSON box add or edit them. */
export function McpPage(props: McpPageProps) {
  const entries = signal<McpEntry[]>([]);
  const agents = signal<AgentInfo[]>([]);
  const loading = signal(false);
  const loaded = signal(false);
  /** The revision of the file the list shows; a save carries it, and Core refuses it once the file has moved on. */
  const revision = signal<string | null>(null);
  const busy = signal(false);
  const pageError = signal<McpProblem | null>(null);
  const draft = signal<McpDraft | null>(null);
  const formError = signal<McpProblem | null>(null);
  const confirming = signal(false);
  const checks = signal<ReadonlyMap<string, Check>>(new Map());
  let gen = 0;
  let listSeq = 0;
  let checkSeq = 0;
  let active: string | null = null;
  let wasOnline = false;

  const setCheck = (name: string, check: Check | null) => {
    const next = new Map(checks());
    if (check) next.set(name, check);
    else next.delete(name);
    checks.set(next);
  };

  /** Takes a list from Core. A new revision from a read may hold anyone's change: every check result goes and an open edit of a saved server closes. One from this page's own save holds only that change; otherwise a check result stays while its server and missing variables are as they were. */
  const take = (list: McpList, own: boolean) => {
    const moved = list.revision !== revision();
    const old = entries();
    const same = (n: string) => {
      const [a, b] = [list.servers.find((e) => e.name === n), old.find((e) => e.name === n)];
      return (own || !moved) && sameServer(a?.server, b?.server ?? null) && (a?.missing ?? []).join("\n") === (b?.missing ?? []).join("\n");
    };
    checks.set(new Map([...checks()].filter(([n]) => same(n))));
    if (moved && !own && draft()?.previous != null) {
      console.warn(`mcp: mcp.json moved to ${list.revision}; the open editor of ${draft()!.previous} closes`);
      draft.set(null);
      formError.set(null);
      confirming.set(false);
    }
    entries.set(list.servers);
    revision.set(list.revision);
    loaded.set(true);
  };

  const load = (id: string, at: number) => {
    const seq = ++listSeq;
    loading.set(true);
    pageError.set(null);
    props.onList(id).then(
      (list) => {
        if (at !== gen || seq !== listSeq) return;
        take(list, false);
        loading.set(false);
      },
      (e) => {
        if (at !== gen || seq !== listSeq) return;
        console.error(`mcp: mcp.list failed for ${id}: ${e}`);
        pageError.set(mcpProblem(e));
        loading.set(false);
      },
    );
    props.onListAgents(id).then(
      (res) => {
        if (at === gen) agents.set(res.agents);
      },
      (e) => {
        if (at !== gen) return;
        console.error(`mcp: agents.list failed for ${id}: ${e}`);
        agents.set([]);
        pageError.set(mcpProblem(e));
      },
    );
  };

  effect(() => {
    const id = props.machineId();
    const on = props.online(id);
    const switched = id !== active;
    const back = !switched && on && !wasOnline;
    active = id;
    wasOnline = on;
    if (switched) {
      const at = ++gen;
      untracked(() => {
        entries.set([]);
        agents.set([]);
        loaded.set(false);
        revision.set(null);
        busy.set(false);
        pageError.set(null);
        draft.set(null);
        formError.set(null);
        confirming.set(false);
        checks.set(new Map());
      });
      if (id && on) load(id, at);
      else loading.set(false);
      return;
    }
    if (back && id) load(id, gen);
  });
  cleanup(() => ++gen);

  /** Checks the server as the list shows it: Core refuses once the file has moved on, and the list reloads. */
  const check = (name: string) => {
    const id = props.machineId();
    const base = revision();
    if (!id || base === null) return;
    const at = gen;
    const token = ++checkSeq;
    const mine = () => at === gen && checks().get(name)?.id === token;
    setCheck(name, { id: token, running: true });
    props.onCheck(id, { name, revision: base }).then(
      (r) => {
        if (mine()) setCheck(name, { id: token, tools: r.tools.length });
      },
      (e) => {
        if (!mine()) return;
        console.error(`mcp: mcp.check ${name} on ${base} failed on ${id}: ${e}`);
        const p = mcpProblem(e);
        if (p.key !== "mcp.error.changed") return setCheck(name, { id: token, error: p.detail ?? problemText(p) });
        setCheck(name, null);
        load(id, at);
        pageError.set(p);
      },
    );
  };

  /** Saves the whole file on the list's revision; on success the reply becomes the list and `after` runs with it. When the file has moved on, the list reloads and the page says so. */
  const save = async (servers: McpServers, onError: (p: McpProblem) => void, after?: (list: McpList) => void) => {
    const id = props.machineId();
    const base = revision();
    if (!id || !props.online(id) || busy() || base === null) return;
    const at = gen;
    ++listSeq;
    busy.set(true);
    try {
      const list = await props.onSave(id, { revision: base, servers });
      if (at !== gen) return;
      ++listSeq;
      take(list, true);
      loading.set(false);
      pageError.set(null);
      after?.(list);
    } catch (e) {
      if (at !== gen) return;
      console.error(`mcp: mcp.save on ${base} failed for ${id}: ${e}`);
      const p = mcpProblem(e);
      if (p.key !== "mcp.error.changed") return onError(p);
      load(id, at);
      pageError.set(p);
    } finally {
      if (at === gen) busy.set(false);
    }
  };

  const open = (next: McpDraft | null) => {
    if (busy()) return;
    draft.set(next);
    formError.set(null);
    confirming.set(false);
  };

  const submit = () => {
    const cur = draft();
    if (!cur) return;
    const made = applyDraft(entries(), cur);
    if (!made.ok) return formError.set(made.error);
    formError.set(null);
    void save(made.servers, (p) => formError.set(p), (list) => {
      draft.set(null);
      if (cur.previous !== null) setCheck(cur.previous, null);
      for (const name of made.names) {
        setCheck(name, null);
        if (list.servers.some((e) => e.name === name && !e.server.disabled)) check(name);
      }
    });
  };

  const remove = () => {
    const name = draft()?.previous;
    if (!name) return;
    if (!confirming()) return confirming.set(true);
    void save(without(entries(), name), (p) => formError.set(p), () => {
      draft.set(null);
      setCheck(name, null);
    });
  };

  const isOnline = computed(() => props.online(props.machineId()));
  const off = () => busy() || !isOnline() || revision() === null;
  const adding = computed(() => draft()?.previous === null);
  const empty = computed(() => loaded() && entries().length === 0 && !adding());
  const listed = computed(() => adding() || entries().length > 0);

  const editor = (): JSX.Element => {
    const shown = createAnimatedValue(0);
    void (reduceMotion() ? fade(shown, 1) : slide(shown, 1, duration("sheet")));
    const saved = untracked(draft)?.previous !== null;
    const edit = (change: Partial<McpDraft>) => {
      const cur = draft();
      if (!cur) return;
      draft.set({ ...cur, ...change });
      formError.set(null);
      confirming.set(false);
    };
    return (
      <View testID="mcp-editor" style={{ gap: space(3), padding: space(3), opacity: shown, translate: reduceMotion() ? undefined : [0, nudge(shown)] }}>
        <View style={{ gap: space(1) }}>
          <Text class="text-muted-foreground" style={{ ...small, fontWeight: type.smallStrong.weight }}>
            {t("mcp.name")}
          </Text>
          <InlineInput testID="mcp-name" insideCard mono accessibilityLabel={t("mcp.name")} placeholder={t("mcp.name.placeholder")} value={() => draft()?.name ?? ""} disabled={off()} onChange={(name) => edit({ name })} />
        </View>
        <View style={{ gap: space(1) }}>
          <Text class="text-muted-foreground" style={{ ...small, fontWeight: type.smallStrong.weight }}>
            {t("mcp.json")}
          </Text>
          <InlineInput
            testID="mcp-json"
            insideCard
            multiline
            mono
            minHeight={JSON_MIN}
            maxHeight={JSON_MAX}
            accessibilityLabel={t("mcp.json")}
            placeholder={t("mcp.json.placeholder")}
            value={() => draft()?.json ?? ""}
            disabled={off()}
            onChange={(json) => edit({ json })}
          />
          <Text testID="mcp-json-hint" class="text-muted-foreground" style={small}>
            {t("mcp.json.hint")}
          </Text>
          {(draft()?.json ?? "").includes(MASK) ? (
            <Text testID="mcp-masked" class="text-muted-foreground" style={small}>
              {t("mcp.masked")}
            </Text>
          ) : null}
        </View>
        {formError() !== null ? (
          <View testID="mcp-form-error" role="alert" style={{ gap: space(1) }}>
            <Text class="text-destructive" style={small}>
              {problemText(formError()!)}
            </Text>
            {formError()!.detail ? (
              <Text class="text-destructive" style={{ ...small, fontFamily: token("font-mono") }}>
                {formError()!.detail!}
              </Text>
            ) : null}
          </View>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(2) }}>
          <ActionKey testID="mcp-save" label={t("mcp.save")} variant="primary" disabled={off()} onPress={submit} />
          <ActionKey testID="mcp-cancel" label={t("mcp.cancel")} variant="subtle" insideCard disabled={busy()} onPress={() => open(null)} />
          {saved ? <ActionKey testID="mcp-delete" label={t(confirming() ? "mcp.delete.confirm" : "mcp.delete")} variant="danger" disabled={off()} onPress={remove} /> : null}
        </View>
      </View>
    );
  };

  return (
    <View testID="settings-mcp" style={{ gap: space(4) }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(3) }}>
        {!isOnline() ? (
          <Text testID="mcp-offline" class="text-muted-foreground" style={body}>
            {t("mcp.offline")}
          </Text>
        ) : loading() && !loaded() ? (
          <StatusDot testID="mcp-loading" label={t("mcp.loading")} variant="busy" size="small" />
        ) : (
          <View />
        )}
        <ActionKey testID="mcp-new" label={t("mcp.new")} variant="primary" icon="plus" disabled={off() || adding()} onPress={() => open({ previous: null, name: "", json: "" })} />
      </View>
      {pageError() !== null ? (
        <View testID="mcp-page-error" role="alert" style={{ gap: space(1) }}>
          <Text class="text-destructive" style={small}>
            {problemText(pageError()!)}
          </Text>
          {pageError()!.detail ? (
            <Text class="text-destructive" style={{ ...small, fontFamily: token("font-mono") }}>
              {pageError()!.detail!}
            </Text>
          ) : null}
        </View>
      ) : null}
      {empty() ? (
        <Text testID="mcp-empty" class="text-muted-foreground" style={body}>
          {t("mcp.empty")}
        </Text>
      ) : null}
      {listed() ? (
        <SettingsGroup testID="mcp-list">
          {adding() ? editor() : null}
          <Each of={entries()} key={(e) => e.name}>
            {(entry) => <McpRow entry={entry} first={() => !adding() && entries()[0]?.name === entry().name} />}
          </Each>
        </SettingsGroup>
      ) : null}
    </View>
  );

  function McpRow(p: { entry: () => McpEntry; first: () => boolean }) {
    const name = untracked(p.entry).name;
    const editing = computed(() => draft()?.previous === name);
    const result = computed(() => checks().get(name) ?? null);
    const on = () => !p.entry().server.disabled;
    const unsupported = computed(() => unsupportedBy(p.entry().server, agents()));
    const flip = (next: boolean) => void save(withEnabled(entries(), name, next), (e) => pageError.set(e));
    return (
      <View testID={`mcp:${name}`} style={{ borderTopWidth: p.first() ? 0 : 1, borderTopColor: hairline() }}>
        <View
          testID={`mcp-row:${name}`}
          role="button"
          accessibilityLabel={name}
          accessibilityState={{ expanded: editing() }}
          disabled={busy()}
          onPress={() => open(editing() ? null : { previous: name, name, json: serverJson(p.entry().server) })}
          hoverStyle={{ backgroundColor: rowHover() }}
          style={{ minHeight: row.control, flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(3), paddingVertical: space(1), ...tactile("background-color") }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text class={on() ? "text-foreground" : "text-muted-foreground"} style={{ ...body, numberOfLines: 1, fontWeight: type.bodyStrong.weight, fontFamily: token("font-mono") }}>
              {name}
            </Text>
            <Text testID={`mcp-target:${name}`} class="text-muted-foreground" style={{ ...small, numberOfLines: 1, fontFamily: token("font-mono") }}>
              {serverTarget(p.entry().server)}
            </Text>
            {p.entry().missing?.length ? (
              <Text testID={`mcp-missing:${name}`} class="text-destructive" style={small}>
                {t("mcp.missing", { names: p.entry().missing!.join(", ") })}
              </Text>
            ) : null}
            {name === OWN ? (
              <Text testID={`mcp-reserved:${name}`} class="text-destructive" style={small}>
                {t("mcp.reserved")}
              </Text>
            ) : null}
            {unsupported().length > 0 ? (
              <Text testID={`mcp-unsupported:${name}`} class="text-muted-foreground" style={small}>
                {t("mcp.unsupported", { agents: unsupported().join(", ") })}
              </Text>
            ) : null}
            {result() && "error" in result()! ? (
              <Text testID={`mcp-check-error:${name}`} role="alert" class="text-destructive" style={{ ...small, fontFamily: token("font-mono") }}>
                {(result() as { error: string }).error}
              </Text>
            ) : null}
          </View>
          {result() && "tools" in result()! ? (
            <Text testID={`mcp-tools:${name}`} class="text-muted-foreground" style={{ ...small, numberOfLines: 1 }}>
              {t("mcp.tools", { count: (result() as { tools: number }).tools })}
            </Text>
          ) : null}
          <ActionKey
            testID={`mcp-check:${name}`}
            label={t(result() && "running" in result()! ? "mcp.checking" : "mcp.check")}
            variant="subtle"
            insideCard
            disabled={!isOnline() || revision() === null || (result() !== null && "running" in result()!)}
            onPress={() => check(name)}
          />
          <ToggleSwitch testID={`mcp-toggle:${name}`} checked={on} disabled={() => off() || editing()} accessibilityLabel={t("mcp.enabled", { name })} onChange={flip} />
        </View>
        {editing() ? editor() : null}
      </View>
    );
  }
}
