// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { HudClient } = require('../designer/app/hudclient.js');

test('designer: changes in the demo are not queued for a later connection', () => {
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    c.rect('hud', { x: 10, y: 20 });
    assert.strictEqual(c.state().hud.x, 10);
    assert.deepStrictEqual(c.pend, { hud: null, map: null });
    assert.strictEqual(c.sendTimer, null);
});

test('designer: dragging the orange focus mark sets fx/fy inside the map rectangle', () => {
    const { Designer, rectOnPage, focusOnPage } = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new Designer(c);
    const p = rectOnPage('hud', c.state().hud);
    const f = focusOnPage(p, c.state().hud);
    d.touch(1, f.x, f.y);
    assert.strictEqual(d.drag.hit.type, 'focus');
    d.touch(2, p.x + p.w * 0.7, p.y + p.h * 0.75);
    d.touch(3, p.x + p.w * 0.7, p.y + p.h * 0.75);
    assert.deepStrictEqual([c.state().hud.fx, c.state().hud.fy], [0.7, 0.75]);
    d.touch(1, p.x + p.w * 0.7, p.y + p.h * 0.75);
    d.touch(2, p.x + p.w * 3, p.y - 500);
    assert.deepStrictEqual([c.state().hud.fx, c.state().hud.fy], [1, 0], 'held to the rectangle');
});

function listRig() {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const modes = [];
    c.setMode = (m) => { modes.push(m); c.demo.mode = m; };
    const d = new D.Designer(c);
    const at = (key) => {
        const r = d.rows().find((x) => x.id === key);
        d.scroll = Math.max(0, Math.min(d.maxScroll(), r.top - 40));    /* scrolled to it, as on the car */
        return { r, y: d.rowY(r), b: D.bar(D.LIST.x, d.rowY(r), D.LIST.w) };
    };
    const tap = (x, y) => { d.touch(1, x, y); d.touch(3, x, y); };
    return { D, c, d, at, tap, modes };
}

test('designer list: + and − step a setting, the row lights up', () => {
    const { c, d, at, tap } = listRig();
    const before = c.state().hud.opacity;
    const s = at('bright');
    tap(s.b.minus.x + 20, s.b.cy);
    assert.strictEqual(c.state().hud.opacity, Math.round((before - 0.05) * 100) / 100);
    assert.strictEqual(d.rows()[d.selected].id, 'bright');
    tap(s.b.plus.x + 20, s.b.cy);
    tap(s.b.plus.x + 20, s.b.cy);
    assert.strictEqual(c.state().hud.opacity, 1, 'held to 100 %');
});

test('designer list: dragging along a bar sets the value; Độ cao up is a smaller y', () => {
    const { c, d, at } = listRig();
    d.scroll = d.rows().find((x) => x.id === 'zoom').top - 100;     /* scrolled to it, as on the car */
    const z = at('zoom');
    d.touch(1, z.b.trackX + z.b.trackW, z.b.cy);
    d.touch(3, z.b.trackX + z.b.trackW, z.b.cy);
    assert.strictEqual(c.state().hud.zoom, 3);
    d.scroll = 0;
    const h = at('height');
    const y0 = c.state().hud.y;
    d.touch(1, h.b.plus.x + 20, h.b.cy);
    d.touch(3, h.b.plus.x + 20, h.b.cy);
    assert.strictEqual(c.state().hud.y, y0 - 4);
});

test('designer list: a finger moving up scrolls the list and taps nothing', () => {
    const { d, modes, at } = listRig();
    const m = at('mode');
    d.touch(1, 300, m.y + 30);
    d.touch(2, 300, m.y + 30 - 200);
    d.touch(3, 300, m.y + 30 - 200);
    assert.ok(d.scroll > 0 && d.scroll <= d.maxScroll());
    assert.deepStrictEqual(modes, []);
});

test('designer list: a tap on Hiện bản đồ trên goes Đồng hồ -> HUD -> Cả hai; Đang chỉnh switches the display', () => {
    const { d, modes, at, tap } = listRig();
    const m = at('mode');
    tap(300, m.y + 30);
    tap(300, m.y + 30);
    assert.deepStrictEqual(modes, ['both', 'map']);
    const w = at('which');
    tap(300, w.y + 30);
    assert.strictEqual(d.which, 'map');
});

test('viet: letters are split into a base and its marks', () => {
    const V = require('../designer/app/viet.js');
    assert.deepStrictEqual(V.split('ộ'), { base: 'o', marks: ['circ', 'dot'], upper: false });
    assert.deepStrictEqual(V.split('Đ'), { base: 'D', marks: ['bar'], upper: true });
    assert.deepStrictEqual(V.split('ư'), { base: 'u', marks: ['horn'], upper: false });
    assert.deepStrictEqual(V.split('Ẳ'), { base: 'A', marks: ['breve', 'hook'], upper: true });
    assert.deepStrictEqual(V.runs('Độ sáng').map((r) => r.text), ['D', 'o', ' s', 'a', 'ng']);
});

