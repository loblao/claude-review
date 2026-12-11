'use strict';

// Claude Review: a review queue for the edits Claude Code makes.
//
// A Claude Code PreToolUse hook (hook/snapshot.py) copies each file the
// first time Claude edits it. This extension diffs that copy (the base)
// against the file and shows every change inline, with accept and reject.
// Accept copies the change into the base; reject puts the base text back
// into the file. A file leaves the list once base and file are equal.

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const D = require('./diff');

const STATE_DIR = process.env.CLAUDE_REVIEW_STATE_DIR ||
    path.join(os.homedir(), '.claude-review', 'pending');
const BASE_SCHEME = 'claude-review-base';
const GRACE_MS = 15000; // a base with no changes yet may be an edit in flight
const POLL_MS = 700;
const NOTHING_TO_REVIEW = 'No Claude changes waiting for review.';

function keyOf(p) {
    return crypto.createHash('sha1').update(p, 'utf8').digest('hex');
}

function baseUri(p) {
    return vscode.Uri.from({ scheme: BASE_SCHEME, path: p });
}

function plural(n, one, many = one + 's') {
    return `${n} ${n === 1 ? one : many}`;
}

function summary(h) {
    if (h.oldLines && h.newLines) {
        if (h.oldLines === h.newLines) return plural(h.newLines, 'line changed', 'lines changed');
        return `${plural(h.oldLines, 'line')} → ${plural(h.newLines, 'line')}`;
    }
    if (h.newLines) return plural(h.newLines, 'line added', 'lines added');
    return plural(h.oldLines, 'line removed', 'lines removed');
}

// ---------------------------------------------------------------- store

class Store {
    constructor() {
        this.entries = new Map(); // path -> entry
        this.cache = new Map(); // file -> { mtimeMs, size, text }
        this.signature = '';
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChange = this._onDidChange.event;
        this._onDidChangeBase = new vscode.EventEmitter();
        this.onDidChangeBase = this._onDidChangeBase.event;
    }

    readCached(file) {
        try {
            const st = fs.statSync(file);
            const c = this.cache.get(file);
            if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.text;
            const text = fs.readFileSync(file, 'utf8');
            this.cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
            return text;
        } catch {
            this.cache.delete(file);
            return null;
        }
    }

    openDocument(p) {
        return vscode.workspace.textDocuments.find(
            (d) => d.uri.scheme === 'file' && d.uri.fsPath === p
        );
    }

    currentText(p) {
        const doc = this.openDocument(p);
        if (doc) return doc.getText();
        return this.readCached(p);
    }

    refresh() {
        let names = [];
        try {
            names = fs.readdirSync(STATE_DIR);
        } catch {
            names = [];
        }
        const next = new Map();
        for (const name of names) {
            if (!name.endsWith('.json')) continue;
            const key = name.slice(0, -5);
            const metaFile = path.join(STATE_DIR, name);
            const baseFile = path.join(STATE_DIR, key + '.base');
            let meta;
            try {
                meta = JSON.parse(this.readCached(metaFile));
            } catch {
                continue;
            }
            if (!meta || !meta.path) continue;
            const base = this.readCached(baseFile);
            if (base === null) continue;

            let cur = this.currentText(meta.path);
            const deleted = cur === null;
            if (deleted) cur = '';

            const prev = this.entries.get(meta.path);
            let hunks;
            if (prev && prev.base === base && prev.cur === cur && prev.deleted === deleted) {
                hunks = prev.hunks;
            } else if (deleted) {
                const baseLines = D.splitLines(base);
                hunks = base.length ? [{
                    oldStart: 0, oldLines: baseLines.length, newStart: 0, newLines: 0,
                    oldText: baseLines, newText: [], key: 'deleted:' + base.length,
                }] : [];
            } else {
                hunks = D.diffLines(D.splitLines(base), D.splitLines(cur));
            }

            if (!hunks.length) {
                if (Date.now() - (meta.since || 0) > GRACE_MS) this.removeFiles(key);
                continue;
            }
            let added = 0;
            let removed = 0;
            for (const h of hunks) {
                added += h.newLines;
                removed += h.oldLines;
            }
            next.set(meta.path, {
                key, path: meta.path, created: !!meta.created, since: meta.since || 0,
                base, cur, deleted, hunks, added, removed, metaFile, baseFile,
            });
        }

        const changedBases = [];
        for (const e of next.values()) {
            const prev = this.entries.get(e.path);
            if (!prev || prev.base !== e.base) changedBases.push(e.path);
        }
        for (const p of this.entries.keys()) if (!next.has(p)) changedBases.push(p);
        this.entries = next;
        if (changedBases.length) this._onDidChangeBase.fire(changedBases);

        const sig = [...next.values()]
            .map((e) => e.path + '|' + e.hunks.map((h) => h.key).join(','))
            .sort()
            .join('\n');
        if (sig !== this.signature) {
            this.signature = sig;
            this._onDidChange.fire();
        }
    }

