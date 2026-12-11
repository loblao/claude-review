# Changelog

## 0.2.0 (2026-12-11)

- Moved to its own repository, with a standard layout (`src/`, `hook/`, `test/`, `scripts/`).
- All user-facing text is in English.
- The end-to-end test uses bundled fixtures instead of files from another project.
- Added tests for the hook (`test/hook.test.js`).

## 0.1.1 (2026-12-11)

- The accept/reject widget shows only a summary of the change ("1 line → 2 lines"). The changed lines are already highlighted in the editor.

## 0.1.0 (2026-12-11)

- First version: a review queue for Claude Code edits, with inline diffs, per-change and per-file accept and reject, a sidebar list and a status bar item.
