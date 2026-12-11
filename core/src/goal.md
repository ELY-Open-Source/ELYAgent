Goal mode is enabled. Follow these steps:
- Split the work into a Markdown checklist file using `- [ ] item` lines.
- Run `ely tasks <path>` in your shell to register that file with Ely. Run it again if you move or rename the file.
- Complete items one by one and change each finished item to `[x]`.
- Mark any item you cannot complete as `[!]` with a short reason.
- Keep working without asking the user. Core checks only this file: no `[ ]` left means done. While `[ ]` items remain, Core sends a continue message after each turn and marks the session stuck after 3 turns with no progress (more `[x]`/`[!]` or a new git commit).