    removeFiles(key) {
        for (const ext of ['.json', '.base']) {
            const f = path.join(STATE_DIR, key + ext);
            try {
                fs.unlinkSync(f);
            } catch {
                // already gone
            }
            this.cache.delete(f);
        }
    }

    remove(entry) {
        this.removeFiles(entry.key);
    }

    writeBase(entry, text) {
        const tmp = entry.baseFile + '.tmp';
        fs.writeFileSync(tmp, text, 'utf8');
        fs.renameSync(tmp, entry.baseFile);
        this.cache.delete(entry.baseFile);
    }

    baseTextFor(p) {
        const e = this.entries.get(p);
        if (e) return e.base;
        const text = this.readCached(path.join(STATE_DIR, keyOf(p) + '.base'));
        if (text !== null) return text;
        return this.currentText(p) || '';
    }

    totals() {
        let added = 0;
        let removed = 0;
        for (const e of this.entries.values()) {
            added += e.added;
            removed += e.removed;
        }
        return { files: this.entries.size, added, removed };
    }
}

// ---------------------------------------------------------- base documents

class BaseProvider {
    constructor(store) {
        this.store = store;
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChange = this._onDidChange.event;
        store.onDidChangeBase((paths) => {
            for (const p of paths) this._onDidChange.fire(baseUri(p));
        });
    }

    provideTextDocumentContent(uri) {
        return this.store.baseTextFor(uri.path);
    }
}

// --------------------------------------------------------------- comments

class Comments {
    constructor(store) {
        this.store = store;
        this.ctrl = vscode.comments.createCommentController('claudeReview', 'Claude Review');
        this.ctrl.options = { placeHolder: '', prompt: '' };
        this.files = new Map(); // path -> { sig, threads: [] }
        this.info = new WeakMap(); // thread -> { path, key }
        store.onDidChange(() => this.sync());
    }

    sync() {
        for (const [p, f] of this.files) {
            if (!this.store.entries.has(p)) {
                f.threads.forEach((t) => t.dispose());
                this.files.delete(p);
            }
        }
        for (const e of this.store.entries.values()) {
            const sig = e.deleted ? 'deleted' : e.hunks.map((h) => h.key).join(',');
            const old = this.files.get(e.path);
            if (old && old.sig === sig) continue;
            if (old) old.threads.forEach((t) => t.dispose());
            const threads = e.deleted ? [] : e.hunks.map((h) => this.createThread(e, h));
            this.files.set(e.path, { sig, threads });
        }
    }

    createThread(e, h) {
        const lineCount = D.splitLines(e.cur).length;
        let line = h.newLines > 0 ? h.newStart + h.newLines - 1 : Math.max(0, h.newStart - 1);
        line = Math.min(line, Math.max(0, lineCount - 1));
        const comment = {
            body: this.body(h),
            mode: vscode.CommentMode.Preview,
            author: { name: 'Claude' },
            contextValue: 'claudeReviewComment',
        };
        const thread = this.ctrl.createCommentThread(
            vscode.Uri.file(e.path), new vscode.Range(line, 0, line, 0), [comment]
        );
        thread.canReply = false;
        thread.label = 'Accept or reject this change';
        thread.contextValue = 'claudeReviewThread';
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        this.info.set(thread, { path: e.path, key: h.key });
        return thread;
    }

