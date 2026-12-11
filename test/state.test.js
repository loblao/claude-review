'use strict';

// Run with: node test/state.test.js
// Drives the real hook and src/state.js the way an editor would: Claude edits
// go through the hook, everyone else's edits go straight to disk.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const D = require('../src/diff');
const { StateDir, PRE_EXPIRY_MS } = require('../src/state');

const HOOK = path.join(__dirname, '..', 'hook', 'snapshot.py');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-state-'));
const env = { ...process.env, CLAUDE_REVIEW_STATE_DIR: path.join(tmp, 'state') };
const st = new StateDir(env.CLAUDE_REVIEW_STATE_DIR);
let checks = 0;
let toolUse = 0;

function hook(event, session, file, extra = {}) {
    const r = spawnSync('python3', [HOOK], {
        input: JSON.stringify({
            hook_event_name: event, tool_name: 'Edit', tool_input: { file_path: file },
            session_id: session, tool_use_id: extra.toolUseId || `tu${toolUse}`, cwd: tmp, ...extra,
        }),
        env, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
}

// A Claude edit: pre snapshot, the change, post snapshot.
function claude(session, file, text, extra) {
    toolUse++;
    hook('PreToolUse', session, file, extra);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    hook('PostToolUse', session, file, extra);
}

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

// What the review shows for a file: agent -> hunks (after replaying events).
function review(file) {
    const key = st.keyOf(file);
    assert.ok(st.process(key));
    const cur = read(file);
    const v = st.view(key, cur);
    const out = {};
    for (const a of v.agents) {
        const hunks = D.diffLines(D.splitLines(a.base), D.splitLines(cur));
        if (hunks.length) out[a.id] = hunks;
    }
    return out;
}

const texts = (hunks) => hunks.map((h) => [h.oldText.join('\n'), h.newText.join('\n')]);

async function main() {
    const lines = (n, f = (i) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i)).join('\n') + '\n';

    // 1. A Claude edit shows up under its session.
    const a = path.join(tmp, 'a.txt');
    fs.writeFileSync(a, lines(20));
    claude('s1', a, read(a).replace('line 3\n', 'LINE 3\n'));
    let r = review(a);
    assert.deepEqual(Object.keys(r), ['s1']);
    assert.deepEqual(texts(r.s1), [['line 3', 'LINE 3']]);
    checks++;

    // 2. Your edit elsewhere in the file is not Claude's: it never shows,
    //    before or after the next Claude edit.
    fs.writeFileSync(a, read(a).replace('line 15\n', 'mine 15\n'));
    r = review(a);
    assert.deepEqual(texts(r.s1), [['line 3', 'LINE 3']], 'your edit is not shown');
    claude('s1', a, read(a).replace('line 8\n', 'LINE 8\n'));
    r = review(a);
    assert.deepEqual(texts(r.s1), [['line 3', 'LINE 3'], ['line 8', 'LINE 8']], 'still only Claude');
    checks++;

    // 3. A second session on the same file: each change under its own session.
    claude('s2', a, read(a).replace('line 12\n', 'TWO 12\n'));
    r = review(a);
    assert.deepEqual(Object.keys(r).sort(), ['s1', 's2']);
    assert.deepEqual(texts(r.s1), [['line 3', 'LINE 3'], ['line 8', 'LINE 8']]);
    assert.deepEqual(texts(r.s2), [['line 12', 'TWO 12']]);
    checks++;

    // 4. When s2 rewrites a line s1 changed, the line is s2's now.
    claude('s2', a, read(a).replace('LINE 8\n', 'TWO 8\n'));
    r = review(a);
    assert.deepEqual(texts(r.s1), [['line 3', 'LINE 3']]);
    assert.deepEqual(texts(r.s2), [['LINE 8', 'TWO 8'], ['line 12', 'TWO 12']]);
    checks++;

    // 5. Accepting a change of s1 leaves s2 alone.
    const key = st.keyOf(a);
    assert.equal(await st.accept(key, 's1', r.s1[0].key, read(a)), true);
    r = review(a);
    assert.equal(r.s1, undefined, 's1 has nothing left');
    assert.deepEqual(texts(r.s2), [['LINE 8', 'TWO 8'], ['line 12', 'TWO 12']]);
    checks++;

    // 6. Rejecting a change of s2 undoes only that change.
    const plan = await st.planReject(key, 's2', r.s2[1].key, read(a));
    assert.ok(plan && !plan.deleteFile);
    fs.writeFileSync(a, plan.text);
    await st.rejected(key, 's2', plan.text);
    assert.ok(read(a).includes('line 12\n') && read(a).includes('TWO 8\n') && read(a).includes('mine 15\n'));
    r = review(a);
    assert.deepEqual(texts(r.s2), [['LINE 8', 'TWO 8']]);
    checks++;

    // 7. Rejecting every change of an agent restores exactly what it changed.
    const b = path.join(tmp, 'b.txt');
    fs.writeFileSync(b, lines(10));
    claude('s1', b, read(b).replace('line 1\n', 'ONE\n'));
    claude('s2', b, read(b).replace('line 6\n', 'SIX\n'));
    fs.writeFileSync(b, read(b).replace('line 9\n', 'mine 9\n'));
    const kb = st.keyOf(b);
    review(b);
    const all = await st.planReject(kb, 's1', null, read(b));
    fs.writeFileSync(b, all.text);
    await st.rejected(kb, 's1', all.text);
    assert.equal(read(b), lines(10).replace('line 6\n', 'SIX\n').replace('line 9\n', 'mine 9\n'));
    r = review(b);
    assert.deepEqual(Object.keys(r), ['s2']);
    checks++;

    // 8. A file Claude created: rejecting it all asks for the file to go.
    const c = path.join(tmp, 'new', 'c.txt');
    claude('s1', c, 'hello\n', { tool_name: 'Write' });
    r = review(c);
    assert.deepEqual(texts(r.s1), [['', 'hello']]);
    const kc = st.keyOf(c);
    const cplan = await st.planReject(kc, 's1', null, read(c));
    assert.deepEqual(cplan, { text: '', deleteFile: true });
    checks++;

    // 9. A denied or failed edit (pre without post) creates nothing, and its
    //    pending pre expires.
    const d = path.join(tmp, 'd.txt');
    fs.writeFileSync(d, 'keep\n');
    toolUse++;
    hook('PreToolUse', 's3', d);
    r = review(d);
    assert.deepEqual(r, {});
    const kd = st.keyOf(d);
    assert.equal(st.view(kd, read(d)).idle, false, 'a pending pre is not idle');
    await st.cleanup(kd, read(d), Date.now() + PRE_EXPIRY_MS + 1000);
    assert.equal(fs.existsSync(st.folder(kd)), false, 'nothing left for the file');
    checks++;

    // 10. You undoing Claude's change by hand empties the review; cleanup
    //     then removes the file's state.
    const e = path.join(tmp, 'e.txt');
    fs.writeFileSync(e, 'x\ny\n');
    claude('s1', e, 'x\nY\n');
    assert.deepEqual(Object.keys(review(e)), ['s1']);
    fs.writeFileSync(e, 'x\ny\n');
    assert.deepEqual(review(e), {});
    await st.cleanup(st.keyOf(e), read(e));
    assert.equal(fs.existsSync(st.folder(st.keyOf(e))), false);
    // An action that races with the cleanup finds nothing to do.
    await st.rejected(st.keyOf(e), 's1', read(e));
    assert.equal(await st.accept(st.keyOf(e), 's1', null, read(e)), false);
    assert.equal(fs.existsSync(st.folder(st.keyOf(e))), false, 'not recreated');
    checks++;

    // 11. Subagents are agents of their own.
    const f = path.join(tmp, 'f.txt');
    fs.writeFileSync(f, lines(10));
    claude('s1', f, read(f).replace('line 2\n', 'MAIN\n'));
    claude('s1', f, read(f).replace('line 7\n', 'SUB\n'), { agent_id: 'x9', agent_type: 'Explore' });
    r = review(f);
    assert.deepEqual(Object.keys(r).sort(), ['s1', 's1:x9']);
    assert.deepEqual(texts(r['s1:x9']), [['line 7', 'SUB']]);
    checks++;

    // 12. Replaying is safe to repeat and to interleave with views.
    const before = JSON.stringify(review(f));
    assert.ok(st.process(st.keyOf(f)));
    assert.equal(JSON.stringify(review(f)), before);
    checks++;

    console.log(`state tests ok (${checks} scenarios)`);
}

main()
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
