#!/usr/bin/env python3
"""Claude Code PreToolUse hook for Edit, Write and NotebookEdit.

Before Claude changes a file for the first time, keep a copy of it as the
review base. The Claude Review extension (VS Code or Cursor) diffs the base
against the file and shows each change for accept or reject. Prints nothing
and always exits 0, so it never blocks an edit or asks for permission.

State: one <sha1(path)>.json and one <sha1(path)>.base per pending file, in
$CLAUDE_REVIEW_STATE_DIR or ~/.claude-review/pending.
"""
import hashlib
import json
import os
import shutil
import sys
import time

HOME = os.path.expanduser('~')
STATE = os.environ.get('CLAUDE_REVIEW_STATE_DIR') or os.path.join(HOME, '.claude-review', 'pending')
SKIP_PREFIXES = (
    os.path.join(HOME, '.claude') + os.sep,
    os.path.join(HOME, '.claude-review') + os.sep,
    '/tmp/',
)


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return
    tool_input = data.get('tool_input') or {}
    path = tool_input.get('file_path') or tool_input.get('notebook_path')
    if not path:
        return
    if not os.path.isabs(path):
        path = os.path.join(data.get('cwd') or os.getcwd(), path)
    path = os.path.normpath(path)
    if not os.environ.get('CLAUDE_REVIEW_STATE_DIR') and path.startswith(SKIP_PREFIXES):
        return
    if os.path.isdir(path):
        return

    os.makedirs(STATE, exist_ok=True)
    key = hashlib.sha1(path.encode('utf-8')).hexdigest()
    meta_file = os.path.join(STATE, key + '.json')
    base_file = os.path.join(STATE, key + '.base')
    if os.path.exists(meta_file):
        return  # already pending: keep the original base

    created = not os.path.exists(path)
    tmp = base_file + '.tmp'
    if created:
        open(tmp, 'wb').close()
    else:
        shutil.copyfile(path, tmp)
    os.replace(tmp, base_file)

    meta = {
        'path': path,
        'created': created,
        'since': int(time.time() * 1000),
        'tool': data.get('tool_name'),
        'session': data.get('session_id'),
    }
    tmp = meta_file + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(meta, f)
    os.replace(tmp, meta_file)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
