// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hudctl-'));
process.env.HUDCTL_STATE_DIR = dir;
process.env.HUDCTL_SOCK = path.join(dir, 'ctl.sock');
process.env.HUDCTL_PROXY_SOCK = path.join(dir, 'render.sock');
process.env.HUDCTL_WAZE_STATUS = path.join(dir, 'waze-status.json');
process.env.HUDCTL_CR_CONF = path.join(dir, 'cr', 'cluster-render.local.conf');
process.env.HUDCTL_RESTART_CMD = 'true';
const ctl = require('../native/mgux-hud-ctl/hudctl.js');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('wrapDeg: turning past one end comes round from the other', () => {
    assert.strictEqual(ctl.wrapDeg(0), 0);
    assert.strictEqual(ctl.wrapDeg(180), 180);
    assert.strictEqual(ctl.wrapDeg(190), -170);
    assert.strictEqual(ctl.wrapDeg(-190), 170);
    assert.strictEqual(ctl.wrapDeg(360), 0);
    assert.strictEqual(ctl.wrapDeg(-45), -45);
});

test('adjustRect: rotation keeps turning past 180', () => {
    let r = ctl.normaliseRect('hud', { rot: 175 });
    r = ctl.adjustRect('hud', r, { drot: 15 });
    assert.strictEqual(r.rot, -170);
});

test('normaliseRect: even sizes, inside the canvas, limits on brightness and zoom', () => {
    const r = ctl.normaliseRect('hud', { w: 2001, h: 7, x: -50, y: 999, opacity: 5, zoom: 0 });
    assert.strictEqual(r.w, 800);
    assert.strictEqual(r.h, 20);
    assert.strictEqual(r.x, 0);
    assert.strictEqual(r.y, 460);
    assert.strictEqual(r.opacity, 1);
    assert.strictEqual(r.zoom, 0.3);
});

test('adjustRect: edges move on their own', () => {
    const r0 = ctl.normaliseRect('hud', { x: 100, y: 100, w: 200, h: 100 });
    const r = ctl.adjustRect('hud', r0, { el: 20, eb: 10 });
    assert.deepStrictEqual([r.x, r.y, r.w, r.h], [80, 100, 220, 110]);
    assert.strictEqual(r.custom, true);
});

test('Daemon: a burst of changes is saved once, after it ends', async () => {
    const d = new ctl.Daemon();
    const file = path.join(dir, 'state.json');
    d.save();
    const before = fs.readFileSync(file, 'utf8');
    for (let i = 0; i < 20; i++) {
        d.handle({ cmd: 'adjust', which: 'hud', dx: 2 });
    }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'not written during the burst');
    assert.ok(d.saveTimer, 'a save is pending');
    await new Promise((res) => setTimeout(res, 1200));
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(saved.hud.x, d.state.hud.x);
    assert.strictEqual(d.saveTimer, null);
});

test('focus: kept, nudged, held to 0-1 and carried by centre', () => {
    let r = ctl.normaliseRect('hud', { fx: 0.674, fy: 1.4 });
    assert.deepStrictEqual([r.fx, r.fy], [0.67, 1]);
    r = ctl.adjustRect('hud', r, { dfx: 0.05, dfy: -0.2 });
    assert.deepStrictEqual([r.fx, r.fy], [0.72, 0.8]);
    r = ctl.centredRect('hud', r);
    assert.deepStrictEqual([r.fx, r.fy], [0.72, 0.8]);
    assert.deepStrictEqual([ctl.defaultRect('map').fx, ctl.defaultRect('map').fy], [0.5, 0.5]);
});

test('settings: saved with a backup, read back after a restart, the backup used when the file is bad', () => {
    const file = path.join(dir, 'state.json');
    const d = new ctl.Daemon();
    d.handle({ cmd: 'rect', which: 'hud', x: 300, y: 100, w: 300, h: 132, zoom: 2, fx: 0.67, fy: 0.72 });
    d.save();
    assert.ok(fs.existsSync(`${file}.bak`));
    let l = ctl.loadState();
    assert.strictEqual(l.from, 'saved');
    assert.deepStrictEqual([l.state.hud.x, l.state.hud.zoom, l.state.hud.fx], [300, 2, 0.67]);
    fs.writeFileSync(file, '{"hud":');                 /* a file cut short */
    l = ctl.loadState();
    assert.strictEqual(l.from, 'backup');
    assert.strictEqual(l.state.hud.x, 300);
    assert.strictEqual(new ctl.Daemon().view().loaded.from, 'backup');
});