test('designer: width and height rows keep the middle; the + places the focus, the map drags to move', () => {
    const { D, c, d, at } = listRig();
    const r0 = Object.assign({}, c.state().hud);
    d.scroll = d.rows().find((x) => x.id === 'width').top - 60;
    const w = at('width');
    d.touch(1, w.b.plus.x + 20, w.b.cy);
    d.touch(3, w.b.plus.x + 20, w.b.cy);
    let r = c.state().hud;
    assert.strictEqual(r.w, r0.w + 4);
    assert.strictEqual(r.x + r.w / 2, r0.x + r0.w / 2, 'the middle stays');
    assert.strictEqual(r.h, r0.h, 'height untouched');
    const t = at('tall');
    d.touch(1, t.b.minus.x + 20, t.b.cy);
    d.touch(3, t.b.minus.x + 20, t.b.cy);
    assert.strictEqual(c.state().hud.h, r0.h - 4);
    // the preview: the orange + moves the focus only; a drag elsewhere on the map moves the map, its size kept
    const b = D.previewBox('hud');
    r = Object.assign({}, c.state().hud);
    const p = D.rectOnPage('hud', r), f = D.focusOnPage(p, r);
    d.touch(1, f.x, f.y);
    d.touch(2, p.x + 2, p.y + 2);
    d.touch(3, p.x + 2, p.y + 2);
    let after = c.state().hud;
    assert.deepStrictEqual([after.x, after.y, after.w, after.h], [r.x, r.y, r.w, r.h], 'the + does not move the map');
    assert.ok(after.fx < 0.05 && after.fy < 0.05);
    const gx = p.x + p.w - 6, gy = p.y + p.h - 6;      /* a corner of the map, away from the + */
    d.touch(1, gx, gy);
    d.touch(2, gx - 10 * b.s, gy - 20 * b.s);
    d.touch(3, gx - 10 * b.s, gy - 20 * b.s);
    after = c.state().hud;
    assert.deepStrictEqual([after.x, after.y, after.w, after.h], [r.x - 10, r.y - 20, r.w, r.h]);
    // outside the map: nothing
    d.touch(1, b.x + 2, b.y + b.h - 2);
    assert.strictEqual(d.drag, null);
});

test('designer list: + on any setting changes that setting only; every other row keeps its value', () => {
    const D = require('../designer/app/designer.js');
    const defs = D.sliders('hud');
    defs.forEach((def) => {
        const { c, at, tap } = listRig();
        /* a map away from the display's edges, so no step is held back by an edge */
        Object.assign(c.demo.hud, { x: 300, y: 150, w: 200, h: 120, opacity: 0.5, zoom: 1.5, rot: 0, fx: 0.5, fy: 0.5 });
        const before = defs.map((d) => d.get(c.state().hud));
        const { b } = at(def.key);
        tap(b.plus.x + 20, b.cy);
        const after = defs.map((d) => d.get(c.state().hud));
        defs.forEach((d, i) => {
            if (d.key === def.key) {
                assert.notStrictEqual(after[i], before[i], `${def.key} changes`);
            } else {
                assert.ok(Math.abs(after[i] - before[i]) < 1e-9, `${def.key} + left ${d.key} as it was (${before[i]} -> ${after[i]})`);
            }
        });
    });
});

test('designer knob: turn moves the red row and scrolls to it; press, turn and press change a setting; push left ends', () => {
    const { c, d } = listRig();
    const rows = d.rows();
    d.selected = 0;
    assert.strictEqual(d.knob({ turn: rows.length + 5 }), true);
    assert.strictEqual(d.selected, rows.length - 1, 'held to the last row');
    assert.strictEqual(d.scroll, d.maxScroll(), 'scrolled to it');
    d.knob({ turn: -100 });
    assert.strictEqual(d.selected, 0);
    assert.strictEqual(d.scroll, 0);
    const bi = rows.findIndex((r) => r.id === 'bright');
    d.knob({ turn: bi });
    const before = c.state().hud.opacity;
    d.knob({ press: true });
    assert.strictEqual(d.editing, true);
    d.knob({ turn: -2 });
    assert.strictEqual(c.state().hud.opacity, Math.round((before - 0.1) * 100) / 100);
    assert.strictEqual(d.selected, bi, 'turning while changing keeps the row');
    assert.strictEqual(d.knob({ tilt: 'W' }), true, 'push left ends the change');
    assert.strictEqual(d.editing, false);
    assert.strictEqual(d.knob({ tilt: 'W' }), false, 'push left again is the kit\'s (leave the app)');
});

test('designer knob: a press on a choice or a command runs it', () => {
    const { d, modes } = listRig();
    const rows = d.rows();
    d.select(rows.findIndex((r) => r.id === 'mode'));
    d.knob({ press: true });
    assert.deepStrictEqual(modes, ['both']);
    d.select(rows.findIndex((r) => r.id === 'which'));
    d.knob({ press: true });
    assert.strictEqual(d.which, 'map');
    assert.strictEqual(d.editing, false);
});

test('designer: the map line says what waze-on-cluster and the service report', () => {
    const { statusLine } = require('../designer/app/designer.js');
    const w = (o) => Object.assign({ connected: true, native: true, state: 'showing', hudState: 'showing', cluster: 1, hud: 1 }, o);
    assert.deepStrictEqual(statusLine({ live: true, connections: 2, waze: w() }), { text: 'Bản đồ: đồng hồ đang hiện, HUD đang hiện', warn: false });
    assert.deepStrictEqual(statusLine({ live: true, connections: 1, waze: w({ cluster: 0 }) }), { text: 'Bản đồ: đồng hồ tắt, HUD đang hiện', warn: false });
    assert.strictEqual(statusLine({ live: true, connections: 1, waze: w({ hud: 0 }) }).text, 'Bản đồ: đồng hồ đang hiện, HUD tắt (chọn ở Hiện bản đồ trên)');
    assert.ok(statusLine({ live: true, connections: 1, waze: w({ hud: 0, cluster: 0 }) }).text.includes('HUD tắt'));
    assert.strictEqual(statusLine({ live: true, connections: 0, waze: w() }).warn, true);
    assert.ok(statusLine({ live: true, connections: 0, waze: w() }).text.includes('khởi động lại head unit'));
    assert.ok(statusLine({ live: true, connections: 1, waze: w({ hudState: 'disabled' }) }).text.includes('guard-reset'));
    assert.strictEqual(statusLine({ live: true, connections: 1, waze: w({ hudState: 'disabled' }) }).warn, true);
    assert.strictEqual(statusLine({ live: true, connections: 1, waze: w({ state: 'frozen' }) }).warn, true);
    assert.ok(statusLine({ live: true, connections: 1, waze: w({ native: false }) }).text.includes('0.9.0'));
    assert.ok(statusLine({ live: true, connections: 1, waze: null }).text.includes('chưa thấy waze-on-cluster'));
    assert.deepStrictEqual(statusLine({ live: false, waze: null }), { text: 'Bản đồ: chưa có dịch vụ nền', warn: true });
});

