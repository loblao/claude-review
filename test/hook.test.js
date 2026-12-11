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
    const r = spawnSync('python3', [HOOK], { input, env, encoding: 'utf8' });
    assert.equal(r.status, 0, 'the hook must always exit 0: ' + r.stderr);
    assert.equal(r.stdout, '', 'the hook must print nothing');
    checks++;
}

function edit(tool, file) {
    hook(JSON.stringify({ tool_name: tool, tool_input: { file_path: file }, session_id: 's1' }));
}

function stateOf(file) {
    const key = crypto.createHash('sha1').update(file, 'utf8').digest('hex');
    const metaFile = path.join(state, key + '.json');
    if (!fs.existsSync(metaFile)) return null;
    return {
        meta: JSON.parse(fs.readFileSync(metaFile, 'utf8')),
        base: fs.readFileSync(path.join(state, key + '.base'), 'utf8'),
    };
}

try {
    // First edit of an existing file: the base is a copy of it.
    const existing = path.join(tmp, 'a.txt');
    fs.writeFileSync(existing, 'one\ntwo\n');
    edit('Edit', existing);
    let s = stateOf(existing);
    assert.ok(s, 'an entry is created');
    assert.equal(s.base, 'one\ntwo\n');
    assert.equal(s.meta.path, existing);
    assert.equal(s.meta.created, false);
    assert.equal(s.meta.tool, 'Edit');
    assert.equal(s.meta.session, 's1');

    // Later edits keep the original base.
    fs.writeFileSync(existing, 'one\nTWO\n');
    edit('Edit', existing);
    s = stateOf(existing);
    assert.equal(s.base, 'one\ntwo\n');

    // A file Claude creates gets an empty base.
    const created = path.join(tmp, 'new', 'b.txt');
    edit('Write', created);
    s = stateOf(created);
    assert.equal(s.base, '');
    assert.equal(s.meta.created, true);

    // Notebooks pass notebook_path instead of file_path.
    const notebook = path.join(tmp, 'c.ipynb');
    fs.writeFileSync(notebook, '{}');
    hook(JSON.stringify({ tool_name: 'NotebookEdit', tool_input: { notebook_path: notebook } }));
    assert.equal(stateOf(notebook).base, '{}');

    // Relative paths resolve against the cwd Claude Code sends.
    fs.writeFileSync(path.join(tmp, 'd.txt'), 'd');
    hook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'd.txt' }, cwd: tmp }));
    assert.equal(stateOf(path.join(tmp, 'd.txt')).base, 'd');

    // Bad input never fails the edit.
    hook('not json');
    hook(JSON.stringify({ tool_name: 'Edit', tool_input: {} }));
    hook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: tmp } })); // a directory
    assert.equal(fs.readdirSync(state).filter((f) => f.endsWith('.json')).length, 4);

    console.log(`hook tests ok (${checks} runs)`);
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
