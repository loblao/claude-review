# Claude Review

Review what [Claude Code](https://docs.anthropic.com/en/docs/claude-code) changed, change by change, inside your editor.

Claude Code applies its edits straight to disk. Claude Review keeps a copy of each file before Claude first touches it and turns the difference into a review queue:

- **Inline diffs** in the file itself, with ✓ accept and ↺ reject on every change.
- **A list of changed files** in the sidebar that grows while Claude works, even before it finishes.
- **A queue that keeps everything** until you decide: across requests, across sessions and across editor restarts.
- **No prompts.** Claude never stops to ask; you review whenever you want.

> Claude Review is a community project. It is not made, endorsed or supported by Anthropic. "Claude" is a trademark of Anthropic.

## How it works

Claude Review has two parts.

1. **A Claude Code hook** (`hook/snapshot.py`). It runs before every `Edit`, `Write` and `NotebookEdit`.
   - The first time Claude edits a file, the hook saves a copy of the file as the review *base*.
   - Later edits of the same file keep that base, so the review always shows everything Claude changed.
   - It prints nothing and always exits 0, so it never blocks an edit.
2. **An editor extension** (`src/`). It compares each base with the file as it is now and shows the differences.
   - **Accept** copies a change into the base.
   - **Reject** puts the base text back into the file.
   - A file leaves the list when no differences are left.

The queue lives in `~/.claude-review/pending/`, as one `<sha1 of path>.base` and one `<sha1 of path>.json` per file. Because it is on disk, closing the editor loses nothing.

## Requirements

- Claude Code, with hooks enabled.
- Python 3, available as `python3`.
- Cursor, or VS Code 1.90 or later.

Developed and tested on Cursor 3.32, which is based on VS Code 1.147. The extension uses only the public VS Code API, so it should work in VS Code too, but that has not been tested yet.

## Installation

### 1. Install the extension

The extension is not on a marketplace yet. Build it and install the package:

```sh
git clone https://github.com/loblao/claude-review.git
cd claude-review
npm run package            # writes dist/claude-review-<version>.vsix
cursor --install-extension dist/claude-review-*.vsix    # or: code --install-extension ...
```

For development, you can instead link the folder into your extensions directory (`~/.cursor/extensions` or `~/.vscode/extensions`), so the editor runs the code in the repository after a window reload.

### 2. Install the hook

Copy the hook to a stable location:

```sh
mkdir -p ~/.claude-review/hook
cp hook/snapshot.py ~/.claude-review/hook/
```

Then add it to `~/.claude/settings.json`, next to any settings you already have:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|NotebookEdit",
        "hooks": [
          { "type": "command", "command": "python3 ~/.claude-review/hook/snapshot.py", "timeout": 10 }
        ]
      }
    ]
  }
}
```

Copy the hook instead of pointing the setting into a checkout. If Python cannot find the script, it exits with code 2, and Claude Code treats exit code 2 from a `PreToolUse` hook as "block this tool call": every edit would fail.

Claude Code picks up the new hook in running sessions too.

### 3. Recommended editor settings

```json
{
  "diffEditor.renderSideBySide": false,
  "diffEditor.codeLens": true,
  "comments.openView": "never"
}
```

- `diffEditor.renderSideBySide: false` shows the review diff inline instead of in two columns.
- `diffEditor.codeLens: true` shows the file actions inside the diff editor too.
- `comments.openView: "never"` stops the Comments panel from opening each time a change appears. The accept/reject widgets are comment threads.

## Usage

Ask Claude Code for changes as usual. Then review:

- **Sidebar:** the **Claude Review** view lists every changed file, with its added and removed line counts. It opens by itself when the first change appears, without taking focus.
  - Click a file to open its diff.
  - Expand a file to see each change.
  - Hover a file or a change to accept or reject it.
  - Use the buttons at the top of the view to accept or reject everything.
- **In the code:** each change has an **Accept or reject this change** widget with ✓ and ↺.
- **First line of a changed file:** `Accept file` · `Reject file` · `Next file`.
- **Status bar:** `Claude: N files to review`. Click it to open the list.
- **Keyboard,** with the cursor inside a change: `Ctrl+Alt+Y` accepts and `Ctrl+Alt+N` rejects.

Rejecting a file Claude created deletes it (to the trash, when the editor supports it).

### Commands

All commands are in the Command Palette under **Claude Review**.

| Command | What it does |
| --- | --- |
| Open Review | Opens the diff of the first file in the queue. |
| Next File / Previous File | Moves through the files in the queue. |
| Accept File / Reject File | Accepts or rejects every change in the current file. |
| Accept All / Reject All | Accepts or rejects every change in the queue. Reject All asks first. |
| Accept Change at Cursor / Reject Change at Cursor | Acts on the change under the cursor. |
| Refresh | Rereads the queue from disk. |

### Settings

| Setting | Default | Description |
| --- | --- | --- |
| `claudeReview.revealOnFirstChange` | `true` | Show the list when the first pending change appears, without moving focus. |

To keep the queue somewhere else, set `CLAUDE_REVIEW_STATE_DIR` to the same folder for both Claude Code and the editor.

## Limitations

- **Edits made outside `Edit`, `Write` and `NotebookEdit` are not tracked.** If Claude changes a file with a shell command (`sed`, a script, `git checkout`), the hook does not run and the change does not enter the queue.
- **Your own edits to a queued file show up as pending changes,** because the review compares the file with its base.
- **There is one queue for everything.** All Claude Code sessions and all projects share it.
- **Some files are never tracked:** anything under `~/.claude/`, `~/.claude-review/` and `/tmp/`, unless `CLAUDE_REVIEW_STATE_DIR` is set.
- **In Cursor, extension buttons do not show in the editor title bar.** File actions are on the first line of the file instead.

## Development

```sh
npm test            # diff engine and hook tests (Node.js and Python, no dependencies)
npm run test:e2e    # starts a separate, headless Cursor and drives the extension
npm run package     # builds dist/claude-review-<version>.vsix
```

The end-to-end test runs Cursor with its own profile and extensions folder and draws nothing on screen. Set `EDITOR_BIN` to run it with another editor binary. To get screenshots, run it with `SHOT_DISPLAY` set to a private X display (for example Xvfb on `:99`) and `XDOTOOL` set to an `xdotool` binary.

`npm run package` builds the package with `zip` alone. To publish to a marketplace, use `npx @vscode/vsce package` and `vsce publish` instead.

## Uninstall

1. Remove the `PreToolUse` entry from `~/.claude/settings.json`.
2. Uninstall the extension: `cursor --uninstall-extension local.claude-review` (or `code ...`).
3. Delete `~/.claude-review/`, which holds the hook and the queue.

## License

[MIT](LICENSE)
