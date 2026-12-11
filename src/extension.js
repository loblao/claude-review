'use strict';

// Claude Review: a review queue for the edits Claude Code makes.
//
// A Claude Code hook (hook/snapshot.py) saves a snapshot of each file right
// before and right after every Claude edit. state.js replays the snapshots to
// keep, per agent (one Claude Code session, or one of its subagents), a base:
// the file without that agent's pending changes. Changes made by anyone else
// (you, another tool, Cursor's own agent) are merged into the bases, so only
// Claude's changes show up, each under the agent that made it.
//
// This extension shows each agent's changes inline, with accept and reject.
// Accept copies a change into the agent's base; reject puts the base text
// back into the file.

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = require('./diff');
const { StateDir } = require('./state');
const { AgentNames } = require('./agents');

const BASE_SCHEME = 'claude-review-base';
const POLL_MS = 700;
const NOTHING_TO_REVIEW = 'No Claude changes waiting for review.';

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

function shorten(text, max) {
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function entryId(agent, p) {
    return agent + '\0' + p;
}

function baseUri(p, agent) {
    return vscode.Uri.from({ scheme: BASE_SCHEME, path: p, query: new URLSearchParams({ agent }).toString() });
}

function agentOfUri(uri) {
    return new URLSearchParams(uri.query).get('agent') || undefined;
}

// ---------------------------------------------------------------- store

class Store {
    constructor(state, names) {
        this.state = state;
        this.names = names;
        this.entries = new Map(); // entryId -> { id, key, agent, path, base, cur, hunks, added, removed, created }
        this.agents = new Map(); // agent id -> { id, label, detail, updated, entries }
        this.diskCache = new Map(); // file -> { mtimeMs, size, text }
        this.signature = '';
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChange = this._onDidChange.event;
        this._onDidChangeBase = new vscode.EventEmitter();
        this.onDidChangeBase = this._onDidChangeBase.event;
    }

    readDisk(file) {
        try {
            const st = fs.statSync(file);
            const c = this.diskCache.get(file);
            if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.text;
            const text = fs.readFileSync(file, 'utf8');
            this.diskCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
            return text;
        } catch {
            this.diskCache.delete(file);
            return null;
        }
    }

    // The text under review: the open document (unsaved edits included) or the disk.
    currentText(p) {
        const doc = vscode.workspace.textDocuments.find(
            (d) => d.uri.scheme === 'file' && d.uri.fsPath === p
        );
        if (doc) return doc.getText();
        const text = this.readDisk(p);
        return text === null ? '' : text;
    }

    refresh() {
        const now = Date.now();
        const next = new Map();
        for (const key of this.state.keys()) {
            try {
                this.state.process(key, now);
            } catch {
                // a busy or broken folder: try again on the next poll
            }
            const info = this.state.info(key);
            if (!info || !info.path) continue;
            const cur = this.currentText(info.path);
            const v = this.state.view(key, cur, now);
            if (v.busy) {
                // An edit is in flight: keep showing what was there before it.
                let kept = false;
                for (const e of this.entries.values()) {
                    if (e.key === key) {
                        next.set(e.id, e);
                        kept = true;
                    }
                }
                if (kept) continue;
            }
            let clean = v.empty;
            for (const a of v.agents) {
                const id = entryId(a.id, info.path);
                const old = this.entries.get(id);
                const hunks = old && old.base === a.base && old.cur === cur
                    ? old.hunks
                    : D.diffLines(D.splitLines(a.base), D.splitLines(cur));
                if (!hunks.length) {
                    clean = true;
                    continue;
                }
                let added = 0;
                let removed = 0;
                for (const h of hunks) {
                    added += h.newLines;
                    removed += h.oldLines;
                }
                next.set(id, {
                    id, key, agent: a.id, info: a, path: info.path, base: a.base, cur, hunks,
                    added, removed, created: !!a.created,
                });
            }
            if (clean && v.idle && !v.busy) this.state.cleanup(key, cur, now).catch(() => {});
        }

        const changedBases = [];
        for (const e of next.values()) {
            const prev = this.entries.get(e.id);
            if (!prev || prev.base !== e.base) changedBases.push(e);
        }
        for (const e of this.entries.values()) if (!next.has(e.id)) changedBases.push(e);
        this.entries = next;
        if (changedBases.length) this._onDidChangeBase.fire(changedBases);

        const agents = new Map();
        for (const e of next.values()) {
            let a = agents.get(e.agent);
            if (!a) {
                const d = this.names.describe(e.info, now);
                a = { id: e.agent, label: d.label, detail: d.detail, info: e.info, updated: 0, entries: [] };
                agents.set(e.agent, a);
            }
            a.updated = Math.max(a.updated, e.info.updated || e.info.since || 0);
            a.entries.push(e);
        }
        for (const a of agents.values()) a.entries.sort((x, y) => x.path.localeCompare(y.path));
        // Most recently active agent first.
        this.agents = new Map([...agents.entries()].sort((x, y) => y[1].updated - x[1].updated));

        const sig = [...this.agents.values()]
            .map((a) => a.id + '|' + a.label + '|' + a.entries.map((e) =>
                e.path + ':' + e.hunks.map((h) => h.key).join(',')).join(';'))
            .join('\n');
        if (sig !== this.signature) {
            this.signature = sig;
            this._onDidChange.fire();
        }
    }

    entry(agent, p) {
        return this.entries.get(entryId(agent, p));
    }

    entriesFor(p) {
        const out = [];
        for (const a of this.agents.values()) for (const e of a.entries) if (e.path === p) out.push(e);
        return out;
    }

    // Every (agent, file) pair in list order.
    ordered() {
        return [...this.agents.values()].flatMap((a) => a.entries);
    }

    label(agent) {
        const a = this.agents.get(agent);
        return a ? a.label : 'Claude';
    }

    baseTextFor(p, agent) {
        const e = agent ? this.entry(agent, p) : this.entriesFor(p)[0];
        return e ? e.base : this.currentText(p);
    }

    totals() {
        const files = new Set();
        let added = 0;
        let removed = 0;
        for (const e of this.entries.values()) {
            files.add(e.path);
            added += e.added;
            removed += e.removed;
        }
        return { agents: this.agents.size, files: files.size, added, removed };
    }
}

// ---------------------------------------------------------- base documents

class BaseProvider {
    constructor(store) {
        this.store = store;
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChange = this._onDidChange.event;
        store.onDidChangeBase((entries) => {
            for (const e of entries) this._onDidChange.fire(baseUri(e.path, e.agent));
        });
    }

    provideTextDocumentContent(uri) {
        return this.store.baseTextFor(uri.path, agentOfUri(uri));
    }
}

// --------------------------------------------------------------- comments

class Comments {
    constructor(store) {
        this.store = store;
        this.ctrl = vscode.comments.createCommentController('claudeReview', 'Claude Review');
        this.ctrl.options = { placeHolder: '', prompt: '' };
        this.files = new Map(); // entryId -> { sig, threads: [] }
        this.info = new WeakMap(); // thread -> { agent, path, key }
        store.onDidChange(() => this.sync());
    }

    sync() {
        for (const [id, f] of this.files) {
            if (!this.store.entries.has(id)) {
                f.threads.forEach((t) => t.dispose());
                this.files.delete(id);
            }
        }
        for (const e of this.store.entries.values()) {
            const label = this.store.label(e.agent);
            const sig = label + '|' + e.hunks.map((h) => h.key).join(',');
            const old = this.files.get(e.id);
            if (old && old.sig === sig) continue;
            if (old) old.threads.forEach((t) => t.dispose());
            this.files.set(e.id, { sig, threads: e.hunks.map((h) => this.createThread(e, h, label)) });
        }
    }

    // The editor shows a trash button on a thread with no comments; it only
    // hides the widget. Recreating the threads of a file that comes into view
    // brings hidden widgets back.
    revive(paths) {
        for (const e of this.store.entries.values()) {
            if (!paths.has(e.path)) continue;
            const f = this.files.get(e.id);
            if (!f) continue;
            f.threads.forEach((t) => t.dispose());
            const label = this.store.label(e.agent);
            f.threads = e.hunks.map((h) => this.createThread(e, h, label));
        }
    }

    createThread(e, h, label) {
        const lineCount = D.splitLines(e.cur).length;
        let line = h.newLines > 0 ? h.newStart + h.newLines - 1 : Math.max(0, h.newStart - 1);
        line = Math.min(line, Math.max(0, lineCount - 1));
        // No comment, only the header: one line with who made the change, what
        // it is, and ✓ ↺. A comment would add a tall, mostly empty body; the
        // changed lines are highlighted in the editor anyway.
        const thread = this.ctrl.createCommentThread(
            vscode.Uri.file(e.path), new vscode.Range(line, 0, line, 0), []
        );
        thread.canReply = false;
        thread.label = `${shorten(label, 60)} · ${summary(h)}`;
        thread.contextValue = 'claudeReviewThread';
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        this.info.set(thread, { agent: e.agent, path: e.path, key: h.key });
        return thread;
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

    // Files whose review diff is the active tab somewhere already show colours.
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
            const entries = doc.uri.scheme === 'file' ? this.store.entriesFor(doc.uri.fsPath) : [];
            const added = [];
            const removed = [];
            if (!inDiff.has(doc.uri.fsPath)) {
                const last = Math.max(0, doc.lineCount - 1);
                for (const e of entries) {
                    for (const h of e.hunks) {
                        if (h.newLines > 0) {
                            added.push(new vscode.Range(h.newStart, 0, Math.min(h.newStart + h.newLines - 1, last), 0));
                        } else {
                            const l = Math.min(h.newStart, last);
                            removed.push(new vscode.Range(l, 0, l, 0));
                        }
                    }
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
        const entries = this.store.entriesFor(doc.uri.fsPath);
        if (!entries.length) return [];
        const range = new vscode.Range(0, 0, 0, 0);
        const lenses = [];
        const one = entries.length === 1;
        for (const e of entries) {
            // With several agents on the file, each pair is named after its agent.
            const accept = one
                ? `$(check) Accept file (${plural(e.hunks.length, 'change')})`
                : `$(check) Accept ${shorten(this.store.label(e.agent), 24)} (${e.hunks.length})`;
            lenses.push(
                new vscode.CodeLens(range, {
                    title: accept,
                    command: 'claudeReview.acceptFile', arguments: [e.path, e.agent],
                }),
                new vscode.CodeLens(range, {
                    title: one ? '$(discard) Reject file' : '$(discard) Reject',
                    command: 'claudeReview.rejectFile', arguments: [e.path, e.agent],
                })
            );
        }
        const all = this.store.ordered();
        if (all.length > 1) {
            const i = all.findIndex((e) => e.path === doc.uri.fsPath);
            lenses.push(new vscode.CodeLens(range, {
                title: `$(arrow-down) Next file (${i + 1}/${all.length})`,
                command: 'claudeReview.nextFile',
            }));
        }
        return lenses;
    }
}

// -------------------------------------------------------------------- tree

// Agents, then the files each one changed, then each change.
class ReviewTree {
    constructor(store) {
        this.store = store;
        this._onDidChangeTreeData = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        store.onDidChange(() => this._onDidChangeTreeData.fire());
    }

    getChildren(el) {
        if (!el) return [...this.store.agents.keys()].map((agent) => ({ type: 'agent', agent }));
        if (el.type === 'agent') {
            const a = this.store.agents.get(el.agent);
            return a ? a.entries.map((e) => ({ type: 'file', agent: e.agent, path: e.path })) : [];
        }
        if (el.type === 'file') {
            const e = this.store.entry(el.agent, el.path);
            return e ? e.hunks.map((h) => ({ type: 'hunk', agent: e.agent, path: e.path, key: h.key })) : [];
        }
        return [];
    }

    getParent(el) {
        if (el.type === 'hunk') return { type: 'file', agent: el.agent, path: el.path };
        if (el.type === 'file') return { type: 'agent', agent: el.agent };
        return undefined;
    }

    getTreeItem(el) {
        if (el.type === 'agent') {
            const a = this.store.agents.get(el.agent);
            const item = new vscode.TreeItem(a ? a.label : 'Claude', vscode.TreeItemCollapsibleState.Expanded);
            item.id = 'a:' + el.agent;
            item.iconPath = new vscode.ThemeIcon('hubot');
            if (a) {
                let added = 0;
                let removed = 0;
                for (const e of a.entries) {
                    added += e.added;
                    removed += e.removed;
                }
                item.description = [a.detail, plural(a.entries.length, 'file'), `+${added} −${removed}`]
                    .filter(Boolean).join(' · ');
                item.tooltip = [a.label, `Session ${a.info.session || 'unknown'}`, a.info.cwd || '']
                    .filter(Boolean).join('\n');
            }
            item.contextValue = 'claudeReviewAgent';
            return item;
        }
        const e = this.store.entry(el.agent, el.path);
        if (el.type === 'file') {
            const item = new vscode.TreeItem(path.basename(el.path), vscode.TreeItemCollapsibleState.Collapsed);
            item.id = 'f:' + entryId(el.agent, el.path);
            item.resourceUri = vscode.Uri.file(el.path);
            const tag = e && e.created ? 'new · ' : '';
            item.description = e ? `${tag}+${e.added} −${e.removed}  ${relDir(el.path)}` : '';
            item.tooltip = el.path;
            item.contextValue = 'claudeReviewFile';
            item.command = { command: 'claudeReview.openFile', title: 'Open File', arguments: [el.path, undefined, el.agent] };
            return item;
        }
        const h = e && e.hunks.find((x) => x.key === el.key);
        const item = new vscode.TreeItem(
            h ? `Line ${h.newStart + 1}` : 'change', vscode.TreeItemCollapsibleState.None
        );
        item.id = 'h:' + entryId(el.agent, el.path) + '\0' + el.key;
        item.description = h ? summary(h) : '';
        item.contextValue = 'claudeReviewHunk';
        item.iconPath = new vscode.ThemeIcon('diff-modified');
        item.command = {
            command: 'claudeReview.openFile', title: 'Go to Change',
            arguments: [el.path, h ? h.newStart : undefined, el.agent],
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

let state;
let store;
let comments;
let decorations;

// The (agent, path) the active editor shows, if any.
function activeTarget() {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const input = tab && tab.input;
    if (input instanceof vscode.TabInputTextDiff && input.original.scheme === BASE_SCHEME) {
        return { path: input.modified.fsPath, agent: agentOfUri(input.original) };
    }
    const ed = vscode.window.activeTextEditor;
    if (!ed) return undefined;
    const uri = ed.document.uri;
    if (uri.scheme === BASE_SCHEME) return { path: uri.path, agent: agentOfUri(uri) };
    if (uri.scheme === 'file') return { path: uri.fsPath, agent: undefined };
    return undefined;
}

function resolveHunk(arg) {
    if (!arg) return undefined;
    if (arg.type === 'hunk') return { agent: arg.agent, path: arg.path, key: arg.key };
    return comments && comments.info.get(arg);
}

// The entries a file-level command acts on.
function resolveEntries(arg, agent) {
    store.refresh();
    let p;
    if (typeof arg === 'string') p = arg;
    else if (arg instanceof vscode.Uri) {
        p = arg.scheme === BASE_SCHEME ? arg.path : arg.fsPath;
        if (arg.scheme === BASE_SCHEME) agent = agent || agentOfUri(arg);
    } else if (arg && arg.type === 'file') {
        p = arg.path;
        agent = arg.agent;
    } else if (arg && arg.type === 'agent') {
        const a = store.agents.get(arg.agent);
        return a ? a.entries.slice() : [];
    } else if (arg && arg.uri instanceof vscode.Uri) {
        p = arg.uri.fsPath;
    } else {
        const t = activeTarget();
        if (!t) return [];
        p = t.path;
        agent = agent || t.agent;
    }
    const all = store.entriesFor(p);
    return agent ? all.filter((e) => e.agent === agent) : all;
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

function stale() {
    vscode.window.showWarningMessage('This change is no longer pending. The list has been refreshed.');
}

async function acceptEntry(e, hunkKey) {
    return state.accept(e.key, e.agent, hunkKey, store.currentText(e.path));
}

async function rejectEntry(e, hunkKey) {
    const plan = await state.planReject(e.key, e.agent, hunkKey, store.currentText(e.path));
    if (!plan) return false;
    if (plan.deleteFile) await deleteFile(e.path);
    else await setFileText(e.path, plan.text);
    await state.rejected(e.key, e.agent, plan.deleteFile ? '' : plan.text);
    return true;
}

async function acceptHunk(arg) {
    const ref = resolveHunk(arg);
    store.refresh();
    const e = ref && store.entry(ref.agent, ref.path);
    if (!e || !(await acceptEntry(e, ref.key))) stale();
    store.refresh();
}

async function rejectHunk(arg) {
    const ref = resolveHunk(arg);
    store.refresh();
    const e = ref && store.entry(ref.agent, ref.path);
    if (!e || !(await rejectEntry(e, ref.key))) stale();
    store.refresh();
}

async function acceptFile(arg, agent) {
    for (const e of resolveEntries(arg, agent)) await acceptEntry(e, null);
    store.refresh();
}

async function rejectFile(arg, agent) {
    for (const e of resolveEntries(arg, agent)) {
        store.refresh();
        const fresh = store.entry(e.agent, e.path);
        if (fresh) await rejectEntry(fresh, null);
    }
    store.refresh();
}

async function confirmReject(entries, what) {
    const files = new Set(entries.map((e) => e.path)).size;
    const ok = await vscode.window.showWarningMessage(
        `Reject ${what} in ${plural(files, 'file')}? ` +
        'Those changes are undone; changes made by anyone else stay.',
        { modal: true },
        'Reject'
    );
    return ok === 'Reject';
}

async function acceptAgent(arg) {
    return acceptFile(arg);
}

async function rejectAgent(arg, opts) {
    const entries = resolveEntries(arg);
    if (!entries.length) return;
    if (!(opts && opts.confirmed) && !(await confirmReject(entries, `all changes of "${store.label(entries[0].agent)}"`))) return;
    await rejectFile(arg);
}

async function acceptAll() {
    store.refresh();
    for (const e of store.ordered()) await acceptEntry(e, null);
    store.refresh();
}

async function rejectAll(opts) {
    store.refresh();
    const entries = store.ordered();
    if (!entries.length) return;
    if (!(opts && opts.confirmed) && !(await confirmReject(entries, 'all Claude changes'))) return;
    for (const e of entries) {
        store.refresh();
        const fresh = store.entry(e.agent, e.path);
        if (fresh) await rejectEntry(fresh, null);
    }
    store.refresh();
}

function hunkAtCursor() {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.uri.scheme !== 'file') return undefined;
    store.refresh();
    const line = ed.selection.active.line;
    for (const e of store.entriesFor(ed.document.uri.fsPath)) {
        const h = e.hunks.find((x) =>
            x.newLines > 0
                ? line >= x.newStart && line < x.newStart + x.newLines
                : line === Math.max(0, x.newStart - 1) || line === x.newStart
        );
        if (h) return { type: 'hunk', agent: e.agent, path: e.path, key: h.key };
    }
    return undefined;
}

// Takes a path, a Uri, or a file or change from the list.
function openArgs(p, line, agent) {
    if (p instanceof vscode.Uri) return [p.fsPath, line, agent];
    if (p && (p.type === 'file' || p.type === 'hunk')) return [p.path, line, p.agent];
    return [p, line, agent];
}

async function openDiff(...args) {
    let [p, line, agent] = openArgs(...args);
    store.refresh();
    if (!p) {
        const first = store.ordered()[0];
        if (!first) {
            vscode.window.showInformationMessage(NOTHING_TO_REVIEW);
            return;
        }
        p = first.path;
        agent = first.agent;
    }
    const candidates = store.entriesFor(p);
    const e = candidates.find((x) => x.agent === agent) || candidates[0];
    const opts = { preview: false };
    if (typeof line === 'number') opts.selection = new vscode.Range(line, 0, line, 0);
    if (!e) {
        await vscode.window.showTextDocument(vscode.Uri.file(p), opts);
        return;
    }
    const who = candidates.length > 1 ? `Claude Review · ${shorten(store.label(e.agent), 30)}` : 'Claude Review';
    await vscode.commands.executeCommand(
        'vscode.diff', baseUri(p, e.agent), vscode.Uri.file(p), `${path.basename(p)} (${who})`, opts
    );
}

// The (path, agent) the last open or next/previous went to. A plain editor
// does not say which agent it shows, so moving on from it starts here.
let lastOpened;

// Opens the file itself, at a change: the inline highlights and the
// accept/reject widgets are there, as in any editor.
async function openFile(...args) {
    let [p, line, agent] = openArgs(...args);
    store.refresh();
    if (!p) {
        const first = store.ordered()[0];
        if (!first) {
            vscode.window.showInformationMessage(NOTHING_TO_REVIEW);
            return;
        }
        p = first.path;
        agent = first.agent;
    }
    const candidates = store.entriesFor(p);
    const e = candidates.find((x) => x.agent === agent) || candidates[0];
    if (typeof line !== 'number' && e && e.hunks.length) line = e.hunks[0].newStart;
    lastOpened = { path: p, agent: e ? e.agent : agent };
    const opts = { preview: false };
    if (typeof line === 'number') opts.selection = new vscode.Range(line, 0, line, 0);
    const ed = await vscode.window.showTextDocument(vscode.Uri.file(p), opts);
    if (typeof line === 'number') {
        ed.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
}

async function nextFile(direction) {
    store.refresh();
    const all = store.ordered();
    if (!all.length) return;
    const t = activeTarget();
    const agent = t && (t.agent || (lastOpened && lastOpened.path === t.path ? lastOpened.agent : undefined));
    let i = t ? all.findIndex((e) => e.path === t.path && (!agent || e.agent === agent)) : -1;
    i = i < 0 ? 0 : (i + direction + all.length) % all.length;
    await openFile(all[i].path, undefined, all[i].agent);
}

// ---------------------------------------------------------------- activate

function activate(context) {
    state = new StateDir();
    fs.mkdirSync(state.filesDir, { recursive: true });
    store = new Store(state, new AgentNames());
    comments = new Comments(store);
    decorations = new Decorations(store);
    let visible = new Set(vscode.window.visibleTextEditors
        .filter((ed) => ed.document.uri.scheme === 'file').map((ed) => ed.document.uri.fsPath));
    const tree = new ReviewTree(store);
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
            if (first) view.reveal(first, { select: false, focus: false, expand: true }).then(undefined, () => {});
        }
        shownFiles = t.files;
        if (t.files) {
            view.badge = { value: t.files, tooltip: `${plural(t.files, 'file')} to review` };
            view.description = `${plural(t.agents, 'agent')} · ${plural(t.files, 'file')} · +${t.added} −${t.removed}`;
            view.message = undefined;
            status.text = `$(git-compare) Claude: ${plural(t.files, 'file')} to review`;
            status.tooltip = [...store.agents.values()]
                .map((a) => `${a.label}: ${plural(a.entries.length, 'file')}`)
                .join('\n');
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
        const paths = [...new Set([...store.entries.values()].map((e) => e.path))];
        vscode.commands.executeCommand('setContext', 'claudeReview.pendingPaths', paths);
        vscode.commands.executeCommand('setContext', 'claudeReview.hasPending', paths.length > 0);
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
    reg('claudeReview.acceptAgent', acceptAgent);
    reg('claudeReview.rejectAgent', rejectAgent);
    reg('claudeReview.acceptAll', acceptAll);
    reg('claudeReview.rejectAll', rejectAll);
    reg('claudeReview.openFile', openFile);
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
        watcher = fs.watch(state.filesDir, soon);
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
            if (ev.document.uri.scheme === 'file' && store.entriesFor(ev.document.uri.fsPath).length) soon();
        }),
        vscode.workspace.onDidSaveTextDocument(soon),
        vscode.workspace.onDidOpenTextDocument(soon),
        vscode.window.onDidChangeVisibleTextEditors((editors) => {
            decorations.update();
            // Files that just came into view get their widgets back, in case
            // one was hidden with the editor's trash button.
            const now = new Set(editors.filter((ed) => ed.document.uri.scheme === 'file')
                .map((ed) => ed.document.uri.fsPath));
            const appeared = new Set([...now].filter((p) => !visible.has(p)));
            visible = now;
            if (appeared.size) comments.revive(appeared);
        }),
        vscode.window.onDidChangeActiveTextEditor(updateContext),
        vscode.window.tabGroups.onDidChangeTabs(() => decorations.update()),
        { dispose: () => { clearInterval(poll); clearTimeout(timer); if (watcher) watcher.close(); } }
    );

    store.refresh();
    render();

    // Used by the automated tests.
    return {
        stateDir: state.root,
        state,
        store,
        refresh: () => store.refresh(),
        threadCount: () => comments.count(),
        threads: () => [...comments.files.values()].flatMap((f) => f.threads),
        threadInfo: (t) => comments.info.get(t),
        acceptHunk, rejectHunk, acceptFile, rejectFile, acceptAgent, rejectAgent, acceptAll, rejectAll, openDiff, openFile,
        treeItem: (el) => tree.getTreeItem(el),
    };
}

function deactivate() {}

module.exports = { activate, deactivate };