test('designer: Hiện bản đồ trên has "Theo app waze-on-cluster" with a 0.9.0 and cycles through the others', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const sent = [];
    const d = new D.Designer(c);
    c.setMode = (m) => { sent.push(m); c.demo.mode = m; };
    assert.strictEqual(d.rows()[0].id, 'mode');
    const tapMode = () => { d.touch(1, 300, d.rowY(d.rows()[0]) + 30); d.touch(3, 300, d.rowY(d.rows()[0]) + 30); };
    c.demo.mode = 'hud';
    tapMode(); tapMode();                                  /* an older waze-on-cluster: HUD -> both -> cluster */
    assert.deepStrictEqual(sent, ['both', 'map']);
    sent.length = 0;
    c.connected = () => true;
    c.hs = { mode: 'follow', hud: { x: 300, y: 120, w: 200, h: 88, placed: false, canvasW: 800, canvasH: 480 }, map: c.demo.map,
        waze: { connected: true, native: true, cluster: 1, hud: 0 } };
    assert.strictEqual(d.native(), true);
    tapMode();                                             /* with a 0.9.0: follow -> cluster */
    assert.deepStrictEqual(sent, ['map']);
    c.hs.mode = 'both';
    tapMode();                                             /* both -> back to its own app's choice */
    assert.strictEqual(sent[1], 'follow');
    d.selected = 99;
    const texts = [];
    d.draw({ fillRect() {}, clip() {}, noclip() {}, roundRect() {}, strokeRoundRect() {}, line() {}, polyline() {}, quad() {}, circle() {},
        text(t) { texts.push(t); return 10; }, textWidth() { return 10; } });
    assert.ok(d.selected < d.rows().length, 'the lit row is held to the rows there are');
    assert.ok(texts.join('').includes('theo waze'), 'the HUD map place is shown as waze-on-cluster\'s until set here');
});

test('designer preview: the map is its rectangle zoomed and turned about the same pivot the proxy sends', () => {
    const D = require('../designer/app/designer.js');
    const { pivot } = require('../native/mgux-hud-ctl/renderproxy.js');
    const p = { x: 100, y: 50, w: 200, h: 100 };
    [[1, 0.5], [2, 0.5], [2.05, 0.67], [1.2, 0.95], [3, 0.05], [0.5, 0.3]].forEach(([z, f]) => {
        assert.strictEqual(D.pivotOf(z, f), pivot(z, f), `the pivot for zoom ${z}, focus ${f}`);
    });
    /* zoom 1: the rectangle itself */
    let q = D.layerQuad(p, { zoom: 1, rot: 0, fx: 0.5, fy: 0.5 });
    assert.deepStrictEqual(q.corners.map((c) => c.map((v) => Math.round(v) + 0)), [[100, 50], [300, 50], [300, 150], [100, 150]]);
    /* zoom 2 about the middle: twice as big, reaching past the rectangle on every side */
    q = D.layerQuad(p, { zoom: 2, rot: 0, fx: 0.5, fy: 0.5 });
    assert.deepStrictEqual(q.corners.map((c) => c.map((v) => Math.round(v) + 0)), [[0, 0], [400, 0], [400, 200], [0, 200]]);
    /* the focus shows in the middle of the rectangle */
    q = D.layerQuad(p, { zoom: 2, rot: 0, fx: 0.75, fy: 0.5 });
    const f = q.to(p.x + 0.75 * p.w, p.y + 0.5 * p.h);
    assert.deepStrictEqual(f.map((v) => Math.round(v) + 0), [200, 100]);
    /* a quarter turn about the pivot */
    q = D.layerQuad(p, { zoom: 1, rot: 90, fx: 0.5, fy: 0.5 });
    assert.deepStrictEqual(q.corners.map((c) => c.map((v) => Math.round(v) + 0)), [[250, 0], [250, 200], [150, 200], [150, 0]]);
});

test('hudclient: card() updates locally, does not queue in demo, debounces cmd:card when connected, and wazeCmd() sends cmd:waze', async () => {
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    assert.strictEqual(c.state().hudCard.mode, 'with_map');
    assert.strictEqual(c.state().hudCard.blackBg, true);
    /* demo mode: updates local state without queueing */
    c.card({ mode: 'always', scale: 1.2, opacity: 0.8 });
    assert.strictEqual(c.state().hudCard.mode, 'always');
    assert.strictEqual(c.state().hudCard.scale, 1.2);
    assert.strictEqual(c.state().hudCard.opacity, 0.8);
    assert.deepStrictEqual(c.pend, { hud: null, map: null });
    assert.strictEqual(c.sendTimer, null);

    /* connected mode: bursts merge into one cmd:card send, wazeCmd sends immediately */
    const sent = [];
    c.ready = true;
    c.hs = {
        mode: 'hud',
        hud: { x: 172, y: 140, w: 456, h: 202, canvasW: 800, canvasH: 480, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 },
        map: { x: 0, y: 0, w: 1088, h: 480, canvasW: 1088, canvasH: 480, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 },
        hudCard: { mode: 'with_map', placed: false, x: 238, y: 148, w: 324, h: 50, canvasW: 800, canvasH: 480, scale: 0.9, opacity: 1, blackBg: true, active: true },
        virtualMap: true,
        waze: { connected: true, native: true, hasTurnCard: true, turnCard: 'top' }
    };
    c.sock = { write(line) { sent.push(JSON.parse(line)); } };
    assert.strictEqual(c.info().virtualMap, true);
    c.card({ x: 100 });
    c.card({ y: 40, blackBg: false });
    assert.strictEqual(c.state().hudCard.x, 100);
    assert.strictEqual(c.state().hudCard.y, 40);
    assert.strictEqual(c.state().hudCard.placed, true);
    assert.strictEqual(c.state().hudCard.blackBg, false);
    c.wazeCmd({ turn_card: 'bottom', example: true });
    assert.deepStrictEqual(sent[0], { cmd: 'waze', turn_card: 'bottom', example: true });
    await new Promise((r) => setTimeout(r, 90));
    assert.deepStrictEqual(sent[1], { cmd: 'card', x: 100, y: 40, blackBg: false });
    c.centre('card');
    c.reset('card');
    assert.deepStrictEqual(sent[2], { cmd: 'centre', which: 'card' });
    assert.deepStrictEqual(sent[3], { cmd: 'reset', which: 'card' });
});

