'use strict';

// Runs inside a headless editor extension host (see run.js).
// Simulates Claude's edits through the real hook (two sessions), edits made
// by you and by Cursor's agent, checks the review queue per agent, asks the
// driver for screenshots, and exercises accept and reject.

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
let toolUse = 0;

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

function runHook(payload) {
    execFileSync('python3', [HOOK], { input: JSON.stringify(payload), env: process.env });
}

// A session's transcript, with the title Claude Code would have written.
function transcript(session, title) {
    const file = path.join(E2E, `${session}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: session }) + '\n');
    return file;
}

const SESSIONS = {};

// What Claude does: the hook runs before and after the change on disk.
function claudeChange(session, tool, file, change) {
    toolUse++;
    const payload = {
        tool_name: tool, tool_input: { file_path: file }, session_id: session,
        tool_use_id: `tu-${toolUse}`, transcript_path: SESSIONS[session], cwd: WS,
    };
    runHook({ ...payload, hook_event_name: 'PreToolUse' });
    change();
    runHook({ ...payload, hook_event_name: 'PostToolUse' });
}

function claudeEdit(session, file, from, to) {
    claudeChange(session, 'Edit', file, () => {
        const text = fs.readFileSync(file, 'utf8');
        if (!text.includes(from)) throw new Error('text not found in ' + file + ': ' + from);
        fs.writeFileSync(file, text.replace(from, to));
    });
}

function claudeWrite(session, file, content) {
    claudeChange(session, 'Write', file, () => fs.writeFileSync(file, content));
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
    const S = api.store;
    const hunksOf = (agent, file) => (S.entry(agent, file) || { hunks: [] }).hunks.length;

    SESSIONS.s1 = transcript('s1', 'Tidy up the comments');
    SESSIONS.s2 = transcript('s2', 'Pricing tweaks');

    const inv = path.join(WS, 'src', 'inventory.js');
    const pri = path.join(WS, 'src', 'pricing.js');
    const invOrig = fs.readFileSync(inv, 'utf8');
    const priOrig = fs.readFileSync(pri, 'utf8');

    // The list grows while Claude works.
    claudeEdit('s1', inv, '// stock per sku', '// Units in stock, keyed by SKU.');
    check('list shows 1 file after the first edit', await waitFor(() => S.entries.size === 1), S.entries.size);

    claudeEdit('s1', inv, '// sorted so callers get a stable order', '// Sorted, so callers always get the same order.');
    claudeEdit('s1', pri, '// sum of price times quantity', '// Adds price × quantity over every item.');
    check('one agent with 2 files and 3 changes',
        await waitFor(() => S.agents.size === 1 && hunksOf('s1', inv) === 2 && hunksOf('s1', pri) === 1),
        JSON.stringify([...S.entries.values()].map((e) => [e.agent, path.basename(e.path), e.hunks.length])));
    check('the agent is named after its session title',
        await waitFor(() => S.agents.get('s1') && S.agents.get('s1').label === 'Tidy up the comments'),
        S.agents.get('s1') && S.agents.get('s1').label);

    // Edits by you and by Cursor's agent are not Claude's.
    fs.writeFileSync(inv, fs.readFileSync(inv, 'utf8').replace("throw new Error('not enough stock')", "throw new Error('out of stock')"));
    runHook({
        hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { file_path: pri },
        session_id: 'cursor-1', cursor_version: '3.32.25',
    });
    fs.writeFileSync(pri, fs.readFileSync(pri, 'utf8').replace('* 100) / 100', '* 100) / 100 /* cents */'));
    await sleep(1500);
    S.refresh();
    check('your edit is not listed as Claude\'s', hunksOf('s1', inv) === 2, hunksOf('s1', inv));
    check('Cursor\'s edit is not listed as Claude\'s', hunksOf('s1', pri) === 1 && S.agents.size === 1, hunksOf('s1', pri));

    // A second session changes one of the same files: its own list.
    claudeEdit('s2', pri, 'function withTax(amount, rate) {', 'function withTax(amount, rate = 0.1) {');
    check('a second session gets its own list',
        await waitFor(() => S.agents.size === 2 && hunksOf('s2', pri) === 1 && hunksOf('s1', pri) === 1),
        JSON.stringify([...S.entries.values()].map((e) => [e.agent, path.basename(e.path), e.hunks.length])));
    check('4 accept/reject widgets in the code', await waitFor(() => api.threadCount() === 4), api.threadCount());
    const headers = api.threads().filter((t) => t.uri.fsPath === pri).map((t) => t.label).sort();
    check('each widget is one header line naming its agent and the change',
        JSON.stringify(headers) === JSON.stringify(['Pricing tweaks · 1 line changed', 'Tidy up the comments · 1 line changed'])
        && api.threads().every((t) => t.comments.length === 0),
        JSON.stringify(headers));

    // A widget hidden with the editor's trash button comes back when its file
    // comes into view again: the file's threads are recreated.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await sleep(300);
    const before = api.threads().filter((t) => t.uri.fsPath === pri);
    await vscode.window.showTextDocument(vscode.Uri.file(pri));
    check('widgets are recreated when their file comes into view',
        await waitFor(() => {
            const after = api.threads().filter((t) => t.uri.fsPath === pri);
            return after.length === before.length && after.every((t) => !before.includes(t));
        }), api.threads().filter((t) => t.uri.fsPath === pri).length);

    await vscode.workspace.openTextDocument(vscode.Uri.file(pri)); // code lenses need a loaded document
    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', vscode.Uri.file(pri));
    const titles = (lenses || []).map((l) => l.command && l.command.title).filter(Boolean);
    check('file actions per agent on the first line',
        titles.filter((t) => t.startsWith('$(check) Accept')).length === 2 &&
            titles.some((t) => t.includes('Accept Pricing tweaks (1)')) &&
            titles.some((t) => t.includes('Accept Tidy up the comments (1)')),
        JSON.stringify(titles));
    const invBase = S.entry('s1', inv).base;
    check('the base has your edit but not Claude\'s',
        invBase.includes("'out of stock'") && invBase.includes('// stock per sku') && !invBase.includes('Units in stock'));

    // Clicking a file in the list opens the file itself, at its first change.
    const fileEl = { type: 'file', agent: 's1', path: inv };
    const cmd = api.treeItem(fileEl).command;
    check('clicking a file in the list opens the file, not a diff', cmd.command === 'claudeReview.openFile', cmd.command);
    await vscode.commands.executeCommand(cmd.command, ...cmd.arguments);
    const ed = vscode.window.activeTextEditor;
    check('the file opens at its first change',
        ed && ed.document.uri.scheme === 'file' && ed.document.uri.fsPath === inv &&
            ed.selection.active.line === lineOf(inv, 'Units in stock'),
        ed && `${ed.document.uri.toString()} line ${ed.selection.active.line}`);
    // The diff is one click away, from the button next to the file.
    await vscode.commands.executeCommand('claudeReview.openDiff', fileEl);
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    check('the diff button opens that agent\'s diff',
        tab && tab.input instanceof vscode.TabInputTextDiff && tab.input.original.query.includes('agent=s1'),
        tab && tab.label);

    // Screenshots of the review.
    // No explicit "open the view" here: the list must show up by itself.
    const firstLine = lineOf(inv, 'Units in stock');
    await vscode.commands.executeCommand('claudeReview.openDiff', inv, firstLine, 's1');
    await shot('1-diff-inline');
    await vscode.window.showTextDocument(vscode.Uri.file(pri), {
        preview: false, selection: new vscode.Range(lineOf(pri, 'withTax'), 0, lineOf(pri, 'withTax'), 0),
    });
    await shot('2-editor-two-agents');
    await vscode.window.showTextDocument(vscode.Uri.file(pri), {
        preview: false, selection: new vscode.Range(0, 0, 0, 0),
    });
    await shot('2b-file-actions');

    // Accept one hunk of s1 through its comment widget (same path as the ✓ button).
    const tFirst = api.threads().find((t) => t.uri.fsPath === inv && t.range.start.line === firstLine);
    check('widget sits on the changed line', !!tFirst, api.threads().map((t) => t.range.start.line).join(','));
    await vscode.commands.executeCommand('claudeReview.acceptHunk', tFirst);
    check('accept leaves 3 widgets', await waitFor(() => api.threadCount() === 3), api.threadCount());
    check('accepted text stays in the file', fs.readFileSync(inv, 'utf8').includes('Units in stock'));

    // Reject s1's pricing change through its widget (same path as the ↺ button).
    const tPri = api.threads().find((t) => t.uri.fsPath === pri && api.threadInfo(t).agent === 's1');
    await vscode.commands.executeCommand('claudeReview.rejectHunk', tPri);
    const priNow = () => fs.readFileSync(pri, 'utf8');
    check('reject undoes only that agent\'s change',
        await waitFor(() => priNow().includes('// sum of price times quantity') &&
            priNow().includes('rate = 0.1') && priNow().includes('/* cents */')));
    check('the rejected change leaves the list',
        await waitFor(() => !S.entry('s1', pri) && hunksOf('s2', pri) === 1));

    // A new request adds to the same queue.
    const created = path.join(WS, 'src', 'discount.js');
    claudeWrite('s1', created, "'use strict';\n\nmodule.exports = (amount, percent) => amount * (1 - percent / 100);\n");
    check('a later request adds to the pending list',
        await waitFor(() => S.entry('s1', created) && S.entry('s1', created).created));
    await vscode.commands.executeCommand('claudeReview.openDiff', created, undefined, 's1');
    await shot('3-new-file-and-list');

    // "Accept file" from the first-line actions keeps the file and drops it from the list.
    const other = path.join(WS, 'src', 'notes.js');
    claudeWrite('s2', other, '// another new file\n');
    await waitFor(() => S.entry('s2', other));
    await vscode.workspace.openTextDocument(vscode.Uri.file(other));
    const otherLenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', vscode.Uri.file(other));
    const acceptLens = (otherLenses || []).find((l) => l.command && l.command.title.includes('Accept file'));
    check('accept-file action exists on a new file', !!acceptLens);
    if (acceptLens) await vscode.commands.executeCommand(acceptLens.command.command, ...(acceptLens.command.arguments || []));
    check('accept file keeps it on disk and drops it from the list',
        await waitFor(() => !S.entry('s2', other) && fs.existsSync(other)));

    // Reject everything that is left.
    await vscode.commands.executeCommand('claudeReview.rejectAll', { confirmed: true });
    check('reject all empties the list', await waitFor(() => S.entries.size === 0), S.entries.size);
    check('created file is deleted on reject', await waitFor(() => !fs.existsSync(created)));
    const invNow = fs.readFileSync(inv, 'utf8');
    check('reject all keeps the accepted change', invNow.includes('Units in stock'));
    check('reject all undoes the pending change', invNow.includes('// sorted so callers get a stable order'));
    check('reject all keeps your edit', invNow.includes("'out of stock'"));
    check('reject all keeps Cursor\'s edit', priNow().includes('/* cents */') && !priNow().includes('rate = 0.1'));
    check('no widgets left', await waitFor(() => api.threadCount() === 0), api.threadCount());
    check('unrelated originals untouched', invOrig.length > 0 && priOrig.length > 0);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await shot('4-empty');
}

module.exports = { run };
