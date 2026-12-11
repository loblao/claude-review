# Changelog

## 0.3.0 (2026-12-11)

- Only Claude's changes are reviewed. The hook now also runs after each edit (`PostToolUse`), and the review replays the before and after snapshots: edits made by you or by other tools in between are merged into the base instead of showing up as Claude's.
- Cursor's own agent runs Claude Code hooks too. Its calls are now ignored.
- The list is grouped by agent: one entry per Claude Code session (and per subagent), named after the session title, with the files it changed under it. A file changed by several agents shows each agent's changes separately.
- Each accept/reject widget names the agent that made the change. The first-line file actions have one accept and reject pair per agent.
- The accept/reject widget is a single line (agent · summary · ✓ ↺) instead of a header with a comment under it. A widget hidden with the editor's trash button comes back when its file comes into view again.
- Clicking a file in the list opens the file itself at its first change instead of a diff. The diff is a button on the file.
- New commands to accept or reject everything one agent changed.
- State moved to `~/.claude-review/state/`. The hook setting needs a `PostToolUse` entry as well (see the README).
- Upgrading: the 0.2 queue in `~/.claude-review/pending/` is no longer read. Accept or reject what is in it before upgrading.

## 0.2.0 (2026-12-11)

- Moved to its own repository, with a standard layout (`src/`, `hook/`, `test/`, `scripts/`).
- All user-facing text is in English.
- The end-to-end test uses bundled fixtures instead of files from another project.
- Added tests for the hook (`test/hook.test.js`).

## 0.1.1 (2026-12-11)

- The accept/reject widget shows only a summary of the change ("1 line → 2 lines"). The changed lines are already highlighted in the editor.

## 0.1.0 (2026-12-11)

- First version: a review queue for Claude Code edits, with inline diffs, per-change and per-file accept and reject, a sidebar list and a status bar item.