test('settings: a file that cannot be read is not overwritten with the defaults at start', () => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, 'not json');
    fs.writeFileSync(`${file}.bak`, 'not json either');
    const d = new ctl.Daemon();
    assert.strictEqual(d.loaded.from, 'defaults');
    assert.strictEqual(d.noSavedFiles(), false);
    /* what start() decides: nothing is written */
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'not json');
    fs.unlinkSync(file);
    fs.unlinkSync(`${file}.bak`);
});

test('soft edges: 0.15 on the HUD by default, none on the cluster, held to 0-0.45', () => {
    assert.strictEqual(ctl.defaultRect('hud').fe, 0.15);
    assert.strictEqual(ctl.normaliseRect('hud', {}).fe, 0.15);
    assert.strictEqual(ctl.normaliseRect('map', { fe: 0.3 }).fe, 0);
    assert.strictEqual(ctl.normaliseRect('hud', { fe: 0.9 }).fe, 0.45);
    assert.strictEqual(ctl.adjustRect('hud', ctl.normaliseRect('hud', { fe: 0.2 }), { dfe: -0.05 }).fe, 0.15);
});

/* waze-on-cluster writes its status every second to a file; the helper only reads it */
const STATUS = process.env.HUDCTL_WAZE_STATUS;
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
const writeStatus = (st) => fs.writeFileSync(STATUS, `${JSON.stringify(Object.assign({ ev: 'status' }, st))}\n`);

test('waze: the status file tells a 0.9.0 (hud_state) from an older one and from none', () => {
    const { WazeStatus } = require('../native/mgux-hud-ctl/wazestatus.js');
    let changes = 0;
    const w = new WazeStatus({ file: STATUS, onChange: () => { changes++; } });
    try { fs.unlinkSync(STATUS); } catch (e) { /* none */ }
    w.poll();
    assert.deepStrictEqual([w.native(), w.summary().connected], [false, false]);
    writeStatus({ state: 'showing', target: 'map' });
    w.poll();
    assert.deepStrictEqual([w.native(), w.summary().connected, w.summary().state], [false, true, 'showing']);
    writeStatus({ state: 'showing', cluster: 1, hud: 1, hud_state: 'idle', hud_width_pct: 0 });
    w.poll();
    assert.deepStrictEqual([w.native(), w.summary().hud, w.summary().hudState], [true, 1, 'idle']);
    const n = changes;
    w.poll();
    assert.strictEqual(changes, n, 'no change, no report');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(STATUS, old, old);                  /* waze-on-cluster stopped writing it */
    w.poll();
    assert.strictEqual(w.native(), false);
    assert.strictEqual(w.summary().connected, false);
    fs.unlinkSync(STATUS);
});

test('waze 0.21: status.json unchanged past 15 s stays connected while isAlive() is true, and exposes 0.21.1 fields', () => {
    const { WazeStatus } = require('../native/mgux-hud-ctl/wazestatus.js');
    let alive = true;
    const w = new WazeStatus({ file: STATUS, isAlive: () => alive });
    writeStatus({
        state: 'showing', cluster: 1, hud: 1, hud_state: 'showing',
        hud_width_pct: 60, hud_max_pct: 85, hud_standard_pct: 57,
        hud_x: 10, hud_y: -20, hud_keep_shown: 1, hide_bmw_guidance: 1,
        turn_card: 'top', turn_card_size_pct: 115, carplay_card: 0,
        turn_card_blocked: 'off', bmw_route: 1, hosted: 1
    });
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(STATUS, old, old);
    w.poll();
    const s = w.summary();
    assert.strictEqual(s.connected, true, 'unchanged status.json stays connected while waze-on-cluster is alive');
    assert.strictEqual(s.native, true);
    assert.strictEqual(s.hasTurnCard, true);
    assert.strictEqual(s.turnCard, 'top');
    assert.strictEqual(s.turnCardSizePct, 115);
    assert.strictEqual(s.carplayCard, 0);
    assert.strictEqual(s.turnCardBlocked, 'off');
    assert.strictEqual(s.hudKeepShown, 1);
    assert.strictEqual(s.hideBmwGuidance, 1);
    assert.strictEqual(s.hudMaxPct, 85);
    assert.strictEqual(s.hudStandardPct, 57);
    assert.strictEqual(s.hudX, 10);
    assert.strictEqual(s.hudY, -20);
    assert.strictEqual(s.bmwRoute, true);
    assert.strictEqual(s.hosted, true);
    alive = false;
    w.poll();
    assert.strictEqual(w.summary().connected, false, 'stale file disconnects once waze-on-cluster is gone');
    fs.unlinkSync(STATUS);
});

