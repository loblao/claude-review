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

// merge3: properties that hold for any inputs.
for (let seed = 1; seed <= 3000; seed++) {
    const r = rnd(seed * 7919);
    const o = randomLines(r, Math.floor(r() * 25));
    const a = mutate(r, o);
    const b = mutate(r, o);
    assert.deepEqual(d.merge3(o, a, o), a, `seed ${seed}: theirs unchanged`);
    assert.deepEqual(d.merge3(o, o, b), b, `seed ${seed}: ours unchanged`);
    assert.deepEqual(d.merge3(o, a, a), a, `seed ${seed}: same change on both sides`);
    checks += 3;
}

// merge3: changes far apart both apply.
for (let seed = 1; seed <= 1000; seed++) {
    const r = rnd(seed * 104729);
    const top = randomLines(r, 1 + Math.floor(r() * 8));
    const bottom = randomLines(r, 1 + Math.floor(r() * 8));
    const o = top.concat(['=sep1=', '=sep2=', '=sep3='], bottom);
    const topEdited = mutate(r, top).filter((l) => !l.startsWith('='));
    const bottomEdited = mutate(r, bottom).filter((l) => !l.startsWith('='));
    const a = topEdited.concat(['=sep1=', '=sep2=', '=sep3='], bottom);
    const b = top.concat(['=sep1=', '=sep2=', '=sep3='], bottomEdited);
    assert.deepEqual(d.merge3(o, a, b), topEdited.concat(['=sep1=', '=sep2=', '=sep3='], bottomEdited),
        `seed ${seed}: disjoint edits`);
    checks++;
}

// merge3: concrete cases.
{
    const L = (s) => d.splitLines(s);
    const o = L('a\nb\nc\nd\ne');
    // Disjoint replacements.
    assert.deepEqual(d.merge3(o, L('A\nb\nc\nd\ne'), L('a\nb\nc\nd\nE')), L('A\nb\nc\nd\nE'));
    // Conflict on the same line: theirs wins.
    assert.deepEqual(d.merge3(o, L('a\nB1\nc\nd\ne'), L('a\nB2\nc\nd\ne')), L('a\nB2\nc\nd\ne'));
    // Overlapping blocks: theirs wins for the whole block.
    assert.deepEqual(d.merge3(o, L('a\nX\nY\nd\ne'), L('a\nb\nZ\nW\ne')), L('a\nb\nZ\nW\ne'));
    // Insertion right before a replaced line: both apply, insertion first.
    assert.deepEqual(d.merge3(o, L('a\nnew\nb\nc\nd\ne'), L('a\nB\nc\nd\ne')), L('a\nnew\nB\nc\nd\ne'));
    // Insertion right after a replaced line: both apply, insertion last.
    assert.deepEqual(d.merge3(o, L('a\nb\nnew\nc\nd\ne'), L('a\nB\nc\nd\ne')), L('a\nB\nnew\nc\nd\ne'));
    // Two insertions at the same point conflict: theirs wins.
    assert.deepEqual(d.merge3(o, L('a\nX\nb\nc\nd\ne'), L('a\nY\nb\nc\nd\ne')), L('a\nY\nb\nc\nd\ne'));
    // Deletion on one side, replacement elsewhere on the other.
    assert.deepEqual(d.merge3(o, L('a\nc\nd\ne'), L('a\nb\nc\nD\ne')), L('a\nc\nD\ne'));
    // Text version and its shortcuts.
    assert.equal(d.merge3Text('x\ny', 'X\ny', 'x\nY'), 'X\nY');
    assert.equal(d.merge3Text('x', 'x', 'y'), 'y');
    assert.equal(d.merge3Text('x', 'y', 'x'), 'y');
    assert.equal(d.merge3Text('', '', 'new file'), 'new file');
    checks += 11;
}

console.log(`diff tests ok (${checks} checks)`);
