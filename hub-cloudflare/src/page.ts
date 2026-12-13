import { formatCode } from "./crypto";

export type Lang = "en" | "zh-CN";

export type CopyKey =
  | "page.title"
  | "auth.secret"
  | "auth.enter"
  | "auth.invalid"
  | "auth.signout"
  | "lang.en"
  | "lang.zh"
  | "code.heading"
  | "code.generate"
  | "code.expires"
  | "machines.heading"
  | "machines.empty"
  | "devices.heading"
  | "devices.empty"
  | "status.online"
  | "status.offline"
  | "action.revoke"
  | "error.misconfigured"
  | "error.csrf"
  | "error.revoked_missing";

/** Verbatim user-visible copy authored by writer. */
const COPY: Record<Lang, Record<CopyKey, string>> = {
  en: {
    "page.title": "Ely Hub",
    "auth.secret": "Hub secret",
    "auth.enter": "Enter",
    "auth.invalid": "Invalid secret",
    "auth.signout": "Sign out",
    "lang.en": "English",
    "lang.zh": "中文",
    "code.heading": "Pairing code",
    "code.generate": "Generate code",
    "code.expires": "Expires in {minutes} min",
    "machines.heading": "Machines",
    "machines.empty": "No paired machines",
    "devices.heading": "Devices",
    "devices.empty": "No paired devices",
    "status.online": "Online",
    "status.offline": "Offline",
    "action.revoke": "Revoke",
    "error.misconfigured": "HUB_SECRET is not configured",
    "error.csrf": "Cross-site request rejected",
    "error.revoked_missing": "Entry not found or already revoked",
  },
  "zh-CN": {
    "page.title": "Ely Hub",
    "auth.secret": "Hub 口令",
    "auth.enter": "进入",
    "auth.invalid": "口令错误",
    "auth.signout": "退出",
    "lang.en": "English",
    "lang.zh": "中文",
    "code.heading": "配对码",
    "code.generate": "生成配对码",
    "code.expires": "{minutes} 分钟内有效",
    "machines.heading": "机器",
    "machines.empty": "无已配对机器",
    "devices.heading": "设备",
    "devices.empty": "无已配对设备",
    "status.online": "在线",
    "status.offline": "离线",
    "action.revoke": "吊销",
    "error.misconfigured": "未配置 HUB_SECRET",
    "error.csrf": "跨站请求被拒绝",
    "error.revoked_missing": "目标不存在或已吊销",
  },
};

export function pickLang(url: URL, acceptLanguage: string | null): Lang {
  const param = url.searchParams.get("lang");
  if (param === "zh-CN" || param === "zh") return "zh-CN";
  if (param === "en") return "en";
  if (acceptLanguage && /\bzh\b/i.test(acceptLanguage)) return "zh-CN";
  return "en";
}

export function text(lang: Lang, key: CopyKey, vars?: Record<string, string | number>): string {
  let out = COPY[lang][key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replace(`{${k}}`, String(v));
    }
  }
  return out;
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface PairedEntry {
  id: string;
  kind: "machine" | "device";
  name: string;
  online: boolean;
}

export interface PairingViewState {
  code?: { value: string; minutes: number };
  notice?: CopyKey;
  machines: PairedEntry[];
  devices: PairedEntry[];
}

const STYLE = `
:root {
  --bg: #f6f6f4;
  --fg: #141413;
  --muted: #686864;
  --surface: #ecece8;
  --border: #d4d4ce;
  --accent: #d9532f;
  --accent-fg: #ffffff;
  --danger: #b42318;
  --ok: #1f7a4c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111110;
    --fg: #f2f2ee;
    --muted: #9a9a94;
    --surface: #1b1b19;
    --border: #2c2c28;
    --accent: #e8603a;
    --accent-fg: #111110;
    --danger: #f06a5f;
    --ok: #3fb975;
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--fg);
  font: 400 14px/20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  padding: 32px 24px 64px;
}
main { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 36px; }
header { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
h1 { font-size: 18px; line-height: 24px; font-weight: 600; letter-spacing: -0.01em; }
h2 { font-size: 15px; line-height: 20px; font-weight: 600; }
.bar { display: flex; align-items: center; gap: 12px; }
section { display: flex; flex-direction: column; gap: 16px; }
.inline { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
input[type="password"] {
  height: 36px;
  min-width: 240px;
  flex: 1;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--fg);
  font: inherit;
}
input[type="password"]:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
button, a.link {
  height: 32px;
  padding: 0 12px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--fg);
  font: 500 13px/30px inherit;
  text-decoration: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
button.danger { color: var(--danger); }
.code {
  font: 600 22px/28px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  letter-spacing: 0.08em;
  padding: 8px 12px;
  border-radius: 4px;
  background: var(--surface);
  user-select: all;
}
.meta { color: var(--muted); font-size: 13px; }
.err { color: var(--danger); font-size: 13px; font-weight: 500; }
ul { list-style: none; display: flex; flex-direction: column; gap: 8px; }
li { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 36px; padding: 4px 0; }
.row-main { display: flex; align-items: center; gap: 12px; min-width: 0; }
.name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mono { font: 400 12px/16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--muted); }
.dot { width: 8px; height: 8px; border-radius: 999px; background: var(--muted); flex-shrink: 0; }
.dot.on { background: var(--ok); }
`.trim();