test('waze: with a 0.9.0 the HUD rect is waze-on-cluster\'s own place until a place is set here', () => {
    const d = new ctl.Daemon();
    d.waze.status = { ev: 'status', hud_state: 'showing', hud: 1, cluster: 0 };
    d.proxy.hudPlace = () => ({ x: 300, y: 120, w: 200, h: 88 });
    assert.deepStrictEqual([d.view().hud.x, d.view().hud.y, d.view().hud.w, d.view().hud.h, d.view().hud.placed], [300, 120, 200, 88, false]);
    /* a look change does not take the place */
    d.handle({ cmd: 'rect', which: 'hud', zoom: 2 });
    assert.strictEqual(d.state.hud.placed, false);
    assert.strictEqual(d.view().hud.x, 300);
    /* a size change starts from waze-on-cluster's place and takes it */
    d.handle({ cmd: 'rect', which: 'hud', w: 240 });
    assert.deepStrictEqual([d.state.hud.placed, d.state.hud.x, d.state.hud.y, d.state.hud.w, d.state.hud.h], [true, 300, 120, 240, 88]);
    assert.strictEqual(d.state.hud.zoom, 2, 'the look is kept');
    /* reset hands it back */
    d.handle({ cmd: 'reset', which: 'hud' });
    assert.strictEqual(d.state.hud.placed, false);
    assert.strictEqual(d.view().hud.x, 300);
    /* adjust: a move takes it, brightness does not */
    d.handle({ cmd: 'adjust', which: 'hud', dop: -0.1 });
    assert.strictEqual(d.state.hud.placed, false);
    d.handle({ cmd: 'adjust', which: 'hud', dx: 10 });
    assert.deepStrictEqual([d.state.hud.placed, d.state.hud.x], [true, 310]);
});

test('waze: an older waze-on-cluster (no hud_state) keeps the HUD rect of its own', () => {
    const d = new ctl.Daemon();
    d.waze.status = { ev: 'status', state: 'showing' };
    d.proxy.hudPlace = () => ({ x: 1, y: 1, w: 1, h: 1 });
    assert.strictEqual(d.layout().native, false);
    assert.strictEqual(d.view().hud.x, d.state.hud.x);
});

test('waze: the mode asks waze-on-cluster 0.9.0 for its feeds in a short visit, again after a restart; "follow" asks nothing', async () => {
    const net = require('net');
    const sock = path.join(dir, 'waze.sock');
    const got = [];
    const srv = net.createServer((c) => {
        c.setEncoding('utf8');
        c.write('{"ev":"status","state":"showing","cluster":1,"hud":0,"hud_state":"off"}\n');
        c.on('data', (d) => d.split('\n').filter(Boolean).forEach((l) => got.push(JSON.parse(l))));
        c.on('error', () => {});
    });
    await new Promise((res) => srv.listen(sock, res));
    const d = new ctl.Daemon();
    d.control.path = sock;
    d.waze.status = { ev: 'status', state: 'showing', cluster: 1, hud: 0, hud_state: 'off' };
    try {
        assert.strictEqual(d.state.mode, 'follow', 'the default leaves it to waze-on-cluster\'s own app');
        d.syncWaze();
        await wait(500);
        assert.deepStrictEqual(got, [], 'follow: nothing is asked');
        d.handle({ cmd: 'set', mode: 'hud' });
        await wait(600);
        assert.deepStrictEqual(got, [{ cmd: 'cluster', on: '0' }, { cmd: 'hud', on: '1' }]);
        /* asked again at the next look only after a while, and only while it is not as asked */
        got.length = 0;
        d.syncWaze();
        await wait(300);
        assert.deepStrictEqual(got, [], 'not twice in a row');
        d.waze.status = { ev: 'status', state: 'showing', cluster: 0, hud: 1, hud_state: 'showing' };
        d.visited = 0;
        d.syncWaze();
        await wait(300);
        assert.deepStrictEqual(got, [], 'it is as asked');
        /* waze-on-cluster restarted: HUD off again, so asked again */
        d.waze.status = { ev: 'status', state: 'idle', cluster: 1, hud: 0, hud_state: 'off' };
        d.visited = 0;
        d.syncWaze();
        await wait(500);
        assert.deepStrictEqual(got, [{ cmd: 'cluster', on: '0' }, { cmd: 'hud', on: '1' }]);
        /* an older waze-on-cluster has no feeds to ask for */
        got.length = 0;
        d.waze.status = { ev: 'status', state: 'showing' };
        d.visited = 0;
        d.syncWaze();
        await wait(300);
        assert.deepStrictEqual(got, []);
    } finally {
        srv.close();
    }
});