    // Only the summary: the lines themselves are already shown in the editor.
    body(h) {
        const ms = new vscode.MarkdownString(summary(h));
        ms.supportThemeIcons = false;
        return ms;
    }

    count() {
        let n = 0;
        for (const f of this.files.values()) n += f.threads.length;
        return n;
    }

    dispose() {
        this.ctrl.dispose();
    }
}

// ------------------------------------------------------------- decorations

class Decorations {
    constructor(store) {
        this.store = store;
        this.added = vscode.window.createTextEditorDecorationType({
            isWholeLine: true,
            backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
            overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
            overviewRulerLane: vscode.OverviewRulerLane.Left,
        });
        this.removed = vscode.window.createTextEditorDecorationType({
            isWholeLine: true,
            borderStyle: 'solid',
            borderWidth: '2px 0 0 0',
            borderColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
            overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
            overviewRulerLane: vscode.OverviewRulerLane.Left,
        });
    }

    // Files whose diff is the active tab somewhere already show colours.
    diffShown() {
        const set = new Set();
        for (const g of vscode.window.tabGroups.all) {
            const input = g.activeTab && g.activeTab.input;
            if (input instanceof vscode.TabInputTextDiff && input.original.scheme === BASE_SCHEME) {
                set.add(input.modified.fsPath);
            }
        }
        return set;
    }

    update() {
        const inDiff = this.diffShown();
        for (const ed of vscode.window.visibleTextEditors) {
            const doc = ed.document;
            const e = doc.uri.scheme === 'file' ? this.store.entries.get(doc.uri.fsPath) : undefined;
            if (!e || e.deleted || inDiff.has(doc.uri.fsPath)) {
                ed.setDecorations(this.added, []);
                ed.setDecorations(this.removed, []);
                continue;
            }
            const added = [];
            const removed = [];
            const last = Math.max(0, doc.lineCount - 1);
            for (const h of e.hunks) {
                if (h.newLines > 0) {
                    added.push(new vscode.Range(h.newStart, 0, Math.min(h.newStart + h.newLines - 1, last), 0));
                } else {
                    const l = Math.min(h.newStart, last);
                    removed.push(new vscode.Range(l, 0, l, 0));
                }
            }
            ed.setDecorations(this.added, added);
            ed.setDecorations(this.removed, removed);
        }
    }

    dispose() {
        this.added.dispose();
        this.removed.dispose();
    }
}

// --------------------------------------------------------------- codelens

// File actions on the first line. Cursor hides extension buttons in the
// editor title bar, so they live in the text instead.
class FileLens {
    constructor(store) {
        this.store = store;
        this._onDidChangeCodeLenses = new vscode.EventEmitter();
        this.onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;
        store.onDidChange(() => this._onDidChangeCodeLenses.fire());
    }

    provideCodeLenses(doc) {
        const e = this.store.entries.get(doc.uri.fsPath);
        if (!e) return [];
        const paths = [...this.store.entries.keys()].sort();
        const i = paths.indexOf(e.path);
        const range = new vscode.Range(0, 0, 0, 0);
        const lenses = [
            new vscode.CodeLens(range, {
                title: `$(check) Accept file (${plural(e.hunks.length, 'change')})`,
                command: 'claudeReview.acceptFile', arguments: [e.path],
            }),
            new vscode.CodeLens(range, {
                title: '$(discard) Reject file',
                command: 'claudeReview.rejectFile', arguments: [e.path],
            }),
        ];
        if (paths.length > 1) {
            lenses.push(new vscode.CodeLens(range, {
                title: `$(arrow-down) Next file (${i + 1}/${paths.length})`,
                command: 'claudeReview.nextFile',
            }));
        }
        return lenses;
    }
}

// -------------------------------------------------------------------- tree

class FilesTree {
    constructor(store) {
        this.store = store;
        this._onDidChangeTreeData = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        store.onDidChange(() => this._onDidChangeTreeData.fire());
    }

