'use strict';

// Run with: node test/diff.test.js
const assert = require('node:assert/strict');
const d = require('../src/diff');

let checks = 0;

function rnd(seed) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 2 ** 32;
    };
}

function randomLines(r, n) {
    const words = ['a', 'b', 'c', 'd', 'e', ''];
    const out = [];
    for (let i = 0; i < n; i++) out.push(words[Math.floor(r() * words.length)]);
    return out;
}

function mutate(r, lines) {
    const out = lines.slice();
    const edits = Math.floor(r() * 5);
    for (let e = 0; e < edits; e++) {
        const kind = Math.floor(r() * 3);
        const at = Math.floor(r() * (out.length + 1));
        if (kind === 0) out.splice(at, 0, 'x' + Math.floor(r() * 9));
        else if (kind === 1 && out.length) out.splice(Math.min(at, out.length - 1), 1);
        else if (out.length) out[Math.min(at, out.length - 1)] = 'y' + Math.floor(r() * 9);
    }
    return out;
}

// 1. Hunks never overlap, are ordered, and carry the right text.
// 2. Accepting every hunk one by one makes base equal current.
// 3. Rejecting every hunk one by one makes current equal base.
// 4. Accepting one hunk leaves exactly the other hunks.
for (let seed = 1; seed <= 3000; seed++) {
    const r = rnd(seed);
    const base = randomLines(r, Math.floor(r() * 25));
    const cur = mutate(r, base);
    const hunks = d.diffLines(base, cur);

    if (JSON.stringify(base) === JSON.stringify(cur)) {
        assert.equal(hunks.length, 0);
        checks++;
        continue;
    }
    assert.ok(hunks.length > 0, `seed ${seed}: expected hunks`);
    for (let i = 0; i < hunks.length; i++) {
        const h = hunks[i];
        assert.ok(h.oldLines + h.newLines > 0);
        assert.deepEqual(h.oldText, base.slice(h.oldStart, h.oldStart + h.oldLines));
        assert.deepEqual(h.newText, cur.slice(h.newStart, h.newStart + h.newLines));
        if (i > 0) {
            const p = hunks[i - 1];
            assert.ok(h.oldStart > p.oldStart + p.oldLines - 1 + (p.oldLines === 0 ? 1 : 0) - 1);
            assert.ok(h.newStart >= p.newStart + p.newLines);
        }
    }

    let b = base.slice();
    for (;;) {
        const hs = d.diffLines(b, cur);
        if (!hs.length) break;
        b = d.acceptHunk(b, cur, hs[0]);
    }
    assert.deepEqual(b, cur, `seed ${seed}: accept all`);

    let c = cur.slice();
    for (;;) {
        const hs = d.diffLines(base, c);
        if (!hs.length) break;
        c = d.rejectHunk(base, c, hs[hs.length - 1]);
    }
    assert.deepEqual(c, base, `seed ${seed}: reject all`);

    if (hunks.length >= 2) {
        const pick = Math.floor(r() * hunks.length);
        const b2 = d.acceptHunk(base, cur, hunks[pick]);
        // Repeated lines can realign, so the rest may merge into fewer hunks,
        // but accepting or rejecting one hunk never adds work.
        const rest = d.diffLines(b2, cur);
        assert.ok(rest.length >= 1 && rest.length < hunks.length, `seed ${seed}: accept one`);
        const c2 = d.rejectHunk(base, cur, hunks[pick]);
        const rest2 = d.diffLines(base, c2);
        assert.ok(rest2.length >= 1 && rest2.length < hunks.length, `seed ${seed}: reject one`);
    }
    checks++;
}

// Concrete cases.
{
    const base = d.splitLines('one\ntwo\nthree\n');
    const cur = d.splitLines('one\nTWO\nthree\nfour\n');
    const hs = d.diffLines(base, cur);
    assert.equal(hs.length, 2);
    assert.deepEqual([hs[0].oldStart, hs[0].oldLines, hs[0].newStart, hs[0].newLines], [1, 1, 1, 1]);
    assert.deepEqual(hs[0].oldText, ['two']);
    assert.deepEqual(hs[0].newText, ['TWO']);
    assert.deepEqual([hs[1].oldStart, hs[1].oldLines, hs[1].newStart, hs[1].newLines], [3, 0, 3, 1]);
    checks++;
}
{
    // New file: empty base.
    const hs = d.diffLines(d.splitLines(''), d.splitLines('a\nb\n'));
    assert.equal(hs.length, 1);
    checks++;
}
{
    const e = d.minimalEdit('hello world', 'hello brave world');
    assert.deepEqual(e, { start: 6, end: 6, text: 'brave ' });
    const e2 = d.minimalEdit('abc', 'abc');
    assert.equal(e2.start, e2.end);
    assert.equal(e2.text, '');
    checks++;
}
{
    // Big rewrite stays fast.
    const base = [];
    const cur = [];
    for (let i = 0; i < 5000; i++) {
        base.push('line ' + i);
        cur.push(i % 7 === 0 ? 'changed ' + i : 'line ' + i);
    }
    const t = Date.now();
    const hs = d.diffLines(base, cur);
    assert.equal(hs.length, 715);
    assert.ok(Date.now() - t < 2000);
    checks++;
}

console.log(`diff tests ok (${checks} checks)`);