test('panelTakeOver: sets panel_take_over_stock in cluster-render\'s local conf, only when it is not already so', () => {
    const conf = process.env.HUDCTL_CR_CONF;
    assert.strictEqual(ctl.setConfKey('', 'panel_take_over_stock', '1'), 'panel_take_over_stock = 1\n');
    assert.strictEqual(ctl.setConfKey('a = 1', 'panel_take_over_stock', '1'), 'a = 1\npanel_take_over_stock = 1\n');
    assert.strictEqual(ctl.setConfKey('x = 2\npanel_take_over_stock=0\ny = 3\n', 'panel_take_over_stock', '1'), 'x = 2\npanel_take_over_stock = 1\ny = 3\n');
    const d = new ctl.Daemon();
    d.handle({ cmd: 'panelTakeOver', on: true });
    assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'panel_take_over_stock = 1\n');
    assert.match(d.note, /restarted/);
    d.handle({ cmd: 'panelTakeOver', on: true });
    assert.match(d.note, /already 1/);
    d.handle({ cmd: 'panelTakeOver', on: 'yes' });         /* not a boolean: nothing */
    assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'panel_take_over_stock = 1\n');
    d.handle({ cmd: 'panelTakeOver', on: false });
    assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'panel_take_over_stock = 0\n');
    /* off when it was never set: no file change, no restart */
    fs.unlinkSync(conf);
    d.handle({ cmd: 'panelTakeOver', on: false });
    assert.ok(!fs.existsSync(conf));
    assert.match(d.note, /already 0/);
});

test('evaOn: the HUD map is hidden while the EVA cluster app says it shows, and comes back when it stops or goes silent', async () => {
    const d = new ctl.Daemon();
    let updates = 0;
    d.proxy.update = () => { updates++; };
    assert.strictEqual(d.layout().hide, null);
    d.handle({ cmd: 'evaOn', on: true });
    assert.deepStrictEqual(d.layout().hide, ['hud']);
    assert.strictEqual(updates, 1);
    d.handle({ cmd: 'evaOn', on: true });                 /* the keep-alive: nothing to redo */
    assert.strictEqual(updates, 1);
    d.handle({ cmd: 'evaOn', on: 'yes' });                /* not a boolean: nothing */
    assert.deepStrictEqual(d.layout().hide, ['hud']);
    d.handle({ cmd: 'evaOn', on: false });
    assert.strictEqual(d.layout().hide, null);
    assert.strictEqual(updates, 2);
    d.handle({ cmd: 'evaOn', on: true });
    d.evaHolds.panel.until = Date.now() - 1;               /* no keep-alive for 30 s */
    assert.strictEqual(d.layout().hide, null);
    clearTimeout(d.evaT);
});

test('panelScene and evaOn hide: the panel gets the map\'s scene so the HUD can stay; the cluster map gives way instead of the HUD', () => {
    const conf = process.env.HUDCTL_CR_CONF;
    try { fs.unlinkSync(conf); } catch (e) { /* none */ }
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.handle({ cmd: 'panelScene', on: false });                 /* never set: nothing to undo */
    assert.ok(!fs.existsSync(conf));
    assert.match(d.note, /already/);
    d.handle({ cmd: 'panelScene', on: true });
    assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'panel_scene_id = 0x010004f1\n');
    assert.match(d.note, /restarted/);
    d.handle({ cmd: 'panelScene', on: true });
    assert.match(d.note, /already/);
    d.handle({ cmd: 'panelScene', on: false });
    assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'panel_scene_id = 0x01000400\n');
    d.handle({ cmd: 'evaOn', on: true, hide: 'map' });
    assert.deepStrictEqual(d.layout().hide, ['map']);
    d.handle({ cmd: 'evaOn', on: true, hide: 'hud' });          /* the setting changed while it shows */
    assert.deepStrictEqual(d.layout().hide, ['hud']);
    d.handle({ cmd: 'evaOn', on: true, hide: 'none' });         /* EVA Comfort: a window for the map, nothing is hidden */
    assert.strictEqual(d.layout().hide, null);
    d.handle({ cmd: 'evaOn', on: false });
    assert.strictEqual(d.layout().hide, null);
    clearTimeout(d.evaT);
});

test('evaOn: the cluster and the EVA HUD each hold their own hide; both can be on', () => {
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.handle({ cmd: 'evaOn', on: true, who: 'panel', hide: 'map' });
    assert.deepStrictEqual(d.layout().hide, ['map']);
    d.handle({ cmd: 'evaOn', on: true, who: 'hud', hide: 'hud' });
    assert.deepStrictEqual(d.layout().hide, ['hud', 'map']);
    d.handle({ cmd: 'evaOn', on: false, who: 'panel' });
    assert.deepStrictEqual(d.layout().hide, ['hud']);
    d.handle({ cmd: 'evaOn', on: false, who: 'hud' });
    assert.strictEqual(d.layout().hide, null);
    clearTimeout(d.evaT);
});