test('designer: Đang chỉnh cycles hud -> map -> card -> hud, with HUD turn card and waze 0.21 rows', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const wazeSent = [];
    const cardSent = [];
    c.connected = () => true;
    c.hs = {
        mode: 'hud',
        hud: { x: 172, y: 140, w: 456, h: 202, canvasW: 800, canvasH: 480, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 },
        map: { x: 0, y: 0, w: 1088, h: 480, canvasW: 1088, canvasH: 480, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 },
        hudCard: { mode: 'with_map', placed: false, x: 238, y: 148, w: 324, h: 50, canvasW: 800, canvasH: 480, scale: 0.9, opacity: 1, blackBg: true, active: false },
        virtualMap: true,
        waze: { connected: true, native: true, hasTurnCard: true, turnCard: 'top', hudKeepShown: 0, hideBmwGuidance: 0, cluster: 1, hud: 1, state: 'waiting', hudState: 'showing' }
    };
    c.wazeCmd = (p) => wazeSent.push(p);
    const origCard = c.card.bind(c);
    c.card = (p) => { cardSent.push(p); origCard(p); };
    c.sock = { write() {} };

    const d = new D.Designer(c);
    const tapRow = (id) => {
        const r = d.rows().find((x) => x.id === id);
        assert.ok(r, `row ${id} should exist in mode ${d.which}`);
        d.scroll = Math.max(0, Math.min(d.maxScroll(), r.top - 40));
        const y = d.rowY(r) + 30;
        d.touch(1, 300, y);
        d.touch(3, 300, y);
    };

    /* HUD view has cardMode and hudKeepShown choices */
    assert.ok(d.rows().some((r) => r.id === 'cardMode'));
    assert.ok(d.rows().some((r) => r.id === 'hudKeepShown'));
    tapRow('hudKeepShown');
    assert.deepStrictEqual(wazeSent[0], { hud_keep_shown: true });

    /* cycle which: hud -> map -> card -> hud */
    tapRow('which');
    assert.strictEqual(d.which, 'map');
    assert.ok(d.rows().some((r) => r.id === 'wazeCard'));
    assert.ok(d.rows().some((r) => r.id === 'hideBmwGuidance'));
    tapRow('hideBmwGuidance');
    assert.deepStrictEqual(wazeSent[1], { hide_bmw_guidance: true });

    tapRow('which');
    assert.strictEqual(d.which, 'card');
    assert.ok(d.rows().some((r) => r.id === 'cardMode'));
    assert.ok(d.rows().some((r) => r.id === 'wazeCard'));
    assert.ok(d.rows().some((r) => r.id === 'cardBg'));
    assert.ok(d.rows().some((r) => r.id === 'cardFg'));
    assert.ok(d.rows().some((r) => r.id === 'cardScale'));
    assert.ok(d.rows().some((r) => r.id === 'cardExample'));

    tapRow('cardMode');
    assert.deepStrictEqual(cardSent[0], { mode: 'always' });
    tapRow('cardBg');
    assert.deepStrictEqual(cardSent[1], { bgColor: 'clear' });
    tapRow('cardFg');
    assert.deepStrictEqual(cardSent[2], { fgColor: 'amber' });
    tapRow('wazeCard');
    assert.deepStrictEqual(wazeSent[2], { turn_card: 'bottom' });
    tapRow('cardExample');
    assert.deepStrictEqual(wazeSent[3], { example: true });

    tapRow('which');
    assert.strictEqual(d.which, 'hud');
});

