#!/usr/bin/env python3
"""Claude Code PreToolUse and PostToolUse hook for Edit, Write and NotebookEdit.

Records a snapshot of the file right before and right after each edit Claude
makes. The Claude Review extension (VS Code or Cursor) replays the snapshots
to tell each Claude session's changes apart from everyone else's: changes
made between two Claude edits, by you or by another tool, are not Claude's.

Other tools that read Claude Code's hook settings also run this hook (Cursor's
own agent does). Their calls are ignored.

Prints nothing and always exits 0, so it never blocks an edit or asks for
permission.

State: $CLAUDE_REVIEW_STATE_DIR or ~/.claude-review/state, with one folder per
file: files/<sha1(path)>/file.json names the file and files/<sha1(path)>/events/
holds one <id>.snap (the file's bytes) and one <id>.json (who and when) per
snapshot.
"""
import hashlib
import json
import os
import shutil
import sys
import time

HOME = os.path.expanduser('~')
STATE = os.environ.get('CLAUDE_REVIEW_STATE_DIR') or os.path.join(HOME, '.claude-review', 'state')
SKIP_PREFIXES = (
    os.path.join(HOME, '.claude') + os.sep,
    os.path.join(HOME, '.claude-review') + os.sep,
    '/tmp/',
)
KINDS = {'PreToolUse': 'pre', 'PostToolUse': 'post'}


def is_claude_code(data):
    # Cursor's agent sends cursor_version and lower-case event names.
    return 'cursor_version' not in data and data.get('hook_event_name') in KINDS


def write_atomic(path, payload):
    tmp = '%s.%d.tmp' % (path, os.getpid())
    with open(tmp, 'wb') as f:
        f.write(payload)
    os.replace(tmp, path)


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return
    if not isinstance(data, dict) or not is_claude_code(data):
        return
    kind = KINDS[data['hook_event_name']]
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

    folder = os.path.join(STATE, 'files', hashlib.sha1(path.encode('utf-8')).hexdigest())
    events = os.path.join(folder, 'events')
    os.makedirs(events, exist_ok=True)
    info = os.path.join(folder, 'file.json')
    if not os.path.exists(info):
        write_atomic(info, json.dumps({'path': path}).encode('utf-8'))

    # Sorts by time; the pid keeps two hooks in the same nanosecond apart.
    name = '%020d-%d-%s' % (time.time_ns(), os.getpid(), kind)
    snap = os.path.join(events, name + '.snap')
    missing = not os.path.exists(path)
    if missing:
        write_atomic(snap, b'')
    else:
        tmp = '%s.%d.tmp' % (snap, os.getpid())
        shutil.copyfile(path, tmp)
        os.replace(tmp, snap)

    meta = {
        'kind': kind,
        'path': path,
        'missing': missing,
        'ts': int(time.time() * 1000),
        'tool': data.get('tool_name'),
        'toolUseId': data.get('tool_use_id'),
        'session': data.get('session_id'),
        'agentId': data.get('agent_id'),
        'agentType': data.get('agent_type'),
        'transcript': data.get('transcript_path'),
        'cwd': data.get('cwd'),
    }
    # Written last: an event counts once its .json exists.
    write_atomic(os.path.join(events, name + '.json'), json.dumps(meta).encode('utf-8'))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