test('evaOn mapRect: the cluster map goes into the rectangle while EVA Comfort shows, and back when it stops; bad rectangles are ignored', () => {
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    assert.strictEqual(d.layout().map, null);                                   /* waze's own place until it is customised */
    d.handle({ cmd: 'evaOn', on: true, hide: 'none', mapRect: { x: 90, y: 216, w: 594, h: 262 } });
    const m = d.layout().map;
    assert.ok(m && m.custom && m.placed);
    assert.deepStrictEqual([m.x, m.y, m.w, m.h, m.zoom, m.rot], [90, 216, 594, 262, 1, 0]);
    assert.strictEqual(d.layout().hide, null);
    d.handle({ cmd: 'evaOn', on: true, hide: 'none', mapRect: { x: 'a', y: 1, w: 5, h: 5 } });   /* not numbers / too small */
    assert.strictEqual(d.layout().map, null);
    d.handle({ cmd: 'evaOn', on: true, hide: 'none', mapRect: { x: 90, y: 216, w: 594, h: 262 } });
    d.handle({ cmd: 'evaOn', on: false });
    assert.strictEqual(d.layout().map, null);
    assert.deepStrictEqual(d.state.map.custom, false);                          /* nothing was saved */
    clearTimeout(d.evaT);
});

test('evaOn mapRect from the EVA HUD goes to the HUD map, from the cluster to the cluster map; each only while it holds', () => {
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    const hud0 = JSON.stringify(d.layout().hud);
    d.handle({ cmd: 'evaOn', who: 'hud', on: true, hide: 'none', mapRect: { x: 258, y: 198, w: 330, h: 146 } });
    const l = d.layout();
    assert.deepStrictEqual([l.hud.x, l.hud.y, l.hud.w, l.hud.h, l.hud.placed], [258, 198, 330, 146, true]);
    assert.strictEqual(l.map, null);
    d.handle({ cmd: 'evaOn', who: 'panel', on: true, hide: 'none', mapRect: { x: 90, y: 216, w: 594, h: 262 } });
    assert.deepStrictEqual([d.layout().map.x, d.layout().hud.x], [90, 258]);
    d.handle({ cmd: 'evaOn', who: 'hud', on: false });
    assert.strictEqual(JSON.stringify(d.layout().hud), hud0);
    assert.strictEqual(d.layout().map.x, 90);
    d.handle({ cmd: 'evaOn', who: 'panel', on: false });
    clearTimeout(d.evaT);
});

test('evaOn panelMap: the rectangle moves to the panel (x 416, y 120) only while the cluster holds it and asked for the panel', () => {
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    assert.strictEqual(d.layout().panelMap, null);
    d.handle({ cmd: 'evaOn', who: 'panel', on: true, hide: 'none', mapRect: { x: 90, y: 216, w: 594, h: 262 } });
    assert.strictEqual(d.layout().panelMap, null, 'not asked for');
    d.handle({ cmd: 'evaOn', who: 'panel', on: true, hide: 'none', panelMap: true, mapRect: { x: 90, y: 216, w: 594, h: 262 } });
    assert.deepStrictEqual(d.layout().panelMap, { x: 506, y: 336, w: 594, h: 262 });
    d.handle({ cmd: 'evaOn', who: 'hud', on: true, hide: 'hud', panelMap: true, mapRect: { x: 10, y: 10, w: 100, h: 50 } });
    assert.deepStrictEqual(d.layout().panelMap, { x: 506, y: 336, w: 594, h: 262 }, 'the HUD\'s hold is not the cluster\'s');
    d.handle({ cmd: 'evaOn', who: 'panel', on: false });
    assert.strictEqual(d.layout().panelMap, null);
    d.handle({ cmd: 'evaOn', who: 'hud', on: false });
    clearTimeout(d.evaT);
});

