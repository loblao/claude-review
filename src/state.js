'use strict';

// The review state on disk, and the rules that attribute changes to agents.
//
// The hook (hook/snapshot.py) saves a snapshot of a file right before ("pre")
// and right after ("post") each Claude edit. Replaying them in order:
// - A pre snapshot that differs from the last known text means someone else
//   changed the file in between (you, another tool, git). That change is
//   merged into every agent's base, so it never shows up as Claude's.
// - A post snapshot holds the editing agent's change. It is merged into the
//   other agents' bases, and stays visible against the editing agent's base.
//
// An agent is one Claude Code session (or one subagent of it). An agent's
// base is the file without that agent's pending changes, so reviewing an
// agent means diffing its base against the file. Changes made since the last
// snapshot are merged the same way, on the fly, before diffing.
//
// Layout, per file: files/<sha1(path)>/
//   file.json   {path}, written by the hook
//   events/     <id>.snap + <id>.json per snapshot, written by the hook
//   state.json  agents and pending pre snapshots, written here
//   last        the file's text as of the last replayed snapshot or action
//   base-<id>   one base per agent
//   lock        held while state.json, last and the bases change

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = require('./diff');

const STATE_VERSION = 2;
const LOCK_STALE_MS = 15000;
// A pre snapshot with no post: the edit was denied, failed or never ran.
const PRE_EXPIRY_MS = 10 * 60 * 1000;
// Right after a pre snapshot the file may be mid-edit: keep the last view.
const BUSY_MS = 5000;

function defaultRoot() {
    return process.env.CLAUDE_REVIEW_STATE_DIR || path.join(os.homedir(), '.claude-review', 'state');
}