test('designer card: sliders, preview drag, and F-series 480x240 HUD canvas work cleanly', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new D.Designer(c);
    d.which = 'card';

    /* + on cardScale and cardHeight updates hudCard */
    const at = (id) => {
        const r = d.rows().find((x) => x.id === id);
        d.scroll = Math.max(0, Math.min(d.maxScroll(), r.top - 40));
        return { r, b: D.bar(D.LIST.x, d.rowY(r), D.LIST.w) };
    };
    const tap = (x, y) => { d.touch(1, x, y); d.touch(3, x, y); };

    const s0 = c.state().hudCard.scale;
    const sc = at('cardScale');
    tap(sc.b.plus.x + 20, sc.b.cy);
    assert.strictEqual(c.state().hudCard.scale, Math.round((s0 + 0.05) * 100) / 100);
    assert.strictEqual(c.state().hudCard.placed, false, 'scaling an auto-placed card keeps it auto-placed');

    const y0 = c.state().hudCard.y;
    const ht = at('cardHeight');
    tap(ht.b.plus.x + 20, ht.b.cy);
    assert.strictEqual(c.state().hudCard.y, y0 - 4);
    assert.strictEqual(c.state().hudCard.placed, true, 'moving the card pins its place');

    /* dragging the turn card pill on preview moves hudCard */
    const hc0 = Object.assign({}, c.state().hudCard);
    const b = D.previewBox('hud');
    const cp = D.rectOnPage('hud', hc0);
    const gx = cp.x + cp.w / 2, gy = cp.y + cp.h / 2;
    d.touch(1, gx, gy);
    assert.strictEqual(d.drag.hit.type, 'card');
    d.touch(2, gx + 20 * b.s, gy + 10 * b.s);
    d.touch(3, gx + 20 * b.s, gy + 10 * b.s);
    assert.strictEqual(c.state().hudCard.x, hc0.x + 20);
    assert.strictEqual(c.state().hudCard.y, hc0.y + 10);

    /* F-series 480x240 HUD renders with dynamic dimensions and draws without error */
    c.connected = () => true;
    c.hs = {
        mode: 'hud',
        hud: { x: 84, y: 60, w: 312, h: 120, canvasW: 480, canvasH: 240, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 },
        map: c.demo.map,
        hudCard: { mode: 'with_map', placed: false, x: 105, y: 68, w: 270, h: 42, canvasW: 480, canvasH: 240, scale: 0.75, opacity: 1, blackBg: true, active: true },
        waze: { connected: true, native: true, hasTurnCard: true, turnCard: 'top', cluster: 1, hud: 1, state: 'waiting', hudState: 'showing' }
    };
    const texts = [];
    const cv = {
        fillRect() {}, clip() {}, noclip() {}, roundRect() {}, strokeRoundRect() {}, line() {}, polyline() {}, quad() {}, circle() {},
        text(t) { texts.push(t); return 10; }, textWidth() { return 10; }
    };
    d.draw(cv);
    assert.ok(texts.join(' ').includes('480 x 240'), 'F-series HUD dimensions shown in preview header');
});

test('designer statusLine: reports BMW route override, virtualMap, and turn card hints', () => {
    const { statusLine } = require('../designer/app/designer.js');
    const w = (o) => Object.assign({ connected: true, native: true, hasTurnCard: true, turnCard: 'top', state: 'waiting', hudState: 'showing', cluster: 1, hud: 1 }, o);
    assert.strictEqual(statusLine({ live: true, connections: 1, waze: w({ bmwRoute: true }) }).text,
        'Bản đồ: tạm ẩn khi dẫn đường BMW đang chạy');
    assert.strictEqual(statusLine({ live: true, connections: 1, waze: w({ bmwRoute: true }) }).warn, false);
    const vm = statusLine({ live: true, connections: 2, virtualMap: true, waze: w() });
    assert.ok(vm.text.includes('đồng hồ tắt'), `virtualMap reports cluster off: ${vm.text}`);
    assert.ok(vm.text.includes('HUD đang hiện'), `virtualMap reports HUD showing: ${vm.text}`);
    assert.strictEqual(vm.warn, false);
    const adv = statusLine({ live: true, connections: 2, waze: w({ turnCardBlocked: 'assisted_driving_view' }) });
    assert.ok(adv.text.includes('Assisted Driving'));
    const offHint = statusLine({ live: true, connections: 2, hudCardMode: 'with_map', waze: w({ turnCard: 'off' }) });
    assert.strictEqual(offHint.warn, true);
    assert.ok(offHint.text.includes('thẻ rẽ'));
});

test('designer hud tab: dragging the turn card directly moves hudCard independently without leaving the HUD tab', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new D.Designer(c);
    assert.strictEqual(d.which, 'hud');

    const map0 = Object.assign({}, c.state().hud);
    const hc0 = Object.assign({}, c.state().hudCard);
    const b = D.previewBox('hud');
    const cp = D.rectOnPage('hud', hc0);
    /* touch left side of card (clear of orange focus +) and drag it outside the map box */
    const gx = cp.x + 20, gy = cp.y + cp.h / 2;
    d.touch(1, gx, gy);
    assert.strictEqual(d.drag && d.drag.hit.type, 'card', 'tapping card pill on HUD tab grabs card');
    d.touch(2, gx - 120 * b.s, gy - 90 * b.s);
    d.touch(3, gx - 120 * b.s, gy - 90 * b.s);

    assert.strictEqual(d.which, 'hud', 'stays on HUD tab');
    assert.deepStrictEqual([c.state().hud.x, c.state().hud.y], [map0.x, map0.y], 'HUD map stays untouched');
    assert.strictEqual(c.state().hudCard.placed, true, 'card becomes independently placed');
    assert.strictEqual(c.state().hudCard.x, hc0.x - 120, 'card moved using card r0, not map r0');
    assert.strictEqual(c.state().hudCard.y, hc0.y - 90);

    /* dragging the card again while it sits outside the map still works on HUD tab */
    const hc1 = Object.assign({}, c.state().hudCard);
    const cp1 = D.rectOnPage('hud', hc1);
    d.touch(1, cp1.x + cp1.w / 2, cp1.y + cp1.h / 2);
    assert.strictEqual(d.drag && d.drag.hit.type, 'card');
    d.touch(2, cp1.x + cp1.w / 2 + 30 * b.s, cp1.y + cp1.h / 2 + 15 * b.s);
    d.touch(3, cp1.x + cp1.w / 2 + 30 * b.s, cp1.y + cp1.h / 2 + 15 * b.s);
    assert.strictEqual(c.state().hudCard.x, hc1.x + 30);
    assert.strictEqual(c.state().hudCard.y, hc1.y + 15);

    /* when card is off, touching inside the map drags the map instead */
    c.card({ mode: 'off' });
    const p = D.rectOnPage('hud', c.state().hud);
    d.touch(1, p.x + 20, p.y + 12);
    assert.strictEqual(d.drag && d.drag.hit.type, 'body');
});