test('designer while EVA Comfort holds the map: the designer starts from the layout\'s rectangle, its changes are kept for that layout, Centre puts it back', () => {
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.saveSoon = () => {};
    const mapRect = { x: 90, y: 216, w: 594, h: 262 };
    d.handle({ cmd: 'evaOn', who: 'panel', on: true, hide: 'none', layout: 'eva_comfort', panelMap: true, mapRect });
    let v = d.view();
    assert.deepStrictEqual([v.map.x, v.map.y, v.map.w, v.map.h], [90, 216, 594, 262], 'the designer shows the layout\'s rectangle');
    assert.strictEqual(v.eva.map, true);
    d.handle({ cmd: 'adjust', which: 'map', dx: 20, dy: -10 });
    assert.deepStrictEqual([d.state.map.custom, d.state.map.placed], [false, false], 'the display\'s own rectangle is untouched');
    let pm = d.layout().panelMap;
    assert.deepStrictEqual([pm.x, pm.y, pm.w, pm.h], [416 + 110, 120 + 206, 594, 262]);
    d.handle({ cmd: 'rect', which: 'map', zoom: 1.5, opacity: 0.7 });
    pm = d.layout().panelMap;
    assert.deepStrictEqual([pm.zoom, pm.opacity], [1.5, 0.7]);
    assert.match(d.view().note, /EVA/);
    /* EVA goes and comes back: the owner's rectangle is still there; another layout has its own */
    d.handle({ cmd: 'evaOn', who: 'panel', on: false });
    assert.strictEqual(d.layout().panelMap, null);
    d.handle({ cmd: 'evaOn', who: 'panel', on: true, hide: 'none', layout: 'eva_comfort', panelMap: true, mapRect });
    assert.strictEqual(d.layout().panelMap.zoom, 1.5);
    d.handle({ cmd: 'evaOn', who: 'panel', on: true, hide: 'none', layout: 'eva_comfort_wide', panelMap: true, mapRect });
    assert.strictEqual(d.layout().panelMap.zoom, undefined, 'another layout starts from its own');
    d.handle({ cmd: 'evaOn', who: 'panel', on: true, hide: 'none', layout: 'eva_comfort', panelMap: true, mapRect });
    d.handle({ cmd: 'centre', which: 'map' });
    pm = d.layout().panelMap;
    assert.deepStrictEqual([pm.x, pm.y, pm.zoom], [506, 336, undefined]);
    d.handle({ cmd: 'evaOn', who: 'panel', on: false });
    d.handle({ cmd: 'adjust', which: 'map', dx: 10 });
    assert.strictEqual(d.state.map.placed, true, 'without EVA the display\'s own rectangle changes as before');
    clearTimeout(d.evaT);
});

test('designer: dragging the orange focus + of an EVA map window at a zoom of 100 % raises the zoom so that it shows', () => {
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.saveSoon = () => {};
    d.handle({ cmd: 'evaOn', who: 'hud', on: true, hide: 'none', layout: 'eva_hud_comfort', mapRect: { x: 242, y: 200, w: 350, h: 154 } });
    d.handle({ cmd: 'rect', which: 'hud', fx: 0.7, fy: 0.6 });
    let h = d.layout().hud;
    assert.deepStrictEqual([h.fx, h.fy, h.zoom], [0.7, 0.6, 1.3]);
    assert.match(d.view().note, /zoom/);
    d.handle({ cmd: 'rect', which: 'hud', zoom: 2 });
    d.handle({ cmd: 'rect', which: 'hud', fx: 0.2 });
    h = d.layout().hud;
    assert.deepStrictEqual([h.fx, h.zoom], [0.2, 2], 'above 100 % the zoom is left alone');
    clearTimeout(d.evaT);
});

test('hudCard: defaults, cmd card adjustments, centre, reset, and persistence across restarts', () => {
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    assert.strictEqual(d.state.hudCard.mode, 'with_map');
    assert.strictEqual(d.state.hudCard.placed, false);
    assert.strictEqual(d.state.hudCard.blackBg, true);
    assert.strictEqual(d.state.hudCard.opacity, 1);

    d.handle({ cmd: 'card', mode: 'always', x: 120, y: 80, scale: 1.25, opacity: 0.8, blackBg: false });
    assert.deepStrictEqual(
        [d.state.hudCard.mode, d.state.hudCard.placed, d.state.hudCard.x, d.state.hudCard.y, d.state.hudCard.scale, d.state.hudCard.opacity, d.state.hudCard.blackBg],
        ['always', true, 120, 80, 1.25, 0.8, false]
    );
    const l = d.layout();
    assert.strictEqual(l.hudCard.on, true);
    assert.strictEqual(l.hudCard.alone, true);
    assert.strictEqual(l.hudCard.blackBg, false);
    assert.strictEqual(l.hudCard.scale, 1.25);

    d.save();
    const reloaded = ctl.loadState();
    assert.strictEqual(reloaded.state.hudCard.mode, 'always');
    assert.strictEqual(reloaded.state.hudCard.x, 120);
    assert.strictEqual(reloaded.state.hudCard.blackBg, false);

    /* centre hands position back to auto-following HUD map while keeping mode/scale/opacity/blackBg */
    d.handle({ cmd: 'centre', which: 'card' });
    assert.strictEqual(d.state.hudCard.placed, false);
    assert.strictEqual(d.state.hudCard.mode, 'always');
    assert.strictEqual(d.state.hudCard.scale, 1.25);

    /* reset restores defaults */
    d.handle({ cmd: 'reset', which: 'card' });
    assert.strictEqual(d.state.hudCard.mode, 'with_map');
    assert.strictEqual(d.state.hudCard.blackBg, true);
    assert.strictEqual(d.state.hudCard.placed, false);
});

