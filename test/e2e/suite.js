'use strict';

// Runs inside a headless editor extension host (see run.js).
// Simulates Claude's edits through the real hook, checks the review queue,
// asks the driver for screenshots, and exercises accept and reject.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PKG = require(path.join(ROOT, 'package.json'));
const E2E = process.env.CLAUDE_REVIEW_E2E_DIR;
const WS = process.env.CLAUDE_REVIEW_E2E_WS;
const HOOK = path.join(ROOT, 'hook', 'snapshot.py');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function check(name, ok, detail) {
    results.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
}

async function waitFor(fn, ms = 8000) {
    const t = Date.now();
    while (Date.now() - t < ms) {
        try {
            if (await fn()) return true;
        } catch {
            // retry
        }
        await sleep(100);
    }
    return false;
}

async function shot(name) {
    await sleep(1200);
    fs.writeFileSync(path.join(E2E, `shot-${name}.req`), '');
    await waitFor(() => fs.existsSync(path.join(E2E, `shot-${name}.done`)), 20000);
}

// What Claude does: the hook runs first, then the file changes on disk.
function claudeEdit(file, from, to) {
    execFileSync('python3', [HOOK], {
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } }),
        env: process.env,
    });
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(from)) throw new Error('text not found in ' + file + ': ' + from);
    fs.writeFileSync(file, text.replace(from, to));
}

function claudeWrite(file, content) {
    execFileSync('python3', [HOOK], {
        input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file } }),
        env: process.env,
    });
    fs.writeFileSync(file, content);
}

// 0-based line of the first line that contains `text`.
function lineOf(file, text) {
    return fs.readFileSync(file, 'utf8').split('\n').findIndex((l) => l.includes(text));
}

async function run() {
    try {
        await main();
    } catch (err) {
        check('no exception', false, err && err.stack);
    }
    fs.writeFileSync(path.join(E2E, 'results.json'), JSON.stringify(results, null, 2));
}

async function main() {
    const ext = vscode.extensions.getExtension(`${PKG.publisher}.${PKG.name}`);
    check('extension found', !!ext);
    const api = await ext.activate();
    check('state dir isolated', api.stateDir === process.env.CLAUDE_REVIEW_STATE_DIR, api.stateDir);

    const inv = path.join(WS, 'src', 'inventory.js');
    const pri = path.join(WS, 'src', 'pricing.js');
    const invOrig = fs.readFileSync(inv, 'utf8');
    const priOrig = fs.readFileSync(pri, 'utf8');

    // The list grows while Claude works.
    claudeEdit(inv, '// stock per sku', '// Units in stock, keyed by SKU.');
    check('list shows 1 file after the first edit',
        await waitFor(() => api.store.entries.size === 1), api.store.entries.size);

    claudeEdit(inv, '// sorted so callers get a stable order', '// Sorted, so callers always get the same order.');
    claudeEdit(pri, '// sum of price times quantity', '// Adds price × quantity over every item.');

    check('list shows 2 files and 3 changes',
        await waitFor(() => api.store.entries.size === 2 &&
            api.store.entries.get(inv)?.hunks.length === 2 &&
            api.store.entries.get(pri)?.hunks.length === 1),
        JSON.stringify([...api.store.entries.values()].map((e) => [path.basename(e.path), e.hunks.length])));
    check('3 accept/reject widgets in the code', await waitFor(() => api.threadCount() === 3), api.threadCount());
    await vscode.workspace.openTextDocument(vscode.Uri.file(inv)); // code lenses need a loaded document
    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', vscode.Uri.file(inv));
    const titles = (lenses || []).map((l) => l.command && l.command.title).filter(Boolean);
    check('file actions on the first line',
        titles.some((t) => t.includes('Accept file')) && titles.some((t) => t.includes('Reject file')),
        JSON.stringify(titles));
    const invBase = fs.readFileSync(api.store.entries.get(inv).baseFile, 'utf8');
    check('base keeps the original file across several edits', invBase === invOrig);

    // Screenshots of the review.
    // No explicit "open the view" here: the list must show up by itself.
    const firstLine = lineOf(inv, 'Units in stock');
    await vscode.commands.executeCommand('claudeReview.openDiff', inv, firstLine);
    await shot('1-diff-inline');

    await vscode.window.showTextDocument(vscode.Uri.file(pri), {
        preview: false, selection: new vscode.Range(lineOf(pri, 'Adds price'), 0, lineOf(pri, 'Adds price'), 0),
    });
    await shot('2-editor-normal');

    await vscode.window.showTextDocument(vscode.Uri.file(pri), {
        preview: false, selection: new vscode.Range(0, 0, 0, 0),
    });
    await shot('2b-file-actions');

    // Accept one hunk through its comment widget (same path as the ✓ button).
    const tFirst = api.threads().find((t) => t.uri.fsPath === inv && t.range.start.line === firstLine);
    check('widget sits on the changed line', !!tFirst, api.threads().map((t) => t.range.start.line).join(','));
    await vscode.commands.executeCommand('claudeReview.acceptHunk', tFirst);
    check('accept leaves 2 widgets', await waitFor(() => api.threadCount() === 2), api.threadCount());
    check('accepted text stays in the file', fs.readFileSync(inv, 'utf8').includes('Units in stock'));

    // Reject the pricing change through its widget (same path as the ↺ button).
    const tPri = api.threads().find((t) => t.uri.fsPath === pri);
    await vscode.commands.executeCommand('claudeReview.rejectHunk', tPri);
    check('rejected file is back to the original',
        await waitFor(() => fs.readFileSync(pri, 'utf8') === priOrig));
    check('rejected file leaves the list', await waitFor(() => !api.store.entries.has(pri)));

    // A new request adds to the same queue (1 pending file -> 2).
    const created = path.join(WS, 'src', 'discount.js');
    claudeWrite(created, "'use strict';\n\nmodule.exports = (amount, percent) => amount * (1 - percent / 100);\n");
    check('a later request adds to the pending list',
        await waitFor(() => api.store.entries.size === 2 && api.store.entries.get(created)?.created),
        api.store.entries.size);
    await vscode.commands.executeCommand('claudeReview.openDiff', created);
    await shot('3-new-file-and-list');

    // "Accept file" from the first-line actions keeps the file and drops it from the list.
    const other = path.join(WS, 'src', 'notes.js');
    claudeWrite(other, '// another new file\n');
    await waitFor(() => api.store.entries.has(other));
    await vscode.workspace.openTextDocument(vscode.Uri.file(other));
    const otherLenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', vscode.Uri.file(other));
    const acceptLens = (otherLenses || []).find((l) => l.command && l.command.title.includes('Accept file'));
    check('accept-file action exists on a new file', !!acceptLens);
    if (acceptLens) await vscode.commands.executeCommand(acceptLens.command.command, ...(acceptLens.command.arguments || []));
    check('accept file keeps it on disk and drops it from the list',
        await waitFor(() => !api.store.entries.has(other) && fs.existsSync(other)));

    // Reject everything that is left.
    await vscode.commands.executeCommand('claudeReview.rejectAll', { confirmed: true });
    check('reject all empties the list', await waitFor(() => api.store.entries.size === 0), api.store.entries.size);
    check('created file is deleted on reject', await waitFor(() => !fs.existsSync(created)));
    const invNow = fs.readFileSync(inv, 'utf8');
    check('reject all keeps the accepted change', invNow.includes('Units in stock'));
    check('reject all undoes the pending change', invNow.includes('// sorted so callers get a stable order'));
    check('no widgets left', await waitFor(() => api.threadCount() === 0), api.threadCount());
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await shot('4-empty');
}

module.exports = { run };