function sha1(text) {
    return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

function agentIdOf(meta) {
    const session = meta.session || 'unknown';
    return meta.agentId ? `${session}:${meta.agentId}` : session;
}

function writeAtomic(file, text) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class StateDir {
    constructor(root = defaultRoot()) {
        this.root = root;
        this.filesDir = path.join(root, 'files');
        this.cache = new Map(); // file -> { mtimeMs, size, text }
        this.views = new Map(); // `${key}\0${agent}` -> { last, base, cur, display }
    }

    keyOf(file) {
        return sha1(file);
    }

    folder(key) {
        return path.join(this.filesDir, key);
    }

    // Cached read: the same string comes back while the file is unchanged.
    read(file) {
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

    write(file, text) {
        if (this.read(file) === text) return;
        writeAtomic(file, text);
        this.cache.delete(file);
    }

    keys() {
        try {
            return fs.readdirSync(this.filesDir).filter((n) => /^[0-9a-f]{40}$/.test(n));
        } catch {
            return [];
        }
    }

    info(key) {
        const text = this.read(path.join(this.folder(key), 'file.json'));
        try {
            return text ? JSON.parse(text) : null;
        } catch {
            return null;
        }
    }

    eventNames(key) {
        try {
            return fs.readdirSync(path.join(this.folder(key), 'events'))
                .filter((n) => n.endsWith('.json'))
                .sort();
        } catch {
            return [];
        }
    }

    load(key) {
        const dir = this.folder(key);
        let raw = null;
        try {
            raw = JSON.parse(this.read(path.join(dir, 'state.json')));
        } catch {
            raw = null;
        }
        if (!raw || raw.version !== STATE_VERSION) raw = { agents: {}, pendingPre: {} };
        const agents = new Map();
        for (const [id, a] of Object.entries(raw.agents || {})) {
            const base = a.baseFile ? this.read(path.join(dir, a.baseFile)) : null;
            if (base !== null) agents.set(id, { ...a, id, base });
        }
        return {
            key,
            dir,
            last: this.read(path.join(dir, 'last')),
            agents,
            pendingPre: raw.pendingPre || {},
        };
    }

    save(s) {
        fs.mkdirSync(s.dir, { recursive: true });
        if (s.last !== null) this.write(path.join(s.dir, 'last'), s.last);
        const agents = {};
        for (const a of s.agents.values()) {
            a.baseFile = a.baseFile || 'base-' + sha1(a.id).slice(0, 16);
            this.write(path.join(s.dir, a.baseFile), a.base);
            const { base, id, ...rest } = a;
            agents[id] = rest;
        }
        this.write(path.join(s.dir, 'state.json'),
            JSON.stringify({ version: STATE_VERSION, agents, pendingPre: s.pendingPre }));
        const used = new Set(Object.values(agents).map((a) => a.baseFile));
        for (const n of fs.readdirSync(s.dir)) {
            if (n.startsWith('base-') && !n.endsWith('.tmp') && !used.has(n)) {
                fs.rmSync(path.join(s.dir, n), { force: true });
            }
        }
    }

    // ------------------------------------------------------------ locking

    tryLock(key) {
        const file = path.join(this.folder(key), 'lock');
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                fs.closeSync(fs.openSync(file, 'wx'));
                return { release: () => fs.rmSync(file, { force: true }) };
            } catch (err) {
                if (err.code === 'ENOENT') return null; // the folder is gone
                if (err.code !== 'EEXIST') throw err;
                try {
                    if (Date.now() - fs.statSync(file).mtimeMs < LOCK_STALE_MS) return null;
                    fs.rmSync(file, { force: true }); // left behind by a crash
                } catch {
                    // someone else just released or broke it: try again
                }
            }
        }
        return null;
    }

    // Null when the file's state is gone (cleaned up: nothing left to change).
    async lock(key, timeoutMs = 3000) {
        const t = Date.now();
        for (;;) {
            if (!fs.existsSync(this.folder(key))) return null;
            const l = this.tryLock(key);
            if (l) return l;
            if (Date.now() - t > timeoutMs) throw new Error('the review state is busy, try again');
            await sleep(25);
        }
    }

    // --------------------------------------------------------------- rules

    dropClean(s) {
        for (const [id, a] of s.agents) if (a.base === s.last) s.agents.delete(id);
    }

    // Someone other than an agent changed the file to `text`.
    syncTo(s, text) {
        if (s.last === null) {
            s.last = text;
            return;
        }
        if (text === s.last) return;
        for (const a of s.agents.values()) a.base = D.merge3Text(s.last, a.base, text);
        s.last = text;
        this.dropClean(s);
    }

    applyEvents(s, names) {
        const events = path.join(s.dir, 'events');
        const done = [];
        for (const name of names) {
            done.push(name);
            let meta;
            let snap;
            try {
                meta = JSON.parse(fs.readFileSync(path.join(events, name), 'utf8'));
                snap = fs.readFileSync(path.join(events, name.replace(/\.json$/, '.snap')), 'utf8');
            } catch {
                continue; // a broken event: drop it
            }
            const id = agentIdOf(meta);
            if (meta.kind === 'pre') {
                this.syncTo(s, snap);
                s.pendingPre[meta.toolUseId || name] = { agent: id, ts: meta.ts || 0, missing: !!meta.missing };
                continue;
            }
            if (meta.kind !== 'post') continue;

            let preKey = meta.toolUseId && s.pendingPre[meta.toolUseId] ? meta.toolUseId : null;
            if (!preKey) {
                // No tool_use_id: the latest pre of the same agent.
                const mine = Object.entries(s.pendingPre).filter(([, p]) => p.agent === id);
                if (mine.length) preKey = mine.sort((x, y) => y[1].ts - x[1].ts)[0][0];
            }
            const pre = preKey ? s.pendingPre[preKey] : null;
            if (preKey) delete s.pendingPre[preKey];
            if (s.last === null) {
                // No pre was ever seen for this file: nothing to compare with.
                s.last = snap;
                continue;
            }

            let a = s.agents.get(id);
            if (!a) {
                a = { id, base: s.last, created: !!(pre && pre.missing), since: meta.ts || Date.now() };
                s.agents.set(id, a);
            }
            for (const other of s.agents.values()) {
                if (other !== a) other.base = D.merge3Text(s.last, other.base, snap);
            }
            s.last = snap;
            Object.assign(a, {
                session: meta.session || null,
                agentId: meta.agentId || null,
                agentType: meta.agentType || a.agentType || null,
                transcript: meta.transcript || a.transcript || null,
                cwd: meta.cwd || a.cwd || null,
                updated: meta.ts || Date.now(),
            });
            this.dropClean(s);
        }
        return done;
    }

    expirePre(s, now) {
        for (const [k, p] of Object.entries(s.pendingPre)) {
            if (now - p.ts > PRE_EXPIRY_MS) delete s.pendingPre[k];
        }
    }

    removeEvents(s, names) {
        const events = path.join(s.dir, 'events');
        for (const name of names) {
            fs.rmSync(path.join(events, name), { force: true });
            fs.rmSync(path.join(events, name.replace(/\.json$/, '.snap')), { force: true });
        }
    }

    // Loads the state with every recorded event applied. Needs the lock.
    loadFresh(key, now) {
        const s = this.load(key);
        const names = this.eventNames(key);
        const done = this.applyEvents(s, names);
        this.expirePre(s, now);
        return { s, done };
    }

    commit(s, done) {
        this.dropClean(s);
        this.save(s);
        this.removeEvents(s, done);
    }

    // ------------------------------------------------------------ public

    // Replays new snapshots. Returns false when another process holds the lock.
    process(key, now = Date.now()) {
        if (!this.eventNames(key).length) return true;
        const l = this.tryLock(key);
        if (!l) return false;
        try {
            const { s, done } = this.loadFresh(key, now);
            this.commit(s, done);
        } finally {
            l.release();
        }
        return true;
    }

    // What each agent has pending, given the file's current text.
    view(key, current, now = Date.now()) {
        const s = this.load(key);
        const busy = Object.values(s.pendingPre).some((p) => now - p.ts < BUSY_MS);
        const agents = [];
        if (s.last !== null) {
            for (const a of s.agents.values()) {
                const ck = key + '\0' + a.id;
                const c = this.views.get(ck);
                let display;
                if (c && c.last === s.last && c.base === a.base && c.cur === current) {
                    display = c.display;
                } else {
                    display = D.merge3Text(s.last, a.base, current);
                    this.views.set(ck, { last: s.last, base: a.base, cur: current, display });
                }
                agents.push({ ...a, base: display });
            }
        }
        return {
            key,
            busy,
            empty: s.last === null && !this.eventNames(key).length,
            idle: !Object.keys(s.pendingPre).length && !this.eventNames(key).length,
            agents,
        };
    }

    // Persists `current` as the file's text and drops agents with nothing
    // left; removes the folder when no agent is left.
    async cleanup(key, current, now = Date.now()) {
        const l = this.tryLock(key);
        if (!l) return;
        let remove = false;
        try {
            const { s, done } = this.loadFresh(key, now);
            this.syncTo(s, current);
            this.commit(s, done);
            remove = !s.agents.size && !Object.keys(s.pendingPre).length && !this.eventNames(key).length;
        } finally {
            if (remove) {
                fs.rmSync(this.folder(key), { recursive: true, force: true });
                for (const k of this.cache.keys()) if (k.startsWith(this.folder(key))) this.cache.delete(k);
            } else {
                l.release();
            }
        }
    }

    // Accepts one change of an agent (hunkKey) or all of them (null).
    async accept(key, agent, hunkKey, current, now = Date.now()) {
        const l = await this.lock(key);
        if (!l) return false;
        try {
            const { s, done } = this.loadFresh(key, now);
            this.syncTo(s, current);
            const a = s.agents.get(agent);
            let ok = false;
            if (a) {
                if (hunkKey) {
                    const h = D.diffLines(D.splitLines(a.base), D.splitLines(current)).find((x) => x.key === hunkKey);
                    if (h) {
                        a.base = D.joinLines(D.acceptHunk(D.splitLines(a.base), D.splitLines(current), h));
                        ok = true;
                    }
                } else {
                    a.base = current;
                    ok = true;
                }
            }
            this.commit(s, done);
            return ok;
        } finally {
            l.release();
        }
    }

    // Works out the file text after rejecting one change of an agent
    // (hunkKey) or all of them (null). Write it to the file, then call
    // rejected() with it.
    async planReject(key, agent, hunkKey, current, now = Date.now()) {
        const l = await this.lock(key);
        if (!l) return null;
        try {
            const { s, done } = this.loadFresh(key, now);
            this.syncTo(s, current);
            this.commit(s, done);
            const a = s.agents.get(agent);
            if (!a) return null;
            let text = a.base;
            if (hunkKey) {
                const h = D.diffLines(D.splitLines(a.base), D.splitLines(current)).find((x) => x.key === hunkKey);
                if (!h) return null;
                text = D.joinLines(D.rejectHunk(D.splitLines(a.base), D.splitLines(current), h));
            }
            return { text, deleteFile: !!a.created && text === '' };
        } finally {
            l.release();
        }
    }

    // After a reject wrote `text` to the file: the agent's base already
    // matches it there, and for every other agent it is someone else's change.
    async rejected(key, agent, text, now = Date.now()) {
        const l = await this.lock(key);
        if (!l) return;
        try {
            const { s, done } = this.loadFresh(key, now);
            if (s.last !== null && s.last !== text) {
                for (const a of s.agents.values()) {
                    if (a.id !== agent) a.base = D.merge3Text(s.last, a.base, text);
                }
            }
            s.last = text;
            this.commit(s, done);
        } finally {
            l.release();
        }
    }
}

module.exports = { StateDir, defaultRoot, agentIdOf, sha1, PRE_EXPIRY_MS, BUSY_MS };