test('waze 0.21: mode hud with HUD turn card on keeps cluster=1 virtually parked in waze-on-cluster; turning card off reverts to cluster=0', async () => {
    const net = require('net');
    const sock = path.join(dir, 'waze21.sock');
    const got = [];
    const srv = net.createServer((c) => {
        c.setEncoding('utf8');
        c.write('{"ev":"status","state":"showing","cluster":1,"hud":0,"hud_state":"off","turn_card":"top"}\n');
        c.on('data', (chunk) => chunk.split('\n').filter(Boolean).forEach((l) => got.push(JSON.parse(l))));
        c.on('error', () => {});
    });
    await new Promise((res) => srv.listen(sock, res));
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.saveSoon = () => {};
    d.control.path = sock;
    d.waze.status = { ev: 'status', state: 'showing', cluster: 0, hud: 1, hud_state: 'showing', turn_card: 'top', turn_card_size_pct: 100 };
    try {
        d.handle({ cmd: 'set', mode: 'hud' });
        await wait(500);
        assert.strictEqual(d.layout().virtualMap, true, 'cluster feed is virtually parked to feed turn card to HUD');
        assert.strictEqual(d.view().virtualMap, true);
        assert.deepStrictEqual(got, [{ cmd: 'cluster', on: '1' }], 'asks waze for cluster=1 so it renders turn card');

        /* turning HUD card off stops virtualMap and asks cluster=0 */
        got.length = 0;
        d.visited = 0;
        d.waze.status = Object.assign({}, d.waze.status, { cluster: 1 });
        d.handle({ cmd: 'card', mode: 'off' });
        await wait(500);
        assert.strictEqual(d.layout().virtualMap, false);
        assert.deepStrictEqual(got, [{ cmd: 'cluster', on: '0' }]);

        /* waze-on-cluster 0.21.1 commands forwarded via cmd: waze */
        got.length = 0;
        d.handle({ cmd: 'waze', hud_keep_shown: 1, hide_bmw_guidance: 0, turn_card: 'bottom', turn_card_size: 120, example: true });
        await wait(500);
        assert.deepStrictEqual(got, [
            { cmd: 'hud', hud_keep_shown: '1' },
            { cmd: 'guide', hide: 0 },
            { cmd: 'turn_card', mode: 'bottom' },
            { cmd: 'turn_card_size', pct: 120 },
            { cmd: 'maneuver', kind: 'left', distance: '200 m', road: 'Le Loi', if_idle: 1 }
        ]);
    } finally {
        srv.close();
    }
});

test('hudctl: dynamic HUD target size (F-series 480x240) updates canvas dimensions in view()', () => {
    const d = new ctl.Daemon();
    d.proxy.hudSize = { w: 480, h: 240 };
    const v = d.view();
    assert.deepStrictEqual([v.hud.canvasW, v.hud.canvasH], [480, 240]);
    assert.deepStrictEqual([v.hudCard.canvasW, v.hudCard.canvasH], [480, 240]);
    assert.ok(v.hudCard.w <= 480 && v.hudCard.h <= 240);
});