test('designer tabs: separate top-level header tabs switch between HUD map, Cluster, and Turn card', () => {
    const D = require('../designer/app/designer.js');
    assert.deepStrictEqual(D.TABS, ['HUD map', 'Cluster', 'Turn card']);
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new D.Designer(c);
    assert.strictEqual(d.tabIndex(), 0);
    d.editing = true;
    d.setTab(2);
    assert.strictEqual(d.which, 'card');
    assert.strictEqual(d.tabIndex(), 2);
    assert.strictEqual(d.editing, false);
    d.setTab(1);
    assert.strictEqual(d.which, 'map');
    assert.strictEqual(d.tabIndex(), 1);
    d.setTab(0);
    assert.strictEqual(d.which, 'hud');
    assert.strictEqual(d.tabIndex(), 0);
    d.setTab(99);
    assert.strictEqual(d.which, 'hud', 'out-of-range tab index ignored');
});

test('designer card size: cardWidth, cardTall sliders and corner handle resize the turn card independently', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new D.Designer(c);
    d.setTab(2);

    const at = (id) => {
        const r = d.rows().find((x) => x.id === id);
        assert.ok(r, `row ${id} exists on Turn card tab`);
        d.scroll = Math.max(0, Math.min(d.maxScroll(), r.top - 40));
        return { r, b: D.bar(D.LIST.x, d.rowY(r), D.LIST.w) };
    };
    const tap = (x, y) => { d.touch(1, x, y); d.touch(3, x, y); };

    const hc0 = Object.assign({}, c.state().hudCard);
    const cw = at('cardWidth');
    tap(cw.b.plus.x + 20, cw.b.cy);
    assert.strictEqual(c.state().hudCard.w, hc0.w + 4);
    assert.strictEqual(c.state().hudCard.h, hc0.h, 'height untouched when widening');
    assert.strictEqual(c.state().hudCard.placed, false, 'stays auto-placed until moved');

    const ch = at('cardTall');
    tap(ch.b.plus.x + 20, ch.b.cy);
    assert.strictEqual(c.state().hudCard.h, hc0.h + 4);
    assert.strictEqual(c.state().hudCard.w, hc0.w + 4, 'width untouched when making taller');

    /* corner drag handle at bottom-right of turn card pill resizes w & h live */
    const hc1 = Object.assign({}, c.state().hudCard);
    const b = D.previewBox('hud');
    const cp = D.rectOnPage('hud', hc1);
    const hx = cp.x + cp.w, hy = cp.y + cp.h;
    d.touch(1, hx, hy);
    assert.strictEqual(d.drag && d.drag.hit.type, 'cardResize', 'corner handle hits cardResize');
    d.touch(2, hx + 40 * b.s, hy + 20 * b.s);
    d.touch(3, hx + 40 * b.s, hy + 20 * b.s);
    assert.strictEqual(c.state().hudCard.w, hc1.w + 40);
    assert.strictEqual(c.state().hudCard.h, hc1.h + 20);
    assert.strictEqual(c.state().hudCard.x, hc1.x, 'top-left stays anchored during corner resize');
    assert.strictEqual(c.state().hudCard.y, hc1.y);
    assert.strictEqual(c.state().hudCard.placed, true);

    /* stepping cardScale returns to proportional sizing */
    const sc = at('cardScale');
    tap(sc.b.plus.x + 20, sc.b.cy);
    const hc2 = c.state().hudCard;
    assert.strictEqual(hc2.w, Math.round(360 * hc2.scale));
    assert.strictEqual(hc2.h, Math.round(56 * hc2.scale));
});

test('designer card colors: cardBg and cardFg cycle palette colors, sync blackBg, and paint preview in chosen colors', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new D.Designer(c);
    d.setTab(2);

    assert.strictEqual(c.state().hudCard.bgColor, 'black');
    assert.strictEqual(c.state().hudCard.fgColor, 'white');

    const tapRow = (id) => {
        const r = d.rows().find((x) => x.id === id);
        assert.ok(r, `row ${id} exists`);
        d.scroll = Math.max(0, Math.min(d.maxScroll(), r.top - 40));
        d.touch(1, 300, d.rowY(r) + 30);
        d.touch(3, 300, d.rowY(r) + 30);
    };

    /* cycle bgColor: black -> clear -> slate -> navy */
    tapRow('cardBg');
    assert.strictEqual(c.state().hudCard.bgColor, 'clear');
    assert.strictEqual(c.state().hudCard.blackBg, false);
    tapRow('cardBg');
    assert.strictEqual(c.state().hudCard.bgColor, 'slate');
    tapRow('cardBg');
    assert.strictEqual(c.state().hudCard.bgColor, 'navy');

    /* cycle fgColor: white -> amber -> yellow */
    tapRow('cardFg');
    assert.strictEqual(c.state().hudCard.fgColor, 'amber');
    tapRow('cardFg');
    assert.strictEqual(c.state().hudCard.fgColor, 'yellow');

    /* preview uses chosen bg and fg hex colors */
    const cols = [];
    const cv = {
        fillRect(x, y, w, h, col) { cols.push(col); },
        clip() {}, noclip() {},
        roundRect(x, y, w, h, r, col) { cols.push(col); },
        strokeRoundRect() {}, line() {},
        polyline(pts, w, col) { cols.push(col); },
        quad() {}, circle() {},
        text() { return 10; }, textWidth() { return 10; }
    };
    d.draw(cv);
    assert.ok(cols.includes('#0a2860'), 'navy card background drawn');
    assert.ok(cols.includes('#ffe830'), 'yellow card text/arrow drawn');

    /* clear mode skips opaque plate fill on preview without throwing */
    c.card({ bgColor: 'clear' });
    cols.length = 0;
    d.draw(cv);
    assert.ok(!cols.includes('#0a2860'), 'navy fill gone in clear mode');
    assert.ok(cols.includes('#ffe830'), 'yellow foreground still drawn in clear mode');
});

