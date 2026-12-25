import type { Attached } from "../protocol/Attached";
import type { AttachedKind } from "../protocol/AttachedKind";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Media } from "../protocol/Media";
import type { Permit } from "../protocol/Permit";
import type { PermitScope } from "../protocol/PermitScope";
import type { Question } from "../protocol/Question";
import type { QuestionAnswer } from "../protocol/QuestionAnswer";
import type { QuestionKind } from "../protocol/QuestionKind";
import type { QuestionOption } from "../protocol/QuestionOption";
import type { Status } from "../protocol/Status";
import type { Step } from "../protocol/Step";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";

type Fields = Record<string, unknown>;
type Check = (v: unknown) => boolean;
const str: Check = (v) => typeof v === "string";
const num: Check = (v) => typeof v === "number" && Number.isFinite(v);
const bool: Check = (v) => typeof v === "boolean";
const any: Check = () => true;
const opt = (c: Check): Check => (v) => v === undefined || c(v);
const nil = (c: Check): Check => (v) => v === undefined || v === null || c(v);
/** One of the values a generated union lists; the record keeps the list equal to the type. */
const one = <T extends string>(values: Record<T, 1>): Check => (v) => typeof v === "string" && Object.prototype.hasOwnProperty.call(values, v);
const ERROR_KINDS = one<ErrorKind>({
  bad_request: 1, unavailable: 1, forbidden: 1, invalid_code: 1, rate_limited: 1, upstream: 1, session_not_found: 1, thread_not_found: 1, not_dir: 1,
  dir_busy: 1, running: 1, no_progress: 1, goal_limit: 1, unknown_agent: 1, workflow_not_found: 1, mcp_not_found: 1, mcp_check: 1, mcp_changed: 1,
  skill_not_found: 1, automation_not_found: 1, not_worker: 1, builtin: 1, duplicate: 1, invalid: 1, not_installed: 1, agent_disabled: 1,
  unknown_model: 1, model_disabled: 1, unusable: 1, needs_login: 1, missing_executable: 1, no_load: 1, no_fork: 1, mode_missing: 1,
  worker_mode_required: 1, config_rejected: 1, acp_session: 1, mode_locked: 1, mode_lost: 1, process_group: 1, agent: 1, store: 1, file_not_found: 1,
  outside_dir: 1, not_file: 1, too_large: 1, not_text: 1, control_chars: 1, no_git: 1, no_checkpoint: 1, git: 1, io: 1, cancelled: 1
});
const list = (c: Check): Check => (v) => Array.isArray(v) && v.every(c);
const obj = (fields: Record<string, Check>): Check => (v) =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.entries(fields).every(([k, c]) => c((v as Fields)[k]));
/** `obj` with a check for every field the generated type has, so one the protocol gains does not compile until it is checked. */
const all = <T>(fields: Record<keyof T, Check>): Check => obj(fields);
const event = <K extends ThreadEvent["type"]>(fields: Record<Exclude<keyof Extract<ThreadEvent, { type: K }>, "seq" | "at" | "type">, Check>): Check => obj(fields);
const block: Check = (v) => obj({ type: str })(v) && ((v as Fields).type !== "diff" || obj({ path: str, oldText: nil(str), newText: str })(v));
const TOOL_KINDS = one<NonNullable<Tool["kind"]>>({ read: 1, edit: 1, delete: 1, move: 1, search: 1, execute: 1, think: 1, fetch: 1, switch_mode: 1, other: 1 });
const TOOL_STATUSES = one<NonNullable<Tool["status"]>>({ pending: 1, in_progress: 1, completed: 1, failed: 1 });
const tool: Record<keyof Tool, Check> = { id: str, title: nil(str), kind: opt(TOOL_KINDS), status: opt(TOOL_STATUSES), input: any, output: any, content: opt(list(block)), terminal: nil(str), exit: nil(num), parent: opt(str) };
const permit = all<Permit>({ id: str, name: str, kind: one<Permit["kind"]>({ allow_once: 1, allow_always: 1, reject_once: 1, reject_always: 1 }), scope: opt(one<PermitScope>({ session: 1 })), covers: opt(list(str)) });
const question = all<Question>({
  id: str, kind: one<QuestionKind>({ single: 1, multi: 1, text: 1 }), header: opt(str), text: str, custom: opt(bool), required: opt(bool), secret: opt(bool),
  options: opt(list(all<QuestionOption>({ value: str, label: str, description: opt(str) }))),
});
const answer = all<QuestionAnswer>({ id: str, picked: opt(list(str)), text: opt(str) });
const resolution: Check = (v) => v === "cancelled" || v === "rejected" || obj({ chosen: str })(v);
/** Every field the flow and the approval card read, by event type, as the generated types declare them, enums to their listed values. */
const SHAPES: Record<ThreadEvent["type"], Check> = {
  user: event<"user">({ text: str, files: opt(list(all<Attached>({ kind: one<AttachedKind>({ image: 1, file: 1, skill: 1 }), name: str, mime: nil(str), path: str, size: num }))), turn: opt(num), joined: opt(bool), item: opt(str) }),
  text: event<"text">({ text: str }),
  thought: event<"thought">({ text: str }),
  media: event<"media">({ kind: one<Media["kind"]>({ image: 1, audio: 1, resource: 1, resource_link: 1 }), mime: nil(str), uri: nil(str), name: nil(str) }),
  tool: obj(tool),
  plan: event<"plan">({ steps: list(all<Step>({ content: str, priority: one<Step["priority"]>({ high: 1, medium: 1, low: 1 }), status: one<Step["status"]>({ pending: 1, in_progress: 1, completed: 1 }) })) }),
  usage: event<"usage">({ tokens: num, input: opt(num), output: opt(num), thought: opt(num), cached_read: opt(num), cached_write: opt(num) }),
  consult: event<"consult">({ role: str, ms: num }),
  permission: event<"permission">({ id: str, tool: opt(obj(tool)), options: opt(list(permit)), questions: opt(list(question)), answers: opt(list(answer)), outcome: opt(resolution) }),
  status: event<"status">({ status: one<Status>({ running: 1, waiting: 1, stuck: 1, done: 1 }), turn: opt(num) }),
  error: event<"error">({ message: str, kind: opt(ERROR_KINDS) }),
};

/** The events of a frame or page as sent, refused unless each has a positive integer seq, a time, a known type and that type's fields. */
export function checked(events: unknown): ThreadEvent[] {
  if (!Array.isArray(events)) throw new Error("events are not an array");
  for (const e of events as Array<Fields | null>) {
    const shape = e && typeof e.type === "string" && Object.prototype.hasOwnProperty.call(SHAPES, e.type) ? SHAPES[e.type as ThreadEvent["type"]] : undefined;
    if (!e || !Number.isSafeInteger(e.seq) || (e.seq as number) < 1 || !num(e.at) || !shape?.(e)) {
      throw new Error(`malformed event ${JSON.stringify(e)?.slice(0, 200)}`);
    }
  }
  return events as ThreadEvent[];
}

/** A page read from Core holds consecutive sequence numbers. */
export const contiguous = (events: readonly ThreadEvent[]) => events.every((e, i) => i === 0 || e.seq === events[i - 1].seq + 1);