test('hudCard: explicit width and height resize independently, persist across restarts, and scale returns to proportional sizing', () => {
    fs.rmSync(path.join(dir, 'state'), { recursive: true, force: true });
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.saveSoon = () => {};
    assert.deepStrictEqual([d.state.hudCard.w, d.state.hudCard.h], [null, null]);
    assert.deepStrictEqual([d.view().hudCard.w, d.view().hudCard.h], [324, 50]);

    /* resizing width keeps current height steady without pinning placed */
    d.handle({ cmd: 'card', w: 420 });
    assert.deepStrictEqual([d.state.hudCard.w, d.state.hudCard.h], [420, 50]);
    assert.strictEqual(d.state.hudCard.placed, false);
    assert.deepStrictEqual([d.view().hudCard.w, d.view().hudCard.h], [420, 50]);
    assert.deepStrictEqual([d.layout().hudCard.w, d.layout().hudCard.h], [420, 50]);

    /* resizing height independently */
    d.handle({ cmd: 'card', h: 84, x: 120, y: 40 });
    assert.deepStrictEqual([d.state.hudCard.w, d.state.hudCard.h, d.state.hudCard.x, d.state.hudCard.y], [420, 84, 120, 40]);
    assert.strictEqual(d.state.hudCard.placed, true);

    /* survives restart */
    d.save();
    const d2 = new ctl.Daemon();
    assert.deepStrictEqual([d2.state.hudCard.w, d2.state.hudCard.h], [420, 84]);
    assert.deepStrictEqual([d2.view().hudCard.w, d2.view().hudCard.h], [420, 84]);

    /* centre restores auto-placement while preserving custom w/h */
    d.handle({ cmd: 'centre', which: 'card' });
    assert.strictEqual(d.state.hudCard.placed, false);
    assert.deepStrictEqual([d.state.hudCard.w, d.state.hudCard.h], [420, 84]);

    /* changing proportional scale clears explicit w/h */
    d.handle({ cmd: 'card', scale: 1.1 });
    assert.deepStrictEqual([d.state.hudCard.w, d.state.hudCard.h], [null, null]);
    assert.deepStrictEqual([d.view().hudCard.w, d.view().hudCard.h], [396, 62]);
});

test('hudCard: bgColor and fgColor persist across restarts, sync with legacy blackBg, and reset to defaults', () => {
    fs.rmSync(path.join(dir, 'state'), { recursive: true, force: true });
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.saveSoon = () => {};
    assert.deepStrictEqual([d.state.hudCard.bgColor, d.state.hudCard.fgColor, d.state.hudCard.blackBg], ['black', 'white', true]);

    d.handle({ cmd: 'card', bgColor: 'navy', fgColor: 'amber' });
    assert.deepStrictEqual([d.state.hudCard.bgColor, d.state.hudCard.fgColor, d.state.hudCard.blackBg], ['navy', 'amber', false]);
    assert.deepStrictEqual([d.view().hudCard.bgColor, d.view().hudCard.fgColor], ['navy', 'amber']);
    assert.deepStrictEqual([d.layout().hudCard.bgColor, d.layout().hudCard.fgColor], ['navy', 'amber']);

    /* invalid colors ignored */
    d.handle({ cmd: 'card', bgColor: 'rainbow', fgColor: 'neon_pink' });
    assert.deepStrictEqual([d.state.hudCard.bgColor, d.state.hudCard.fgColor], ['navy', 'amber']);

    /* survives restart */
    d.save();
    const d2 = new ctl.Daemon();
    assert.deepStrictEqual([d2.state.hudCard.bgColor, d2.state.hudCard.fgColor, d2.state.hudCard.blackBg], ['navy', 'amber', false]);

    /* legacy blackBg toggle still maps to black/slate */
    d.handle({ cmd: 'card', blackBg: true });
    assert.deepStrictEqual([d.state.hudCard.bgColor, d.state.hudCard.blackBg], ['black', true]);
    d.handle({ cmd: 'card', blackBg: false });
    assert.deepStrictEqual([d.state.hudCard.bgColor, d.state.hudCard.blackBg], ['slate', false]);

    /* reset restores black/white */
    d.handle({ cmd: 'reset', which: 'card' });
    assert.deepStrictEqual([d.state.hudCard.bgColor, d.state.hudCard.fgColor, d.state.hudCard.blackBg], ['black', 'white', true]);
});

test('hudCard: showTime toggles cleanly, persists across restarts, propagates to layout/view, and resets to true', () => {
    fs.rmSync(path.join(dir, 'state'), { recursive: true, force: true });
    const d = new ctl.Daemon();
    d.proxy.update = () => {};
    d.saveSoon = () => {};
    assert.strictEqual(d.state.hudCard.showTime, true);
    assert.strictEqual(d.view().hudCard.showTime, true);
    assert.strictEqual(d.layout().hudCard.showTime, true);

    d.handle({ cmd: 'card', showTime: false });
    assert.strictEqual(d.state.hudCard.showTime, false);
    assert.strictEqual(d.view().hudCard.showTime, false);
    assert.strictEqual(d.layout().hudCard.showTime, false);

    d.save();
    const d2 = new ctl.Daemon();
    assert.strictEqual(d2.state.hudCard.showTime, false);
    assert.strictEqual(d2.view().hudCard.showTime, false);

    d.handle({ cmd: 'card', showTime: true });
    assert.strictEqual(d.state.hudCard.showTime, true);
    d.handle({ cmd: 'card', showTime: false });
    d.handle({ cmd: 'reset', which: 'card' });
    assert.strictEqual(d.state.hudCard.showTime, true);
});