test('designer knob & touch: row 0 hands up/CCW to header tabs, touch returns true on page and false in header', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new D.Designer(c);

    /* header area touch returns false so kit handles tab taps; page area returns true so kit routes drag */
    assert.strictEqual(d.touch(1, 300, 12), false, 'header touch is left to the kit');
    assert.strictEqual(d.touch(1, 300, 90), true, 'list touch is taken by the page');
    d.touch(3, 300, 90);

    /* at row 0 (not editing), tilting N or turning CCW returns false so kit focuses header tabs */
    d.selected = 0;
    assert.strictEqual(d.knob({ tilt: 'N' }), false, 'tilt N at row 0 hands off to header tabs');
    assert.strictEqual(d.knob({ turn: -1 }), false, 'turn CCW at row 0 hands off to header tabs');
    assert.strictEqual(d.knob({ turn: 2 }), true, 'turn CW moves down the list');
    assert.strictEqual(d.selected, 2);
    assert.strictEqual(d.knob({ turn: -10 }), true, 'turn CCW from row > 0 clamps to row 0 and stays on list');
    assert.strictEqual(d.selected, 0);

    /* switching to another tab resets row focus and scroll to top */
    d.select(d.rows().length - 1);
    assert.ok(d.selected > 0);
    d.setTab(2);
    assert.strictEqual(d.which, 'card');
    assert.strictEqual(d.selected, 0);
    assert.strictEqual(d.scroll, 0);
});