    getChildren(el) {
        if (!el) {
            return [...this.store.entries.values()]
                .sort((a, b) => a.path.localeCompare(b.path))
                .map((e) => ({ type: 'file', path: e.path }));
        }
        if (el.type === 'file') {
            const e = this.store.entries.get(el.path);
            if (!e) return [];
            return e.hunks.map((h) => ({ type: 'hunk', path: e.path, key: h.key }));
        }
        return [];
    }

    getParent(el) {
        return el.type === 'hunk' ? { type: 'file', path: el.path } : undefined;
    }

    getTreeItem(el) {
        const e = this.store.entries.get(el.path);
        if (el.type === 'file') {
            const item = new vscode.TreeItem(
                path.basename(el.path), vscode.TreeItemCollapsibleState.Collapsed
            );
            item.id = 'f:' + el.path;
            item.resourceUri = vscode.Uri.file(el.path);
            const tag = e && e.created ? 'new · ' : e && e.deleted ? 'deleted · ' : '';
            item.description = e ? `${tag}+${e.added} −${e.removed}  ${relDir(el.path)}` : '';
            item.tooltip = el.path;
            item.contextValue = 'claudeReviewFile';
            item.command = { command: 'claudeReview.openDiff', title: 'Open Diff', arguments: [el.path] };
            return item;
        }
        const h = e && e.hunks.find((x) => x.key === el.key);
        const item = new vscode.TreeItem(
            h ? `Line ${h.newStart + 1}` : 'change', vscode.TreeItemCollapsibleState.None
        );
        item.id = 'h:' + el.path + ':' + el.key;
        item.description = h ? summary(h) : '';
        item.contextValue = 'claudeReviewHunk';
        item.iconPath = new vscode.ThemeIcon('diff-modified');
        item.command = {
            command: 'claudeReview.openDiff', title: 'Go to Change',
            arguments: [el.path, h ? h.newStart : undefined],
        };
        return item;
    }
}

function relDir(p) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(p));
    let dir = path.dirname(p);
    if (folder) {
        const rel = path.relative(folder.uri.fsPath, dir);
        dir = rel ? `${folder.name}/${rel}` : folder.name;
    } else if (dir.startsWith(os.homedir())) {
        dir = '~' + dir.slice(os.homedir().length);
    }
    return dir;
}

// ---------------------------------------------------------------- actions

let store;
let comments;
let decorations;

function resolveHunk(arg) {
    if (!arg) return undefined;
    if (arg.type === 'hunk') return { path: arg.path, key: arg.key };
    const info = comments && comments.info.get(arg);
    if (info) return info;
    return undefined;
}

function resolvePath(arg) {
    if (typeof arg === 'string') return arg;
    if (arg instanceof vscode.Uri) return arg.scheme === BASE_SCHEME ? arg.path : arg.fsPath;
    if (arg && arg.type === 'file') return arg.path;
    if (arg && arg.uri instanceof vscode.Uri) return arg.uri.fsPath;
    const ed = vscode.window.activeTextEditor;
    if (ed) return ed.document.uri.scheme === BASE_SCHEME ? ed.document.uri.path : ed.document.uri.fsPath;
    return undefined;
}

async function setFileText(p, text) {
    const uri = vscode.Uri.file(p);
    if (!fs.existsSync(p)) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, text, 'utf8');
        return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const old = doc.getText();
    if (old !== text) {
        const m = D.minimalEdit(old, text);
        const we = new vscode.WorkspaceEdit();
        we.replace(uri, new vscode.Range(doc.positionAt(m.start), doc.positionAt(m.end)), m.text);
        if (!(await vscode.workspace.applyEdit(we))) throw new Error('Could not edit ' + p);
    }
    if (doc.isDirty) await doc.save();
}

async function deleteFile(p) {
    try {
        await vscode.workspace.fs.delete(vscode.Uri.file(p), { useTrash: true });
    } catch {
        try {
            fs.unlinkSync(p);
        } catch {
            // already gone
        }
    }
}

function findHunk(ref) {
    store.refresh();
    const e = store.entries.get(ref.path);
    const h = e && e.hunks.find((x) => x.key === ref.key);
    if (!h) {
        vscode.window.showWarningMessage('This change is no longer pending. The list has been refreshed.');
        return undefined;
    }
    return { e, h };
}

