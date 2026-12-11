'use strict';

// Starts a separate, headless Cursor (own profile, own extensions folder,
// nothing on screen) with the extension under test, runs suite.js inside it,
// and, with SHOT_DISPLAY=:99 (a private Xvfb) and XDOTOOL set, takes the
// screenshots the suite asks for. Cursor builds refuse --remote-debugging-port,
// so screenshots come from the X display; without SHOT_DISPLAY it runs headless.
//
// Usage: node test/e2e/run.js [output dir]
// EDITOR_BIN picks the editor binary (default: /usr/share/cursor/cursor).

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.resolve(__dirname, '..', '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'claude-review-e2e'));
// The editor to drive: Cursor by default; a VS Code binary should work too.
const EDITOR = process.env.EDITOR_BIN || process.env.CURSOR_BIN || '/usr/share/cursor/cursor';
const TIMEOUT_MS = 240000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function prepare() {
    fs.rmSync(OUT, { recursive: true, force: true });
    for (const d of ['ud/User', 'ext', 'state', 'e2e', 'ws/src', 'shots']) {
        fs.mkdirSync(path.join(OUT, d), { recursive: true });
    }
    // Fresh copies, so the edits the suite simulates always apply.
    for (const f of fs.readdirSync(FIXTURES)) {
        fs.copyFileSync(path.join(FIXTURES, f), path.join(OUT, 'ws', 'src', f));
    }
    fs.writeFileSync(path.join(OUT, 'ud', 'User', 'settings.json'), JSON.stringify({
        'diffEditor.renderSideBySide': false,
        'workbench.colorTheme': 'Default Light+',
        'workbench.startupEditor': 'none',
        'workbench.tips.enabled': false,
        'security.workspace.trust.enabled': false,
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
        'extensions.autoCheckUpdates': false,
        'extensions.autoUpdate': false,
        'window.zoomLevel': 0,
        'window.titleBarStyle': 'custom',
        'git.enabled': false,
        'window.newWindowDimensions': 'maximized',
        'comments.openView': 'never',
        'diffEditor.codeLens': true,
    }, null, 2));
}

// No window manager on the private display: hide the login window that a
// fresh profile opens, and make the workbench fill the screen.
function arrangeWindows(display) {
    const bin = process.env.XDOTOOL;
    if (!bin) return;
    const env = { ...process.env, DISPLAY: display };
    const run = (...a) => {
        try {
            return execFileSync(bin, a, { env }).toString().trim();
        } catch {
            return '';
        }
    };
    const ids = run('search', '--onlyvisible', '--name', '.').split('\n').filter(Boolean);
    for (const id of ids) {
        const name = run('getwindowname', id);
        if (/Extension Development Host/.test(name)) {
            run('windowmove', id, '0', '0');
            run('windowsize', id, '1500', '950');
        } else if (name) {
            run('windowunmap', id);
        }
    }
}

async function main() {
    prepare();
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
        if (k.startsWith('VSCODE_') || k.startsWith('ELECTRON_') || k === 'CLAUDECODE') delete env[k];
    }
    delete env.DISPLAY; // never draw on the user's screen
    delete env.WAYLAND_DISPLAY;
    Object.assign(env, {
        CLAUDE_REVIEW_STATE_DIR: path.join(OUT, 'state'),
        CLAUDE_REVIEW_E2E_DIR: path.join(OUT, 'e2e'),
        CLAUDE_REVIEW_E2E_WS: path.join(OUT, 'ws'),
    });

    const shotDisplay = process.env.SHOT_DISPLAY; // e.g. :99 from a private Xvfb
    if (shotDisplay) env.DISPLAY = shotDisplay;
    const args = [
        ...(shotDisplay ? [] : ['--ozone-platform=headless']),
        '--disable-gpu',
        `--user-data-dir=${path.join(OUT, 'ud')}`,
        `--extensions-dir=${path.join(OUT, 'ext')}`,
        `--extensionDevelopmentPath=${EXT}`,
        `--extensionTestsPath=${path.join(EXT, 'test', 'e2e', 'suite.js')}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--skip-onboarding',
        '--new-window',
        path.join(OUT, 'ws'),
    ];
    const log = fs.openSync(path.join(OUT, 'editor.log'), 'w');
    const child = spawn(EDITOR, args, { env, stdio: ['ignore', log, log] });
    let exited = false;
    child.on('exit', (code) => {
        exited = true;
        console.log(`editor exited with code ${code}`);
    });

    const e2e = path.join(OUT, 'e2e');
    const t0 = Date.now();
    while (!exited && !fs.existsSync(path.join(e2e, 'results.json')) && Date.now() - t0 < TIMEOUT_MS) {
        for (const f of fs.readdirSync(e2e)) {
            const m = /^shot-(.+)\.req$/.exec(f);
            if (!m || fs.existsSync(path.join(e2e, `shot-${m[1]}.done`))) continue;
            if (shotDisplay) {
                const file = path.join(OUT, 'shots', `${m[1]}.png`);
                try {
                    arrangeWindows(shotDisplay);
                    await sleep(800);
                    execFileSync('import', ['-display', shotDisplay, '-window', 'root', file]);
                    console.log('screenshot', file);
                } catch (err) {
                    console.log('screenshot failed', m[1], err.message);
                }
            }
            fs.writeFileSync(path.join(e2e, `shot-${m[1]}.done`), '');
        }
        await sleep(200);
    }

    const resultsFile = path.join(e2e, 'results.json');
    if (fs.existsSync(resultsFile)) {
        const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
        let failed = 0;
        for (const r of results) {
            if (!r.ok) failed++;
            console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail && !r.ok ? '  -> ' + r.detail : ''}`);
        }
        console.log(`${results.length - failed}/${results.length} checks passed`);
        process.exitCode = failed ? 1 : 0;
    } else {
        console.log(`no results.json: the suite did not finish (see ${path.join(OUT, 'editor.log')})`);
        process.exitCode = 2;
    }
    await sleep(3000);
    if (!exited) child.kill('SIGTERM');
}

main().catch((err) => {
    console.error(err);
    process.exit(3);
});
