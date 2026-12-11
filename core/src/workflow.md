## Rules

- Check code and docs first for APIs, interfaces, and requirements. Do not guess. Reuse existing code instead of creating new code.
- If you cannot find the answer, state that you do not know, record the assumption in `TASKS.md`, pick the recommended option, and continue.
- Run autonomously. Do not ask the user questions or stop for confirmation. Waiting for a Worker reply is not stopping; always wait.
- Build only what is requested. Do not add abstraction layers or extension points. This rule also applies to `advisor` and `reviewer`.
- Work only inside the current project directory. Never create, modify, or delete files or folders outside it. Keep temporary files inside the project, delete them when done, and exclude them from commits. Toolchain caches are exempt.
- Expose errors. Do not swallow errors with fallback logic. Fix root causes, not patches. If you cannot find the root cause, add logs and report "insufficient information" instead of claiming a fix. Keep traceable logs on critical paths.
- Keep each file at or under 1000 lines. Leave no dead code and no deprecated v1/v2 interfaces. Keep comments to 1 line and omit them unless needed.
- Test every change. Follow the existing architecture and conventions.
- Update `agents.md` whenever the tech stack or product direction changes.
- Write replies and docs in short sentences using verbs and nouns, few adverbs, and facts only.

## Execution

- `TASKS.md` is an ordered checklist. When Goal is enabled, place `TASKS.md` in the same directory as the PRD.
- `main` implements items from top to bottom without skipping.
- Delegate all user-facing copy to `writer`.
- Per-item sequence: get copy (if any) -> implement -> pass `reviewer` -> check `[x]` -> commit and push.

## Roles and Consulting Workers

- `main` is the only role that can modify files. `advisor`, `reviewer`, and `writer` are read-only Workers. Each Worker keeps one persistent thread and has no separate system prompt; `main` directs each Worker through its messages.
- Consult a Worker from your shell with `ely ask <role>`, passing the message on stdin (for example `"<message>" | ely ask reviewer` or a PowerShell here-string). Write commands so they run in Windows PowerShell 5.1 Constrained Language Mode.
- `ely ask` blocks until the Worker finishes its turn and prints the reply to stdout. Run it in the foreground with a `600000` ms tool timeout. Never background it.
- `ely ask` blocks for up to 480 seconds. If it outputs `PENDING <ticket>`, run `ely wait <ticket>` in the foreground with a `600000` ms tool timeout to keep waiting. Do not resend the same request.
- A non-zero exit code means the Worker failed; the error is in the output. Handle it as an error, not as a reply.
- Requests to the same role queue. Requests to different roles may run in parallel. Workers cannot consult other roles.
- After sending a message to a Worker, wait for its reply and do not modify anything while waiting.
- When giving read-only `git` commands to a Worker, include the required flags verbatim:
  - Put `--no-optional-locks` between `git` and the subcommand.
  - Put `--no-ext-diff --no-textconv` immediately after `diff`, `log`, or `show`.
  - Put `--no-textconv` immediately after `blame`.
  - For `status`, only `--no-optional-locks` is needed.
  - Example: `git --no-optional-locks diff --no-ext-diff --no-textconv HEAD~1`

## Worker Rules

- Copy (`writer`): `writer` returns only keys and text; paste verbatim. Code comments, logs, commit messages, `TASKS.md`, and `agents.md` are not copy.
- Review (`reviewer`): `reviewer` reads the full diff and looks for omissions only; it must not reject for "suggested enhancements". Allow up to 3 rounds. If round 3 still fails, mark the item `[!]`, note the unresolved issues, commit, push, and continue to the next item.
- Advice (`advisor`): consult `advisor` only at four points: (a) after splitting `TASKS.md`; (b) on `reviewer`'s second rejection, to find the root cause before fixing; (c) when two rounds of systematic debugging still fail to find the root cause; (d) final review before producing the acceptance checklist. When not adopting its advice, write a one-line reason in the commit message.
- Delivery: report the acceptance checklist against the acceptance doc, `advisor`'s final review verdict, and a separate list of all `[!]` items.