async function acceptHunk(arg) {
    const ref = resolveHunk(arg);
    const found = ref && findHunk(ref);
    if (!found) return;
    const { e, h } = found;
    const newBase = D.joinLines(D.acceptHunk(D.splitLines(e.base), D.splitLines(e.cur), h));
    if (newBase === e.cur) store.remove(e);
    else store.writeBase(e, newBase);
    store.refresh();
}

async function rejectHunk(arg) {
    const ref = resolveHunk(arg);
    const found = ref && findHunk(ref);
    if (!found) return;
    const { e, h } = found;
    if (e.deleted) return rejectFile(e.path);
    const newCur = D.joinLines(D.rejectHunk(D.splitLines(e.base), D.splitLines(e.cur), h));
    await setFileText(e.path, newCur);
    if (newCur === e.base) {
        if (e.created && newCur === '') await deleteFile(e.path);
        store.remove(e);
    }
    store.refresh();
}

async function acceptFile(arg) {
    const p = resolvePath(arg);
    store.refresh();
    const e = p && store.entries.get(p);
    if (!e) return;
    store.remove(e);
    store.refresh();
}

async function rejectFile(arg) {
    const p = resolvePath(arg);
    store.refresh();
    const e = p && store.entries.get(p);
    if (!e) return;
    if (e.created) await deleteFile(e.path);
    else await setFileText(e.path, e.base);
    store.remove(e);
    store.refresh();
}

async function acceptAll() {
    store.refresh();
    for (const e of [...store.entries.values()]) store.remove(e);
    store.refresh();
}

async function rejectAll(opts) {
    store.refresh();
    const n = store.entries.size;
    if (!n) return;
    if (!(opts && opts.confirmed)) {
        const ok = await vscode.window.showWarningMessage(
            `Reject all changes in ${plural(n, 'file')}? ` +
            'The files go back to how they were before Claude edited them.',
            { modal: true },
            'Reject All'
        );
        if (ok !== 'Reject All') return;
    }
    for (const e of [...store.entries.values()]) await rejectFile(e.path);
}

function hunkAtCursor() {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.uri.scheme !== 'file') return undefined;
    store.refresh();
    const e = store.entries.get(ed.document.uri.fsPath);
    if (!e) return undefined;
    const line = ed.selection.active.line;
    const h = e.hunks.find((x) =>
        x.newLines > 0
            ? line >= x.newStart && line < x.newStart + x.newLines
            : line === Math.max(0, x.newStart - 1) || line === x.newStart
    );
    return h ? { type: 'hunk', path: e.path, key: h.key } : undefined;
}

async function openDiff(p, line) {
    p = resolvePath(p);
    if (!p) {
        store.refresh();
        const first = [...store.entries.keys()].sort()[0];
        if (!first) {
            vscode.window.showInformationMessage(NOTHING_TO_REVIEW);
            return;
        }
        p = first;
    }
    const e = store.entries.get(p);
    const opts = { preview: false };
    if (typeof line === 'number') opts.selection = new vscode.Range(line, 0, line, 0);
    if (!e || e.deleted) {
        await vscode.window.showTextDocument(e && e.deleted ? baseUri(p) : vscode.Uri.file(p), opts);
        return;
    }
    await vscode.commands.executeCommand(
        'vscode.diff', baseUri(p), vscode.Uri.file(p),
        `${path.basename(p)} (Claude Review)`, opts
    );
}

async function nextFile(direction) {
    store.refresh();
    const paths = [...store.entries.keys()].sort();
    if (!paths.length) return;
    const cur = resolvePath(undefined);
    let i = paths.indexOf(cur);
    i = i < 0 ? 0 : (i + direction + paths.length) % paths.length;
    await openDiff(paths[i]);
}

// ---------------------------------------------------------------- activate

