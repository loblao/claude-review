'use strict';

// Names for agents. Claude Code writes the session title into the session
// transcript (a JSON line per entry): "custom-title" when you rename the
// session, "ai-title" otherwise. The latest one wins; a custom title beats an
// automatic one.

const fs = require('fs');
const path = require('path');

const TAIL_BYTES = 1 << 20;
const RECHECK_MS = 20000;

function readTitle(transcript) {
    let fd;
    try {
        fd = fs.openSync(transcript, 'r');
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, TAIL_BYTES);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        const lines = buf.toString('utf8').split('\n');
        let auto = null;
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            if (!line.includes('itle"') && !line.includes('"summary"')) continue;
            let d;
            try {
                d = JSON.parse(line);
            } catch {
                continue; // the first line of the window may be cut
            }
            if (d.type === 'custom-title' && (d.customTitle || d.title)) return String(d.customTitle || d.title);
            if (!auto && d.type === 'ai-title' && d.aiTitle) auto = String(d.aiTitle);
            if (!auto && d.type === 'summary' && d.summary) auto = String(d.summary);
        }
        return auto;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

class AgentNames {
    constructor() {
        this.titles = new Map(); // transcript -> { at, title }
    }

    title(transcript, now = Date.now()) {
        if (!transcript) return null;
        const c = this.titles.get(transcript);
        if (c && now - c.at < RECHECK_MS) return c.title;
        const title = readTitle(transcript);
        this.titles.set(transcript, { at: now, title });
        return title;
    }

    // { label, detail } for an agent from state.js.
    describe(a, now = Date.now()) {
        const short = String(a.session || 'unknown').slice(0, 8);
        const session = this.title(a.transcript, now) || `Claude session ${short}`;
        const label = a.agentId ? `${a.agentType || 'Subagent'} · ${session}` : session;
        const where = a.cwd ? path.basename(a.cwd) : '';
        return { label, detail: [where, short].filter(Boolean).join(' · ') };
    }
}

module.exports = { AgentNames, readTitle };
