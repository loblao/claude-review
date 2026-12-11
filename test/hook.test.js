'use strict';

// Run with: node test/hook.test.js
// Calls hook/snapshot.py the way Claude Code does, with a throwaway state dir.
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'hook', 'snapshot.py');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-hook-'));
const state = path.join(tmp, 'state');
const env = { ...process.env, CLAUDE_REVIEW_STATE_DIR: state };
let checks = 0;

function hook(input) {
    const r = spawnSync('python3', [HOOK], {
        input: typeof input === 'string' ? input : JSON.stringify(input), env, encoding: 'utf8',
    });
    assert.equal(r.status, 0, 'the hook must always exit 0: ' + r.stderr);
    assert.equal(r.stdout, '', 'the hook must print nothing');
    checks++;
}

function claude(event, tool, file, extra = {}) {
    hook({
        hook_event_name: event, tool_name: tool, tool_input: { file_path: file },
        session_id: 's1', tool_use_id: 'tu1', transcript_path: '/x/s1.jsonl', cwd: tmp, ...extra,
    });
}

function folderOf(file) {
    return path.join(state, 'files', crypto.createHash('sha1').update(file, 'utf8').digest('hex'));
}

function events(file) {
    const dir = path.join(folderOf(file), 'events');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().map((n) => ({
        meta: JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')),
        snap: fs.readFileSync(path.join(dir, n.replace(/\.json$/, '.snap')), 'utf8'),
    }));
}

try {
    // Before and after an edit: one snapshot each, in order.
    const file = path.join(tmp, 'a.txt');
    fs.writeFileSync(file, 'one\ntwo\n');
    claude('PreToolUse', 'Edit', file);
    fs.writeFileSync(file, 'one\nTWO\n');
    claude('PostToolUse', 'Edit', file);
    const ev = events(file);
    assert.equal(ev.length, 2);
    assert.equal(ev[0].meta.kind, 'pre');
    assert.equal(ev[0].snap, 'one\ntwo\n');
    assert.equal(ev[1].meta.kind, 'post');
    assert.equal(ev[1].snap, 'one\nTWO\n');
    assert.equal(ev[0].meta.session, 's1');
    assert.equal(ev[0].meta.toolUseId, 'tu1');
    assert.equal(ev[0].meta.transcript, '/x/s1.jsonl');
    assert.equal(ev[0].meta.missing, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folderOf(file), 'file.json'), 'utf8')), { path: file });

    // A file Claude creates: the pre snapshot is empty and marked missing.
    const created = path.join(tmp, 'new', 'b.txt');
    claude('PreToolUse', 'Write', created);
    assert.equal(events(created)[0].snap, '');
    assert.equal(events(created)[0].meta.missing, true);

    // Subagents are told apart by agent_id.
    const sub = path.join(tmp, 'sub.txt');
    fs.writeFileSync(sub, 'x');
    claude('PreToolUse', 'Edit', sub, { agent_id: 'ag1', agent_type: 'Explore' });
    assert.equal(events(sub)[0].meta.agentId, 'ag1');
    assert.equal(events(sub)[0].meta.agentType, 'Explore');

    // Notebooks pass notebook_path instead of file_path.
    const notebook = path.join(tmp, 'c.ipynb');
    fs.writeFileSync(notebook, '{}');
    hook({ hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', tool_input: { notebook_path: notebook } });
    assert.equal(events(notebook)[0].snap, '{}');

    // Relative paths resolve against the cwd Claude Code sends.
    fs.writeFileSync(path.join(tmp, 'd.txt'), 'd');
    hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'd.txt' }, cwd: tmp });
    assert.equal(events(path.join(tmp, 'd.txt'))[0].snap, 'd');

    // Cursor's agent runs Claude Code hooks too: ignored.
    const cursorFile = path.join(tmp, 'cursor.txt');
    fs.writeFileSync(cursorFile, 'c');
    hook({
        hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { file_path: cursorFile },
        session_id: 'c1', conversation_id: 'c1', cursor_version: '3.32.25',
    });
    hook({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: cursorFile }, cursor_version: '3' });
    hook({ hook_event_name: 'postToolUse', tool_name: 'Write', tool_input: { file_path: cursorFile } });
    assert.equal(fs.existsSync(folderOf(cursorFile)), false, 'nothing recorded for Cursor');

    // Other events and bad input never fail the edit and record nothing.
    hook({ hook_event_name: 'UserPromptSubmit', tool_input: { file_path: file } });
    hook('not json');
    hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {} });
    hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: tmp } }); // a directory
    assert.equal(events(file).length, 2);
    assert.equal(fs.readdirSync(path.join(state, 'files')).length, 5);

    console.log(`hook tests ok (${checks} runs)`);
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