function activate(context) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    store = new Store();
    comments = new Comments(store);
    decorations = new Decorations(store);
    const tree = new FilesTree(store);
    const view = vscode.window.createTreeView('claudeReview.files', {
        treeDataProvider: tree, showCollapseAll: true,
    });
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    status.command = 'claudeReview.files.focus';

    let shownFiles = 0;
    const render = () => {
        const t = store.totals();
        // The first change of a review shows the list, without taking focus
        // from the chat or the editor.
        if (t.files && !shownFiles && vscode.workspace.getConfiguration('claudeReview').get('revealOnFirstChange', true)) {
            const first = tree.getChildren()[0];
            if (first) view.reveal(first, { select: false, focus: false, expand: false }).then(undefined, () => {});
        }
        shownFiles = t.files;
        if (t.files) {
            view.badge = { value: t.files, tooltip: `${plural(t.files, 'file')} to review` };
            view.description = `${plural(t.files, 'file')} · +${t.added} −${t.removed}`;
            view.message = undefined;
            status.text = `$(git-compare) Claude: ${plural(t.files, 'file')} to review`;
            status.tooltip = `Claude changes waiting for review (+${t.added} −${t.removed})`;
            status.show();
        } else {
            view.badge = undefined;
            view.description = '';
            view.message = NOTHING_TO_REVIEW;
            status.hide();
        }
        decorations.update();
        updateContext();
    };

    const updateContext = () => {
        vscode.commands.executeCommand('setContext', 'claudeReview.pendingPaths', [...store.entries.keys()]);
        vscode.commands.executeCommand('setContext', 'claudeReview.hasPending', store.entries.size > 0);
    };

    let timer;
    const soon = () => {
        clearTimeout(timer);
        timer = setTimeout(() => store.refresh(), 150);
    };

    const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
    reg('claudeReview.acceptHunk', acceptHunk);
    reg('claudeReview.rejectHunk', rejectHunk);
    reg('claudeReview.acceptFile', acceptFile);
    reg('claudeReview.rejectFile', rejectFile);
    reg('claudeReview.acceptAll', acceptAll);
    reg('claudeReview.rejectAll', rejectAll);
    reg('claudeReview.openDiff', openDiff);
    reg('claudeReview.nextFile', () => nextFile(1));
    reg('claudeReview.previousFile', () => nextFile(-1));
    reg('claudeReview.refresh', () => store.refresh());
    reg('claudeReview.acceptHunkAtCursor', () => {
        const h = hunkAtCursor();
        return h ? acceptHunk(h) : undefined;
    });
    reg('claudeReview.rejectHunkAtCursor', () => {
        const h = hunkAtCursor();
        return h ? rejectHunk(h) : undefined;
    });

    let watcher;
    try {
        watcher = fs.watch(STATE_DIR, soon);
    } catch {
        watcher = undefined;
    }
    const poll = setInterval(() => store.refresh(), POLL_MS);

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, new BaseProvider(store)),
        vscode.languages.registerCodeLensProvider({ scheme: 'file' }, new FileLens(store)),
        view,
        status,
        comments,
        decorations,
        store.onDidChange(render),
        vscode.workspace.onDidChangeTextDocument((ev) => {
            if (ev.document.uri.scheme === 'file' && store.entries.has(ev.document.uri.fsPath)) soon();
        }),
        vscode.workspace.onDidSaveTextDocument(soon),
        vscode.workspace.onDidOpenTextDocument(soon),
        vscode.window.onDidChangeVisibleTextEditors(() => decorations.update()),
        vscode.window.onDidChangeActiveTextEditor(updateContext),
        vscode.window.tabGroups.onDidChangeTabs(() => decorations.update()),
        { dispose: () => { clearInterval(poll); clearTimeout(timer); if (watcher) watcher.close(); } }
    );

    store.refresh();
    render();

    // Used by the automated test.
    return {
        stateDir: STATE_DIR,
        store,
        refresh: () => store.refresh(),
        threadCount: () => comments.count(),
        threads: () => [...comments.files.values()].flatMap((f) => f.threads),
        acceptHunk, rejectHunk, acceptFile, rejectFile, acceptAll, rejectAll, openDiff,
    };
}

function deactivate() {}

module.exports = { activate, deactivate };