export function pageHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  });
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
  }
  return headers;
}

function langSwitch(lang: Lang): string {
  const next: Lang = lang === "zh-CN" ? "en" : "zh-CN";
  const label = next === "en" ? text(lang, "lang.en") : text(lang, "lang.zh");
  return `<a class="link" href="/?lang=${next}">${esc(label)}</a>`;
}

function shell(lang: Lang, headerRight: string, body: string): string {
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(text(lang, "page.title"))}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>
<h1>${esc(text(lang, "page.title"))}</h1>
<div class="bar">${headerRight}</div>
</header>
${body}
</main>
</body>
</html>`;
}

export function renderLoginPage(lang: Lang, error?: CopyKey): string {
  const errHtml = error ? `<p class="err" role="alert">${esc(text(lang, error))}</p>` : "";
  const body = `<section>
<form method="post" action="/?lang=${lang}" class="inline">
<input type="hidden" name="action" value="login">
<input type="password" name="secret" autocomplete="current-password" required aria-label="${esc(text(lang, "auth.secret"))}" placeholder="${esc(text(lang, "auth.secret"))}">
<button type="submit" class="primary">${esc(text(lang, "auth.enter"))}</button>
</form>
${errHtml}
</section>`;
  return shell(lang, langSwitch(lang), body);
}

export function renderErrorPage(lang: Lang, error: CopyKey): string {
  const body = `<section><p class="err" role="alert">${esc(text(lang, error))}</p></section>`;
  return shell(lang, langSwitch(lang), body);
}

function renderList(lang: Lang, items: PairedEntry[], emptyKey: CopyKey, showOnline: boolean): string {
  if (items.length === 0) {
    return `<p class="meta">${esc(text(lang, emptyKey))}</p>`;
  }
  const rows = items.map((item) => {
    const status = showOnline
      ? `<span class="dot${item.online ? " on" : ""}" aria-hidden="true"></span><span class="meta">${esc(
          text(lang, item.online ? "status.online" : "status.offline"),
        )}</span>`
      : "";
    return `<li data-id="${esc(item.id)}" data-kind="${item.kind}" data-online="${String(item.online)}">
<div class="row-main">${status}<span class="name">${esc(item.name)}</span><span class="mono">${esc(item.id)}</span></div>
<form method="post" action="/?lang=${lang}">
<input type="hidden" name="action" value="revoke">
<input type="hidden" name="id" value="${esc(item.id)}">
<button type="submit" class="danger">${esc(text(lang, "action.revoke"))}</button>
</form>
</li>`;
  });
  return `<ul>${rows.join("")}</ul>`;
}

export function renderPairingPage(lang: Lang, state: PairingViewState): string {
  const signout = `<form method="post" action="/?lang=${lang}"><input type="hidden" name="action" value="logout"><button type="submit">${esc(
    text(lang, "auth.signout"),
  )}</button></form>`;
  const codeBlock = state.code
    ? `<div class="inline"><code id="pairing-code" data-code="${esc(state.code.value)}" class="code">${esc(
        formatCode(state.code.value),
      )}</code><span class="meta">${esc(text(lang, "code.expires", { minutes: state.code.minutes }))}</span></div>`
    : "";
  const noticeBlock = state.notice ? `<p class="err" role="alert">${esc(text(lang, state.notice))}</p>` : "";
  const body = `<section>
<h2>${esc(text(lang, "code.heading"))}</h2>
<form method="post" action="/?lang=${lang}" class="inline">
<input type="hidden" name="action" value="code">
<button type="submit" class="primary">${esc(text(lang, "code.generate"))}</button>
</form>
${codeBlock}
${noticeBlock}
</section>
<section>
<h2>${esc(text(lang, "machines.heading"))}</h2>
${renderList(lang, state.machines, "machines.empty", true)}
</section>
<section>
<h2>${esc(text(lang, "devices.heading"))}</h2>
${renderList(lang, state.devices, "devices.empty", false)}
</section>`;
  return shell(lang, `${langSwitch(lang)}${signout}`, body);
}
