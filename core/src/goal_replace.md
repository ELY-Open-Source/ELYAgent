The previous Goal has been replaced. Follow these steps:
- Ignore any previously registered task list file.
- Split the new goal into a Markdown checklist file using `- [ ] item` lines.
- Run `ely tasks <path>` in your shell to register the new checklist. Even if you overwrite the previous file, run `ely tasks <path>` again.
- Complete items one by one and change each finished item to `[x]`.
- Mark any item you cannot complete as `[!]` with a short reason.
- Keep working without asking the user. Core checks only the newly registered file: no `[ ]` left means done. While `[ ]` items remain, Core sends a continue message after each turn and marks the session stuck after 3 turns with no progress (more `[x]`/`[!]` or a new git commit).
