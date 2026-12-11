'use strict';

// Line diff (Myers) and the hunk operations behind "accept" and "reject".
// A hunk replaces base lines [oldStart, oldStart + oldLines) with current
// lines [newStart, newStart + newLines). Starts are 0-based line indexes.

function splitLines(text) {
    return text.split('\n');
}

function joinLines(lines) {
    return lines.join('\n');
}

// Above this many line pairs the middle part is reported as one hunk,
// so a huge rewrite cannot exhaust memory.
const MAX_CELLS = 40_000_000;

function myers(a, b) {
    const n = a.length;
    const m = b.length;
    if (n === 0) return b.map(() => 'i');
    if (m === 0) return a.map(() => 'd');
    const max = n + m;
    const offset = max + 1;
    const v = new Int32Array(2 * max + 3);
    const trace = [];
    for (let d = 0; d <= max; d++) {
        trace.push(v.slice());
        for (let k = -d; k <= d; k += 2) {
            let x;
            if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
                x = v[k + 1 + offset];
            } else {
                x = v[k - 1 + offset] + 1;
            }
            let y = x - k;
            while (x < n && y < m && a[x] === b[y]) {
                x++;
                y++;
            }
            v[k + offset] = x;
            if (x >= n && y >= m) {
                return backtrack(trace, n, m, offset);
            }
        }
    }
    throw new Error('myers: no path found');
}

function backtrack(trace, n, m, offset) {
    const ops = [];
    let x = n;
    let y = m;
    for (let d = trace.length - 1; d >= 0; d--) {
        const v = trace[d];
        const k = x - y;
        let prevK;
        if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
            prevK = k + 1;
        } else {
            prevK = k - 1;
        }
        const prevX = v[prevK + offset];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
            ops.push('e');
            x--;
            y--;
        }
        if (d > 0) {
            if (x === prevX) {
                ops.push('i');
                y--;
            } else {
                ops.push('d');
                x--;
            }
        }
    }
    return ops.reverse();
}

// Returns the hunks that turn baseLines into curLines, each with its text.
function diffLines(baseLines, curLines) {
    let start = 0;
    while (start < baseLines.length && start < curLines.length && baseLines[start] === curLines[start]) {
        start++;
    }
    let endA = baseLines.length;
    let endB = curLines.length;
    while (endA > start && endB > start && baseLines[endA - 1] === curLines[endB - 1]) {
        endA--;
        endB--;
    }
    const a = baseLines.slice(start, endA);
    const b = curLines.slice(start, endB);
    if (a.length === 0 && b.length === 0) return [];

    let ops;
    if (a.length * b.length > MAX_CELLS) {
        ops = a.map(() => 'd').concat(b.map(() => 'i'));
    } else {
        ops = myers(a, b);
    }

    const hunks = [];
    let i = 0;
    let j = 0;
    let cur = null;
    for (const op of ops) {
        if (op === 'e') {
            if (cur) {
                hunks.push(cur);
                cur = null;
            }
            i++;
            j++;
            continue;
        }
        if (!cur) {
            cur = { oldStart: start + i, oldLines: 0, newStart: start + j, newLines: 0 };
        }
        if (op === 'd') {
            cur.oldLines++;
            i++;
        } else {
            cur.newLines++;
            j++;
        }
    }
    if (cur) hunks.push(cur);

    for (const h of hunks) {
        h.oldText = baseLines.slice(h.oldStart, h.oldStart + h.oldLines);
        h.newText = curLines.slice(h.newStart, h.newStart + h.newLines);
        h.key = hunkKey(h);
    }
    return hunks;
}

function hunkKey(h) {
    return `${h.oldStart}:${h.oldLines}:${h.newStart}:${h.newLines}:` +
        `${h.oldText.join('\n').length}:${h.newText.join('\n').length}:` +
        `${simpleHash(h.oldText.join('\n') + '\u0000' + h.newText.join('\n'))}`;
}

function simpleHash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

// Accepting a hunk copies the current text of that hunk into the base.
function acceptHunk(baseLines, curLines, h) {
    return baseLines.slice(0, h.oldStart)
        .concat(curLines.slice(h.newStart, h.newStart + h.newLines))
        .concat(baseLines.slice(h.oldStart + h.oldLines));
}

// Rejecting a hunk puts the base text of that hunk back into the file.
function rejectHunk(baseLines, curLines, h) {
    return curLines.slice(0, h.newStart)
        .concat(baseLines.slice(h.oldStart, h.oldStart + h.oldLines))
        .concat(curLines.slice(h.newStart + h.newLines));
}

// Whether two hunks of diffs from the same ancestor touch the same lines.
// Two insertions at the same point overlap. An insertion at the edge of a
// replaced block does not: it goes before or after the block.
function overlaps(s1, e1, s2, e2) {
    if (s1 === e1 && s2 === e2) return s1 === s2;
    if (s1 === e1) return s2 < s1 && s1 < e2;
    if (s2 === e2) return s1 < s2 && s2 < e1;
    return s1 < e2 && s2 < e1;
}

// Three-way merge of line arrays: applies the changes ancestor -> ours and
// ancestor -> theirs to the ancestor. Where both sides change the same lines,
// theirs wins. Used to move a review base along with edits made by others:
// ours is the base, theirs is the file after someone else changed it.
function merge3(ancestor, ours, theirs) {
    const hunks = diffLines(ancestor, ours).map((h) => ({ ...h, side: 'ours' }))
        .concat(diffLines(ancestor, theirs).map((h) => ({ ...h, side: 'theirs' })))
        .sort((x, y) => x.oldStart - y.oldStart || x.oldLines - y.oldLines);

    const out = [];
    let at = 0; // next ancestor line to copy
    let group = [];
    let gs = 0;
    let ge = 0;
    const flush = () => {
        if (!group.length) return;
        out.push(...ancestor.slice(at, gs));
        // A group with changes from both sides is a conflict: theirs wins.
        const side = group.some((h) => h.side === 'theirs') ? 'theirs' : 'ours';
        let pos = gs;
        for (const h of group) {
            if (h.side !== side) continue;
            out.push(...ancestor.slice(pos, h.oldStart), ...h.newText);
            pos = h.oldStart + h.oldLines;
        }
        out.push(...ancestor.slice(pos, ge));
        at = ge;
        group = [];
    };
    for (const h of hunks) {
        const s = h.oldStart;
        const e = h.oldStart + h.oldLines;
        if (group.length && overlaps(gs, ge, s, e)) {
            group.push(h);
            ge = Math.max(ge, e);
            continue;
        }
        flush();
        group = [h];
        gs = s;
        ge = e;
    }
    flush();
    out.push(...ancestor.slice(at));
    return out;
}

// Text version of merge3.
function merge3Text(ancestor, ours, theirs) {
    if (ours === ancestor) return theirs;
    if (theirs === ancestor || theirs === ours) return ours;
    return joinLines(merge3(splitLines(ancestor), splitLines(ours), splitLines(theirs)));
}

// The smallest single replacement that turns oldText into newText.
function minimalEdit(oldText, newText) {
    let p = 0;
    while (p < oldText.length && p < newText.length && oldText[p] === newText[p]) p++;
    let s = 0;
    while (
        s < oldText.length - p &&
        s < newText.length - p &&
        oldText[oldText.length - 1 - s] === newText[newText.length - 1 - s]
    ) {
        s++;
    }
    return { start: p, end: oldText.length - s, text: newText.slice(p, newText.length - s) };
}

module.exports = {
    splitLines,
    joinLines,
    diffLines,
    acceptHunk,
    rejectHunk,
    merge3,
    merge3Text,
    minimalEdit,
};