test('kit-patch display.js: rotary knob works with gate, Store-update reconnect, FrontCCU fallback, and header tabs', () => {
    const fs = require('fs');
    const path = require('path');
    const vm = require('vm');
    const EventEmitter = require('events');
    const D = require('../designer/app/designer.js');

    const src = fs.readFileSync(path.join(__dirname, '..', 'designer', 'kit-patch', 'display.js'), 'utf8');
    class FakeRenderClient extends EventEmitter {
        constructor() {
            super();
            this.ready = true;
            this.native = true;
            this.touch = true;
            this.screen = { w: 1920, h: 720 };
            this.info = { touch: true, controller: false, frontGate: true };
            this.grabbing = false;
            this.reconnects = 0;
        }
        static available() { return false; }
        connect() {}
        place() {}
        show() {}
        claim() {}
        grab(on) { this.grabbing = !!on; }
        wheel() {}
        frame() {}
        close() {}
        reconnect() { this.reconnects++; return true; }
    }
    const stubRequire = (id) => {
        if (id === './record') { return { Recorder: class { constructor() {} reset() {} words() { return new Uint32Array(0); } }, play() {} }; }
        if (id === './canvas') { return { Canvas: class { clear() { return this; } } }; }
        if (id === './renderd') { return { RenderClient: FakeRenderClient }; }
        if (id === './gauges') { return { onConfirm() {}, onLayerDrop() {}, header() { return 400; }, menuBar() {}, withAlpha: (c) => c }; }
        if (id === './credits') { return { drawCredit() {} }; }
        return require(id);
    };
    const mod = { exports: {} };
    vm.runInNewContext(`(function(require, module, exports) {\n${src}\n})`, { Buffer, Uint32Array, process, console, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, Promise, Set, Map, JSON, Object, Array, Number, String, Boolean })(stubRequire, mod, mod.exports);
    const { Display } = mod.exports;

    const backCalls = [];
    const ui = {
        onVisible() {},
        onFocus() {},
        isVisible: (n) => n === 'MAIN',
        hasFocus: () => true,
        close: (n) => { backCalls.push(n); return Promise.resolve(); },
    };
    const log = { info() {}, warn() {}, error() {} };
    const spec = { id: 'hud_designer', title: 'HUD map', screens: [{ name: 'MAIN', kind: 'canvas', title: 'HUD map', bar: false, buttons: [] }] };
    const settings = { get: () => 'full', onChange() {} };
    const disp = new Display(ui, log, spec, settings, () => ({ bg: '#0b0c0f', accent: '#ff2f3a', sel: '#ff2f3a' }));
    try {
        const c = new HudClient({ path: '/nonexistent/ctl.sock' });
        const d = new D.Designer(c);
        d.selected = 0;
        const gpu = disp.gpu = new FakeRenderClient();
        disp.place = { x: 0, y: 0, w: 1920, h: 720, scale: 1, ox: 84, oy: 80, full: true };
        disp.tabInfo = { tabs: D.TABS, sel: 0, badges: [] };
        disp.tabs = D.TABS.map((_, i) => ({ i, x: 100 + i * 160, y: -30, w: 140, h: 50 }));
        disp.onTab = (i) => { d.setTab(i); disp.tabInfo = { tabs: D.TABS, sel: d.tabIndex(), badges: [] }; };
        disp.onTouch = (ph, x, y) => d.touch(ph, x, y);
        disp.onKnob = (e) => d.knob(e);

        /* 1. FrontCCU fallback when info.controller === false (no controller gate in HMI) */
        assert.strictEqual(typeof disp.frontCcu, 'function', 'Display exposes frontCcu()');
        let frontFn = null;
        disp.frontCcu({
            watch: (iface, inst, h) => {
                assert.strictEqual(iface, 'de.bmw.infotainment.controlelements.FrontCCU');
                assert.strictEqual(inst, '1');
                frontFn = h.statusRotaryEncoderState;
                return Promise.resolve({});
            }
        });
        disp._frontCcuWanted();
        assert.ok(frontFn, 'FrontCCU watched when renderer offers no controller');

        /* initial state + CW turn moves row 0 -> 1 */
        frontFn({ frontRotaryEncoderOperation: 10, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        frontFn({ frontRotaryEncoderOperation: 11, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        assert.strictEqual(d.selected, 1, 'FrontCCU turn CW moves to row 1');
        /* CCW back to 0, then one more CCW focuses header tab 0 */
        frontFn({ frontRotaryEncoderOperation: 10, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        assert.strictEqual(d.selected, 0);
        assert.ok(disp.focusTab == null);
        frontFn({ frontRotaryEncoderOperation: 9, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        assert.strictEqual(disp.focusTab, 0, 'CCW at row 0 moves focus to header tab');
        /* CW across tabs: 0 -> 1 -> 2 (Turn card), then press opens Turn card and returns to rows */
        frontFn({ frontRotaryEncoderOperation: 11, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        assert.strictEqual(disp.focusTab, 2, 'CW moves across header tabs to Turn card');
        frontFn({ frontRotaryEncoderOperation: 11, frontRotaryEncoderPushButton: 'DREHGEBER_KURZ_GEDRUECKT', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        assert.strictEqual(d.which, 'card', 'press on Turn card header tab switches to Turn card');
        assert.strictEqual(disp.focusTab, null, 'opening tab returns focus to list rows');
        frontFn({ frontRotaryEncoderOperation: 11, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        /* N and W tilts are left to HMI in FrontCCU fallback (not passed as _back) */
        frontFn({ frontRotaryEncoderOperation: 11, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'WEST_KURZ_GEDRUECKT' });
        assert.strictEqual(backCalls.length, 0, 'FrontCCU leaves W tilt to HMI');

        /* 2. Store-update reconnect retry (_ctlRetry) when in front without controller */
        disp._ctlRetry(gpu);
        assert.strictEqual(gpu.reconnects, 1, '_ctlRetry reconnects renderer on iDrive 7 when controller unavailable');

        /* 3. Controller gate active (info.controller === true): interleaved FrontCCU loses no knob step, W tilt exits */
        gpu.info.controller = true;
        d.setTab(0);
        disp._ccu({ frontRotaryEncoderOperation: 50, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        frontFn({ frontRotaryEncoderOperation: 50, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        disp._ccu({ frontRotaryEncoderOperation: 51, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        frontFn({ frontRotaryEncoderOperation: 51, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        disp._ccu({ frontRotaryEncoderOperation: 52, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        assert.strictEqual(d.selected, 2, 'each gate step advances without FrontCCU clobbering ccuLast');
        /* turning CW past last header tab drops back into list; tilt W at row 0 calls _back() */
        disp._focus({ k: 'tab:2', tab: 2 });
        disp._ccu({ frontRotaryEncoderOperation: 53, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        assert.strictEqual(disp.focusTab, null, 'turning CW past last header tab returns to page');
        d.selected = 0;
        disp._ccu({ frontRotaryEncoderOperation: 53, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 10 });
        assert.strictEqual(backCalls.length, 1, 'gate tilt W at row 0 leaves app');

        /* 4. Touching a header tab switches tab, touching page drags and clears header tab focus */
        disp._focus({ k: 'tab:0', tab: 0 });
        disp._touch(1, 280, -10);
        disp._touch(3, 280, -10);
        assert.strictEqual(d.which, 'map', 'tapping Cluster header tab switches to map');
        disp._focus({ k: 'tab:1', tab: 1 });
        disp._touch(1, 300, 90);
        assert.strictEqual(disp.focusTab, null, 'touching page clears header tab focus');
        disp._touch(3, 300, 90);

        /* 5. Software / non-native fallback: FrontCCU still drives onKnob when renderer has no own() */
        disp.gpu = null;
        d.setTab(0);
        frontFn({ frontRotaryEncoderOperation: 80, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        frontFn({ frontRotaryEncoderOperation: 81, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        assert.strictEqual(d.selected, 1, 'FrontCCU drives onKnob even without GPU renderer');
    } finally {
        if (disp.poll) { clearInterval(disp.poll); }
        if (disp.keepTimer) { clearInterval(disp.keepTimer); }
    }
});

test('designer cardTime: toggles showTime via touch and knob and updates card preview time divider', () => {
    const D = require('../designer/app/designer.js');
    const c = new HudClient({ path: '/nonexistent/ctl.sock' });
    const d = new D.Designer(c);
    d.setTab(2);

    assert.strictEqual(c.state().hudCard.showTime, true, 'showTime defaults to true');
    const idx = d.rows().findIndex((r) => r.id === 'cardTime');
    assert.ok(idx >= 0, 'cardTime row exists on Turn card tab');
    assert.strictEqual(d._choiceValue(d.rows()[idx], c.state(), null), 'Hiện');

    /* toggle via knob press -> false */
    d.select(idx);
    d.knob({ press: true });
    assert.strictEqual(c.state().hudCard.showTime, false);
    assert.strictEqual(d._choiceValue(d.rows()[idx], c.state(), null), 'Ẩn');

    /* preview omits vertical time divider when showTime=false and draws it when showTime=true */
    const drawLines = () => {
        const lines = [];
        const cv = {
            fillRect() {}, clip() {}, noclip() {}, roundRect() {}, strokeRoundRect() {},
            line(x1, y1, x2, y2) { lines.push([x1, y1, x2, y2]); },
            polyline() {}, quad() {}, circle() {},
            text() { return 10; }, textWidth() { return 10; }
        };
        d.draw(cv);
        /* vertical lines inside preview card area (x > 808) */
        return lines.filter((l) => l[0] > 808 && Math.abs(l[0] - l[2]) < 0.01 && Math.abs(l[3] - l[1]) >= 8);
    };
    const vHidden = drawLines();

    /* toggle via touch -> true */
    const r = d.rows()[idx];
    d.scroll = Math.max(0, Math.min(d.maxScroll(), r.top - 40));
    d.touch(1, 300, d.rowY(r) + 30);
    d.touch(3, 300, d.rowY(r) + 30);
    assert.strictEqual(c.state().hudCard.showTime, true);
    assert.strictEqual(d._choiceValue(d.rows()[idx], c.state(), null), 'Hiện');
    const vShown = drawLines();
    assert.ok(vShown.length > vHidden.length, 'preview draws time divider when showTime=true');
});




