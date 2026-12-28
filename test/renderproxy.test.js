// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { RenderProxy, Splitter, frame, jsonMsg, DUP, pivot } = require('../native/mgux-hud-ctl/renderproxy.js');

function frameMsg(ref, size, fill) {
    const body = Buffer.alloc(4 + size, fill);
    body.writeUInt32LE(ref, 0);
    return frame(0x46, body);
}

function collect() {
    const got = [];
    const errors = [];
    const s = new Splitter((m) => got.push(m), (e) => errors.push(e));
    return { s, got, errors };
}

test('Splitter: whole messages from any chunking', () => {
    const msgs = [jsonMsg({ op: 'a' }), frameMsg(7, 300000, 1), jsonMsg({ op: 'b' }), frameMsg(8, 10, 2)];
    const all = Buffer.concat(msgs);
    for (const size of [1, 3, 5, 7, 4096, 65536, all.length]) {
        const { s, got, errors } = collect();
        for (let o = 0; o < all.length; o += size) {
            s.push(all.slice(o, o + size));
        }
        assert.strictEqual(errors.length, 0);
        assert.strictEqual(got.length, msgs.length, `chunk size ${size}`);
        got.forEach((m, i) => assert.ok(m.raw.equals(msgs[i]), `message ${i}, chunk size ${size}`));
        assert.deepStrictEqual(JSON.parse(got[0].body.toString()), { op: 'a' });
        assert.strictEqual(got[1].type, 0x46);
        assert.strictEqual(got[1].body.readUInt32LE(0), 7);
    }
});

test('Splitter: a bad length is reported and the buffer dropped', () => {
    const { s, got, errors } = collect();
    const bad = Buffer.alloc(8);
    bad.writeUInt32LE(0, 0);
    s.push(bad);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(got.length, 0);
    s.push(jsonMsg({ op: 'ok' }));
    assert.strictEqual(got.length, 1);
});

test('Splitter: a 5.5 MB frame in 64 KB chunks is not re-copied per chunk', () => {
    const msg = frameMsg(1, 5529600, 0);
    const { s, got } = collect();
    const t = Date.now();
    for (let k = 0; k < 10; k++) {
        for (let o = 0; o < msg.length; o += 65536) {
            s.push(msg.slice(o, o + 65536));
        }
    }
    assert.strictEqual(got.length, 10);
    /* the old splitter took about 70 ms a frame here; joined once it is a few ms */
    assert.ok(Date.now() - t < 400, `took ${Date.now() - t} ms`);
});

/* a fake cluster-render and a fake waze-on-cluster around a real proxy */
function rig(layout) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hudproxy-'));
    const upSock = path.join(dir, 'up.sock');
    const proxySock = path.join(dir, 'proxy.sock');
    const upMsgs = [];
    let onUp = () => {};
    const upServer = net.createServer((c) => {
        const sp = new Splitter((m) => { upMsgs.push(m); onUp(); }, () => {});
        c.on('data', (d) => sp.push(d));
    });
    const proxy = new RenderProxy({ sock: proxySock, upstream: upSock, getLayout: () => layout });
    return new Promise((resolve) => upServer.listen(upSock, () => {
        proxy.start(null);
        proxy.server.on('listening', () => {
            const waze = net.connect(proxySock);
            waze.on('connect', () => resolve({
                waze, proxy, upMsgs,
                waitUp(n) {
                    return new Promise((res) => {
                        onUp = () => { if (upMsgs.length >= n) { res(); } };
                        onUp();
                    });
                },
                close() {
                    waze.destroy();
                    proxy.server.close();
                    upServer.close();
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            }));
        });
    }));
}

test('proxy: mode both makes a cluster and a HUD layer and sends each frame to both', async () => {
    const hud = { x: 100, y: 50, w: 400, h: 176, opacity: 0.5, zoom: 1, rot: 10 };
    const r = await rig({ mode: 'both', hud, map: null });
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 3, target: 'map', x: 0, y: 0, w: 1088, h: 480 }));
        r.waze.write(frameMsg(3, 1000, 9));
        await r.waitUp(4);
        const layers = r.upMsgs.filter((m) => m.type === 0x4A).map((m) => JSON.parse(m.body.toString())).filter((j) => j.op === 'layer');
        assert.strictEqual(layers.length, 2);
        assert.deepStrictEqual(layers.map((l) => [l.ref, l.target]), [[3, 'map'], [3 + DUP, 'hud']]);
        assert.strictEqual(layers[0].w, 1088);
        assert.deepStrictEqual([layers[1].x, layers[1].y, layers[1].w, layers[1].h], [100, 50, 400, 176]);
        assert.strictEqual(layers[1].opacity, 0.5);
        assert.strictEqual(layers[1].rotate, 10);
        const frames = r.upMsgs.filter((m) => m.type === 0x46);
        assert.deepStrictEqual(frames.map((f) => f.body.readUInt32LE(0)).sort(), [3, 3 + DUP].sort());
        frames.forEach((f) => {
            assert.strictEqual(f.body.length, 1004);
            assert.ok(f.body.slice(4).every((b) => b === 9));
        });
    } finally {
        r.close();
    }
});

test('proxy: waze is paused while cluster-render is behind, and resumed when it drains', async () => {
    const r = await rig({ mode: 'map', hud: null, map: null });
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 1, target: 'map' }));
        await r.waitUp(1);
        const link = Array.from(r.proxy.links)[0];
        assert.strictEqual(link.paused, false);
        link.up.write = () => false;          /* a stalled upstream */
        Object.defineProperty(link.up, 'bufferSize', { value: 1e9, configurable: true });
        link.toUp(Buffer.alloc(10));
        assert.strictEqual(link.paused, true);
        link.up.emit('drain');
        assert.strictEqual(link.paused, false);
    } finally {
        r.close();
    }
});

function jsonOf(msgs, from) {
    return msgs.slice(from).filter((m) => m.type === 0x4A).map((m) => JSON.parse(m.body.toString()));
}

test('proxy: a brightness change and a move are a set (no blink); HUDCTL_LIVE_SET=0 re-makes the layer', async () => {
    const layout = { mode: 'hud', hud: { x: 100, y: 50, w: 400, h: 176, opacity: 1, zoom: 1, rot: 0 }, map: null };
    const r = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 5, target: 'map', opacity: 0.8 }));
        r.waze.write(frameMsg(5, 100, 1));
        await r.waitUp(2);
        const link = Array.from(r.proxy.links)[0];

        let n = r.upMsgs.length;
        layout.hud = Object.assign({}, layout.hud, { opacity: 0.5 });
        link.reconcile();
        await r.waitUp(n + 1);
        assert.deepStrictEqual(jsonOf(r.upMsgs, n), [{ op: 'set', ref: 5, sx: 1, sy: 1, rotate: 0, px: 200, py: 88, opacity: 0.4 }]);

        /* a move: one set with the new place, no drop (no blink) */
        n = r.upMsgs.length;
        link.reconcile();                      /* nothing changed: nothing sent */
        layout.hud = Object.assign({}, layout.hud, { x: 120 });
        link.reconcile();
        await r.waitUp(n + 1);
        let sent = jsonOf(r.upMsgs, n);
        assert.deepStrictEqual(sent.map((j) => j.op), ['set']);
        assert.deepStrictEqual([sent[0].x, sent[0].y, sent[0].w, sent[0].h, sent[0].opacity], [120, 50, 400, 176, 0.4]);

        /* HUDCTL_LIVE_SET=0: a drop and a new layer with the last frame replayed */
        process.env.HUDCTL_LIVE_SET = '0';
        n = r.upMsgs.length;
        layout.hud = Object.assign({}, layout.hud, { x: 140 });
        link.reconcile();
        await r.waitUp(n + 3);
        sent = jsonOf(r.upMsgs, n);
        assert.deepStrictEqual(sent.map((j) => j.op), ['drop', 'layer']);
        assert.strictEqual(sent[1].x, 140);
        assert.strictEqual(r.upMsgs[r.upMsgs.length - 1].type, 0x46, 'the last frame is replayed');
    } finally {
        delete process.env.HUDCTL_LIVE_SET;
        r.close();
    }
});

test('pivot: the focus shows in the middle when it can, and the zoomed picture still fills the rect', () => {
    assert.strictEqual(pivot(1, 0.8), 0.5);
    assert.strictEqual(pivot(2, 0.5), 0.5);
    /* focus 0.67 at zoom 2.05: p = (2.05 * 0.67 - 0.5) / 1.05 */
    const p = pivot(2.05, 0.67);
    assert.ok(Math.abs(p + 2.05 * (0.67 - p) - 0.5) < 1e-9, 'the focus lands in the middle');
    assert.strictEqual(pivot(1.2, 0.95), 1, 'held to the rect');
    assert.strictEqual(pivot(1.2, 0.05), 0);
});

test('proxy: zoom, turn and focus are a set with the pivot, not a new layer', async () => {
    const layout = { mode: 'hud', hud: { x: 0, y: 0, w: 400, h: 200, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 }, map: null };
    const r = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 2, target: 'map' }));
        await r.waitUp(1);
        const first = jsonOf(r.upMsgs, 0)[0];
        assert.deepStrictEqual([first.px, first.py, first.sx], [200, 100, 1]);
        const link = Array.from(r.proxy.links)[0];
        const n = r.upMsgs.length;
        layout.hud = Object.assign({}, layout.hud, { zoom: 2, fx: 0.75, fy: 0.7, rot: 15 });
        link.reconcile();
        await r.waitUp(n + 1);
        const sent = jsonOf(r.upMsgs, n);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].op, 'set');
        /* zoom 2, focus 0.75 -> pivot 1 (w 400), focus 0.7 -> pivot 0.9 (h 200) */
        assert.deepStrictEqual([sent[0].sx, sent[0].sy, sent[0].rotate, sent[0].px, sent[0].py], [2, 2, 15, 400, 180]);
    } finally {
        r.close();
    }
});

test('proxy: the whole layout is sent again with the first frame, on a renderer state change and after waze\'s set', async () => {
    const layout = { mode: 'hud', hud: { x: 300, y: 120, w: 240, h: 300, opacity: 1, zoom: 2, rot: 0, fx: 0.6, fy: 0.7 }, map: null };
    const r = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 4, target: 'map' }));
        await r.waitUp(1);
        let n = r.upMsgs.length;
        r.waze.write(frameMsg(4, 64, 3));                      /* the first frame: then the layout again */
        await r.waitUp(n + 2);
        let sets = jsonOf(r.upMsgs, n).filter((j) => j.op === 'set');
        assert.strictEqual(sets.length, 1);
        assert.deepStrictEqual([sets[0].x, sets[0].y, sets[0].w, sets[0].h, sets[0].sx], [300, 120, 240, 300, 2]);
        const link = Array.from(r.proxy.links)[0];
        n = r.upMsgs.length;
        r.waze.write(frameMsg(4, 64, 3));                      /* later frames: nothing more */
        await r.waitUp(n + 1);
        assert.strictEqual(jsonOf(r.upMsgs, n).length, 0);
        /* the renderer says the layer changed state: the layout again, once per change */
        n = r.upMsgs.length;
        link.onUp({ type: 0x4A, body: Buffer.from(JSON.stringify({ ev: 'layer', ref: 4, state: 'shown' })), raw: jsonMsg({}) });
        link.onUp({ type: 0x4A, body: Buffer.from(JSON.stringify({ ev: 'layer', ref: 4, state: 'shown' })), raw: jsonMsg({}) });
        await new Promise((res) => setTimeout(res, 300));
        sets = jsonOf(r.upMsgs, n).filter((j) => j.op === 'set');
        assert.strictEqual(sets.length, 1);
        assert.strictEqual(sets[0].h, 300);
        /* waze shows the map: its set goes on, then ours with the whole place */
        n = r.upMsgs.length;
        r.waze.write(jsonMsg({ op: 'set', ref: 4, visible: 1, x: 0, y: 0, w: 1088, h: 480 }));
        await r.waitUp(n + 2);
        sets = jsonOf(r.upMsgs, n);
        assert.deepStrictEqual(sets[0], { op: 'set', ref: 4, visible: 1 });
        assert.deepStrictEqual([sets[1].x, sets[1].y, sets[1].w, sets[1].h], [300, 120, 240, 300]);
    } finally {
        r.close();
    }
});

test('proxy: soft edges are an effect layer above the HUD map that follows it, shows with it and goes with it', async () => {
    const { FX, FEATHER_FS } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = { mode: 'hud', hud: { x: 200, y: 100, w: 400, h: 200, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0.2 }, map: null };
    const r = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 6, target: 'map', z: 3, visible: 0 }));
        await r.waitUp(3);
        let msgs = jsonOf(r.upMsgs, 0);
        const fxl = msgs.find((j) => j.ref === 6 + FX && j.op === 'layer');
        assert.ok(fxl, 'an effect layer is made');
        assert.deepStrictEqual([fxl.kind, fxl.target, fxl.z, fxl.visible, fxl.x, fxl.y, fxl.w, fxl.h], ['effect', 'hud', 4, 0, 200, 100, 400, 200]);
        assert.strictEqual(fxl.fs, FEATHER_FS);
        /* the fade is 0.2 of the shorter side (200 px = 40 px): 40/400 of the width, 40/200 of the height */
        assert.deepStrictEqual(msgs.find((j) => j.op === 'uniform'), { op: 'uniform', ref: 6 + FX, name: 'u_f', v: '0.1 0.2' });

        /* frames go to the map only */
        let n = r.upMsgs.length;
        r.waze.write(frameMsg(6, 16, 1));
        await r.waitUp(n + 1);
        assert.ok(r.upMsgs.slice(n).filter((m) => m.type === 0x46).every((m) => m.body.readUInt32LE(0) === 6));

        /* waze shows the map: the edges show too */
        n = r.upMsgs.length;
        r.waze.write(jsonMsg({ op: 'set', ref: 6, visible: 1 }));
        await r.waitUp(n + 2);
        assert.ok(jsonOf(r.upMsgs, n).some((j) => j.ref === 6 + FX && j.op === 'set' && j.visible === 1));

        /* the map zoomed and turned: the edges get the same scale, turn and pivot, so they stay on the map's own edge */
        n = r.upMsgs.length;
        const link0 = Array.from(r.proxy.links)[0];
        layout.hud = Object.assign({}, layout.hud, { zoom: 2, rot: 15, fx: 0.75, fy: 0.7 });
        link0.reconcile();
        await r.waitUp(n + 2);
        const mapSet = jsonOf(r.upMsgs, n).find((j) => j.ref === 6 && j.op === 'set');
        const fxSet = jsonOf(r.upMsgs, n).find((j) => j.ref === 6 + FX && j.op === 'set');
        assert.ok(mapSet && fxSet);
        ['sx', 'sy', 'rotate', 'px', 'py'].forEach((k) => assert.strictEqual(fxSet[k], mapSet[k], `the edges have the map's ${k}`));
        assert.deepStrictEqual([fxSet.sx, fxSet.rotate], [2, 15]);
        layout.hud = Object.assign({}, layout.hud, { zoom: 1, rot: 0, fx: 0.5, fy: 0.5 });
        link0.reconcile();
        await new Promise((res) => setTimeout(res, 100));

        /* a move moves the edges; a softer edge is a uniform, not a new layer */
        const link = Array.from(r.proxy.links)[0];
        n = r.upMsgs.length;
        layout.hud = Object.assign({}, layout.hud, { x: 240, fe: 0.1 });
        link.reconcile();
        await r.waitUp(n + 3);
        msgs = jsonOf(r.upMsgs, n);
        assert.ok(msgs.some((j) => j.ref === 6 + FX && j.op === 'set' && j.x === 240));
        assert.ok(msgs.some((j) => j.ref === 6 + FX && j.op === 'uniform' && j.v === '0.05 0.1'));
        assert.ok(!msgs.some((j) => j.ref === 6 + FX && (j.op === 'layer' || j.op === 'drop')));

        /* no soft edges, or the map off the HUD: the effect layer is dropped */
        n = r.upMsgs.length;
        layout.hud = Object.assign({}, layout.hud, { fe: 0 });
        link.reconcile();
        await r.waitUp(n + 1);
        assert.ok(jsonOf(r.upMsgs, n).some((j) => j.ref === 6 + FX && j.op === 'drop'));
        assert.deepStrictEqual(link.fx, {});
    } finally {
        r.close();
    }
});

test('proxy: with waze-on-cluster 0.9.0 its HUD layer keeps its place until one is set here; nothing is copied', async () => {
    const { FX } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = { mode: 'both', native: true,
        hud: { x: 150, y: 90, w: 300, h: 150, opacity: 1, zoom: 2, rot: 0, fx: 0.5, fy: 0.5, fe: 0.2, placed: false },
        map: { x: 10, y: 20, w: 900, h: 400, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0, custom: true, placed: true } };
    const hudRig = await rig(layout);
    const mapRig = await rig(layout);
    try {
        /* the HUD feed: its own connection, the frame already scaled (vw x vh), placed by waze-on-cluster's app */
        hudRig.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 2, target: 'hud', x: 200, y: 140, w: 400, h: 176, vw: 400, vh: 176 }));
        hudRig.waze.write(frameMsg(2, 64, 5));
        await hudRig.waitUp(4);
        let msgs = jsonOf(hudRig.upMsgs, 0);
        const layers = msgs.filter((j) => j.op === 'layer' && j.kind === 'video');
        assert.strictEqual(layers.length, 1, 'one video layer, no copy for another display');
        assert.deepStrictEqual([layers[0].ref, layers[0].target, layers[0].x, layers[0].y, layers[0].w, layers[0].h, layers[0].vw],
            [2, 'hud', 200, 140, 400, 176, 400], 'its own place');
        assert.deepStrictEqual([layers[0].sx, layers[0].px, layers[0].py], [2, 200, 88], 'our zoom about the middle of waze\'s size');
        assert.ok(hudRig.upMsgs.filter((m) => m.type === 0x46).every((m) => m.body.readUInt32LE(0) === 2));
        const fx = msgs.find((j) => j.op === 'layer' && j.ref === 2 + FX);
        assert.deepStrictEqual([fx.x, fx.y, fx.w, fx.h], [200, 140, 400, 176], 'the soft edges are where waze put the map');
        const link = Array.from(hudRig.proxy.links)[0];
        assert.deepStrictEqual(hudRig.proxy.hudPlace(), { x: 200, y: 140, w: 400, h: 176 });

        /* its app moves the HUD map (a set with the new place): it goes on, and the soft edges follow */
        let n = hudRig.upMsgs.length;
        hudRig.waze.write(jsonMsg({ op: 'set', ref: 2, x: 220, y: 150, w: 400, h: 176 }));
        await hudRig.waitUp(n + 3);
        msgs = jsonOf(hudRig.upMsgs, n);
        const moved = msgs.filter((j) => j.op === 'set' && j.ref === 2 && j.x !== undefined);
        assert.ok(moved.length >= 1);
        assert.deepStrictEqual([moved[0].x, moved[0].y], [220, 150]);
        assert.ok(msgs.some((j) => j.op === 'set' && j.ref === 2 + FX && j.x === 220 && j.y === 150));
        assert.deepStrictEqual(hudRig.proxy.hudPlace(), { x: 220, y: 150, w: 400, h: 176 });

        /* a place set here takes over: our rect, and waze's moves are not passed on */
        n = hudRig.upMsgs.length;
        layout.hud = Object.assign({}, layout.hud, { placed: true });
        link.reconcile();
        await hudRig.waitUp(n + 3);
        assert.ok(jsonOf(hudRig.upMsgs, n).some((j) => (j.op === 'layer' || j.op === 'set') && j.ref === 2 && j.x === 150 && j.y === 90 && j.w === 300));
        n = hudRig.upMsgs.length;
        hudRig.waze.write(jsonMsg({ op: 'set', ref: 2, x: 500, y: 300, visible: 1 }));
        await hudRig.waitUp(n + 2);
        const after = jsonOf(hudRig.upMsgs, n).filter((j) => j.op === 'set' && j.ref === 2);
        assert.ok(after.length >= 1);
        assert.ok(after.every((j) => j.x === undefined || j.x === 150), 'waze\'s x is not passed on');
        assert.ok(after.some((j) => j.visible === 1));

        /* the cluster feed, on its own connection: placed as the cluster map is, not copied to the HUD */
        mapRig.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 1, target: 'map' }));
        await mapRig.waitUp(1);
        const m = jsonOf(mapRig.upMsgs, 0).filter((j) => j.op === 'layer');
        assert.strictEqual(m.length, 1);
        assert.deepStrictEqual([m[0].target, m[0].x, m[0].y, m[0].w, m[0].h], ['map', 10, 20, 900, 400]);

        /* the layout turning to an older waze-on-cluster (no HUD feed of its own) goes back to copying */
        layout.native = false;
        Array.from(mapRig.proxy.links)[0].reconcile();
        await mapRig.waitUp(4);
        assert.ok(jsonOf(mapRig.upMsgs, 0).some((j) => j.op === 'layer' && j.ref === 1 + DUP && j.target === 'hud'));
    } finally {
        hudRig.close();
        mapRig.close();
    }
});

test('proxy: while the EVA cluster shows, the HUD map and its soft edges are hidden, and shown again after; the cluster map is left alone', async () => {
    const { FX } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = { mode: 'hud', native: true, hide: 'hud',
        hud: { x: 150, y: 90, w: 300, h: 150, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0.2, placed: false },
        map: null };
    const r = await rig(layout);
    const m = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 2, target: 'hud', x: 200, y: 140, w: 400, h: 176, vw: 400, vh: 176, visible: 1 }));
        r.waze.write(frameMsg(2, 64, 5));
        await r.waitUp(4);
        let msgs = jsonOf(r.upMsgs, 0);
        assert.strictEqual(msgs.find((j) => j.op === 'layer' && j.ref === 2).visible, 0, 'the HUD layer is made hidden');
        assert.strictEqual(msgs.find((j) => j.op === 'layer' && j.ref === 2 + FX).visible, 0, 'and so are its soft edges');
        /* waze shows its map (a set with visible 1): it stays hidden */
        let n = r.upMsgs.length;
        r.waze.write(jsonMsg({ op: 'set', ref: 2, visible: 1 }));
        await r.waitUp(n + 2);
        const sets = jsonOf(r.upMsgs, n).filter((j) => j.op === 'set' && j.visible !== undefined);
        assert.ok(sets.length >= 1 && sets.every((j) => j.visible === 0), 'waze\'s visible 1 is not passed on');
        /* EVA goes: both are shown again */
        n = r.upMsgs.length;
        layout.hide = null;
        r.proxy.apply();
        await r.waitUp(n + 2);
        msgs = jsonOf(r.upMsgs, n);
        assert.ok(msgs.some((j) => j.op === 'set' && j.ref === 2 && j.visible === 1));
        assert.ok(msgs.some((j) => j.op === 'set' && j.ref === 2 + FX && j.visible === 1));
        /* the cluster's map is not a HUD layer */
        layout.hide = 'hud';
        m.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 1, target: 'map', visible: 1 }));
        await m.waitUp(1);
        assert.strictEqual(jsonOf(m.upMsgs, 0).find((j) => j.op === 'layer' && j.ref === 1).visible, 1);
    } finally {
        r.close();
        m.close();
    }
});

test('proxy: with hide "map" the cluster map gives way (EVA has its scene) and the HUD map stays', async () => {
    const layout = { mode: 'both', native: true, hide: 'map',
        hud: { x: 150, y: 90, w: 300, h: 150, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0, placed: false },
        map: null };
    const h = await rig(layout);
    const m = await rig(layout);
    try {
        h.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 2, target: 'hud', x: 200, y: 140, w: 400, h: 176, visible: 1 }));
        await h.waitUp(1);
        assert.strictEqual(jsonOf(h.upMsgs, 0).find((j) => j.op === 'layer' && j.ref === 2).visible, 1, 'the HUD layer is shown');
        m.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 1, target: 'map', visible: 1 }));
        await m.waitUp(1);
        assert.strictEqual(jsonOf(m.upMsgs, 0).find((j) => j.op === 'layer' && j.ref === 1).visible, 0, 'the cluster map layer is hidden');
        const n = m.upMsgs.length;
        layout.hide = null;
        m.proxy.apply();
        await m.waitUp(n + 1);
        assert.ok(jsonOf(m.upMsgs, n).some((j) => j.op === 'set' && j.ref === 1 && j.visible === 1), 'and shown again');
    } finally {
        h.close();
        m.close();
    }
});

test('proxy: panelMap puts the cluster map in the panel\'s scene at the given rectangle; the HUD layer, if any, stays; mode hud leaves it alone', async () => {
    const layout = { mode: 'map', native: true, hide: null, panelMap: { x: 508, y: 336, w: 594, h: 262 },
        hud: { x: 150, y: 90, w: 300, h: 150, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0, placed: false },
        map: { custom: true, x: 0, y: 0, w: 1088, h: 480, opacity: 0.8, zoom: 2, rot: 30, fx: 0.5, fy: 0.5 } };
    const r = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 3, target: 'map', class: 'content', x: 0, y: 0, w: 1088, h: 480, vw: 1088, vh: 480 }));
        r.waze.write(frameMsg(3, 64, 7));
        await r.waitUp(3);
        const l = jsonOf(r.upMsgs, 0).filter((j) => j.op === 'layer');
        assert.strictEqual(l.length, 1);
        assert.deepStrictEqual([l[0].ref, l[0].target, l[0].class, l[0].x, l[0].y, l[0].w, l[0].h], [3, 'panel', 'content', 508, 336, 594, 262]);
        assert.strictEqual(l[0].opacity, 0.8, 'the map\'s own brightness is kept');
        assert.deepStrictEqual([l[0].sx, l[0].sy, l[0].rotate], [1, 1, 0], 'no zoom or turn in the window');
        /* EVA goes: the map is made again on its own target */
        const n = r.upMsgs.length;
        layout.panelMap = null;
        r.proxy.apply();
        await r.waitUp(n + 3);
        const after = jsonOf(r.upMsgs, n);
        assert.ok(after.some((j) => j.op === 'drop') && after.some((j) => j.op === 'layer' && j.target === 'map'));
    } finally {
        r.close();
    }
    const h = await rig({ mode: 'hud', native: false, hide: null, panelMap: { x: 508, y: 336, w: 594, h: 262 }, hud: { x: 100, y: 50, w: 400, h: 176, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0 }, map: null });
    try {
        h.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 4, target: 'map', x: 0, y: 0, w: 1088, h: 480 }));
        h.waze.write(frameMsg(4, 64, 1));
        await h.waitUp(3);
        const l = jsonOf(h.upMsgs, 0).filter((j) => j.op === 'layer');
        assert.deepStrictEqual(l.map((j) => j.target), ['hud'], 'mode hud: the map is on the HUD only');
    } finally {
        h.close();
    }
});

test('proxy: panelMap with the owner\'s zoom, focus and brightness (set in the designer) is a layer with them', async () => {
    const layout = { mode: 'map', native: true, hide: null, map: null, hud: null,
        panelMap: { x: 508, y: 336, w: 594, h: 262, opacity: 0.6, zoom: 1.5, rot: 0, fx: 0.25, fy: 0.5 } };
    const r = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 3, target: 'map', class: 'content', x: 0, y: 0, w: 1088, h: 480, vw: 1088, vh: 480 }));
        r.waze.write(frameMsg(3, 64, 7));
        await r.waitUp(3);
        const l = jsonOf(r.upMsgs, 0).find((j) => j.op === 'layer');
        assert.deepStrictEqual([l.target, l.sx, l.sy, l.opacity], ['panel', 1.5, 1.5, 0.6]);
    } finally {
        r.close();
    }
});

test('proxy: every designer setting on the HUD map (size, place, zoom, turn, focus, brightness, soft edges) reaches the layers, also when EVA HUD Comfort holds it', async () => {
    const { FX } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = { mode: 'hud', native: true, hide: null, map: null,
        hud: { custom: true, placed: true, x: 242, y: 200, w: 350, h: 154, opacity: 0.5, zoom: 1.5, rot: 20, fx: 0.25, fy: 0.75, fe: 0.2 } };
    const r = await rig(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 2, target: 'hud', x: 200, y: 140, w: 400, h: 176, vw: 400, vh: 176, visible: 1 }));
        r.waze.write(frameMsg(2, 64, 5));
        await r.waitUp(4);
        const msgs = jsonOf(r.upMsgs, 0);
        const l = msgs.find((j) => j.op === 'layer' && j.ref === 2);
        assert.deepStrictEqual([l.x, l.y, l.w, l.h, l.sx, l.sy, l.rotate, l.opacity], [242, 200, 350, 154, 1.5, 1.5, 20, 0.5]);
        assert.ok(l.px >= 0 && l.py >= 0, 'the pivot of the focus is sent');
        const fe = msgs.find((j) => j.op === 'layer' && j.ref === 2 + FX);
        assert.ok(fe, 'the soft edges are an effect layer above the map');
        assert.deepStrictEqual([fe.x, fe.y, fe.w, fe.h, fe.rotate], [242, 200, 350, 154, 20]);
    } finally {
        r.close();
    }
});

/* helper: build a cluster-render F image frame (whole when rects is empty, else dirty rects) */
function imageFrameMsg(ref, frameId, rects, pixels) {
    const head = Buffer.alloc(14 + rects.length * 8);
    head.writeUInt32LE(ref, 0);
    head.writeUInt32LE(frameId >>> 0, 4);
    head.writeUInt32LE(0, 8);
    head.writeUInt16LE(rects.length, 12);
    rects.forEach((rc, i) => {
        const off = 14 + i * 8;
        head.writeUInt16LE(rc.x, off);
        head.writeUInt16LE(rc.y, off + 2);
        head.writeUInt16LE(rc.w, off + 4);
        head.writeUInt16LE(rc.h, off + 6);
    });
    return frame(0x46, Buffer.concat([head, pixels]));
}

/* two-way rig: captures both upstream messages (to cluster-render) and downstream events (to waze-on-cluster) */
function rig2(layout, opts) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hudproxy2-'));
    const upSock = path.join(dir, 'up.sock');
    const proxySock = path.join(dir, 'proxy.sock');
    const upMsgs = [], downMsgs = [];
    let upConn = null, onUp = () => {}, onDown = () => {};
    const upServer = net.createServer((c) => {
        upConn = c;
        const sp = new Splitter((m) => { upMsgs.push(m); onUp(); }, () => {});
        c.on('data', (d) => sp.push(d));
    });
    const proxy = new RenderProxy(Object.assign({ sock: proxySock, upstream: upSock, getLayout: () => layout }, opts || {}));
    return new Promise((resolve) => upServer.listen(upSock, () => {
        proxy.start(null);
        proxy.server.on('listening', () => {
            const waze = net.connect(proxySock);
            const dsp = new Splitter((m) => { downMsgs.push(m); onDown(); }, () => {});
            waze.on('data', (d) => dsp.push(d));
            waze.on('connect', () => {
                const waitConn = () => {
                    if (upConn) {
                        resolve({
                            waze, upConn, proxy, upMsgs, downMsgs,
                            waitUp(n) {
                                return new Promise((res, rej) => {
                                    const t = setTimeout(() => rej(new Error(`waitUp(${n}) timed out at ${upMsgs.length}`)), 1500);
                                    onUp = () => { if (upMsgs.length >= n) { clearTimeout(t); res(); } };
                                    onUp();
                                });
                            },
                            waitDown(n) {
                                return new Promise((res, rej) => {
                                    const t = setTimeout(() => rej(new Error(`waitDown(${n}) timed out at ${downMsgs.length}`)), 1500);
                                    onDown = () => { if (downMsgs.length >= n) { clearTimeout(t); res(); } };
                                    onDown();
                                });
                            },
                            close() {
                                waze.destroy();
                                if (upConn) { upConn.destroy(); }
                                proxy.server.close();
                                upServer.close();
                                fs.rmSync(dir, { recursive: true, force: true });
                            }
                        });
                    } else {
                        setTimeout(waitConn, 10);
                    }
                };
                waitConn();
            });
        });
    }));
}

test('proxy 0.21: hello strips shm_frames/bin_slot, tracks HUD canvas size, and repeat fans out to duplicate layers', async () => {
    let seenTargets = null;
    const layout = { mode: 'both', native: false, hud: { x: 20, y: 10, w: 300, h: 132, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0 }, map: null };
    const r = await rig2(layout, { onTargets: (t) => { seenTargets = t; } });
    try {
        r.upConn.write(jsonMsg({ ev: 'hello', proto: 1, backend: 'id7', targets: 'map:1088x480,panel:1920x720,hud:480x240',
            repeat: 1, fresh_ms: 1, shm_frames: 1, bin_slot: 1, host_card: 1 }));
        await r.waitDown(1);
        const hello = JSON.parse(r.downMsgs[0].body.toString());
        assert.strictEqual(hello.ev, 'hello');
        assert.strictEqual(hello.repeat, 1);
        assert.strictEqual(hello.fresh_ms, 1);
        assert.strictEqual(hello.host_card, 1);
        assert.ok(!hello.shm_frames, 'shm_frames stripped so waze-on-cluster uses F frames');
        assert.ok(!hello.bin_slot, 'bin_slot stripped');
        assert.deepStrictEqual(r.proxy.hudSize, { w: 480, h: 240 });
        assert.deepStrictEqual(seenTargets.hud, { w: 480, h: 240 });

        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 3, target: 'map', x: 0, y: 0, w: 1088, h: 480 }));
        await r.waitUp(2);
        const n = r.upMsgs.length;
        r.waze.write(jsonMsg({ op: 'repeat', ref: 3 }));
        await r.waitUp(n + 2);
        const reps = jsonOf(r.upMsgs, n).filter((j) => j.op === 'repeat');
        assert.deepStrictEqual(reps.map((j) => j.ref).sort(), [3, 3 + DUP].sort());
    } finally {
        r.close();
    }
});

test('proxy 0.21: mirrors cluster turn card image layer to HUD with blackBg plate transform, dirty-rect replay, live move and drop', async () => {
    const { CARD_HUD } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = {
        mode: 'both', native: true, hide: null, hudShown: true,
        hud: { x: 172, y: 140, w: 456, h: 202, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0.15, placed: true },
        map: null,
        hudCard: { on: true, placed: false, x: 238, y: 112, scale: 0.9, opacity: 0.85, blackBg: true, alone: false, position: 'top' }
    };
    const r = await rig2(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 1, target: 'map', x: 0, y: 0, w: 1088, h: 480, visible: 1 }));
        r.waze.write(jsonMsg({ op: 'layer', kind: 'image', ref: 2, target: 'map', class: 'content', z: 1,
            x: 364, y: 16, w: 360, h: 56, iw: 4, ih: 2, fps: 5, sampling: 'bilinear', contend: 0, guide_hold: 1, yield: 1 }));
        /* 4x2 RGBA image: pixel 0 = dark plate (16,20,28,224), pixel 1 = white arrow (255,255,255,255), rest dark plate */
        const px = Buffer.alloc(4 * 2 * 4);
        for (let i = 0; i < 8; i++) {
            px[i * 4] = 16; px[i * 4 + 1] = 20; px[i * 4 + 2] = 28; px[i * 4 + 3] = 224;
        }
        px[4] = 255; px[5] = 255; px[6] = 255; px[7] = 255;
        r.waze.write(imageFrameMsg(2, 1, [], px));
        await r.waitUp(5);

        const msgs = jsonOf(r.upMsgs, 0);
        const clusterCard = msgs.find((j) => j.op === 'layer' && j.ref === 2);
        const hudCard = msgs.find((j) => j.op === 'layer' && j.ref === 2 + CARD_HUD);
        assert.ok(clusterCard, 'cluster card forwarded');
        assert.ok(hudCard, 'HUD card mirrored');
        assert.strictEqual(hudCard.target, 'hud');
        assert.strictEqual(hudCard.kind, 'image');
        assert.strictEqual(hudCard.z, 5, 'above HUD map (z 0) and soft edges (z 1)');
        assert.strictEqual(hudCard.opacity, 0.85);
        assert.strictEqual(hudCard.contend, 0);
        assert.strictEqual(hudCard.yield, 1);
        assert.strictEqual(hudCard.sampling, 'bilinear');
        assert.deepStrictEqual([hudCard.iw, hudCard.ih], [4, 2]);
        assert.strictEqual(r.proxy.hasCard(), true);

        const hudFrames = r.upMsgs.filter((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        const clusterFrames = r.upMsgs.filter((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2);
        assert.strictEqual(hudFrames.length, 1);
        assert.strictEqual(clusterFrames.length, 1);
        /* cluster keeps original plate (16,20,28,224); HUD blackBg turns plate to (0,0,0,224) while keeping white bright */
        const cpx = clusterFrames[0].body.slice(14);
        const hpx = hudFrames[0].body.slice(14);
        assert.deepStrictEqual([cpx[0], cpx[1], cpx[2], cpx[3]], [16, 20, 28, 224]);
        assert.deepStrictEqual([hpx[0], hpx[1], hpx[2], hpx[3]], [0, 0, 0, 224]);
        assert.deepStrictEqual([hpx[4], hpx[5], hpx[6], hpx[7]], [255, 255, 255, 255]);

        /* dirty-rect update at (2, 1, 1, 1) with bright road pixel (200, 208, 220, 255) */
        let n = r.upMsgs.length;
        r.waze.write(imageFrameMsg(2, 2, [{ x: 2, y: 1, w: 1, h: 1 }], Buffer.from([200, 208, 220, 255])));
        await r.waitUp(n + 2);
        /* toggling HUD card off then on replays the full shadow buffer INCLUDING the dirty rect! */
        n = r.upMsgs.length;
        layout.hudCard = Object.assign({}, layout.hudCard, { on: false });
        r.proxy.apply();
        await r.waitUp(n + 1);
        assert.ok(jsonOf(r.upMsgs, n).some((j) => j.op === 'drop' && j.ref === 2 + CARD_HUD));

        n = r.upMsgs.length;
        layout.hudCard = Object.assign({}, layout.hudCard, { on: true, placed: true, x: 100, y: 50, blackBg: false });
        r.proxy.apply();
        await r.waitUp(n + 2);
        const reLayer = jsonOf(r.upMsgs, n).find((j) => j.op === 'layer' && j.ref === 2 + CARD_HUD);
        assert.ok(reLayer);
        assert.deepStrictEqual([reLayer.x, reLayer.y], [100, 50]);
        const reFrame = r.upMsgs.slice(n).find((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        assert.ok(reFrame, 'full shadow buffer replayed');
        assert.strictEqual(reFrame.body.readUInt16LE(12), 0, 'whole image replay');
        const rePx = reFrame.body.slice(14);
        /* pixel (2, 1) is index 6 -> byte 24..27; blackBg false preserves original plate & dirty pixel */
        assert.deepStrictEqual([rePx[0], rePx[1], rePx[2], rePx[3]], [16, 20, 28, 224]);
        assert.deepStrictEqual([rePx[24], rePx[25], rePx[26], rePx[27]], [200, 208, 220, 255]);

        /* live move is a set, not a drop */
        n = r.upMsgs.length;
        layout.hudCard = Object.assign({}, layout.hudCard, { x: 140, y: 60, opacity: 0.6 });
        r.proxy.apply();
        await r.waitUp(n + 1);
        const moved = jsonOf(r.upMsgs, n);
        assert.strictEqual(moved.length, 1);
        assert.strictEqual(moved[0].op, 'set');
        assert.deepStrictEqual([moved[0].ref, moved[0].x, moved[0].y, moved[0].opacity], [2 + CARD_HUD, 140, 60, 0.6]);

        /* drop ref 2 drops both cluster and HUD card */
        n = r.upMsgs.length;
        r.waze.write(jsonMsg({ op: 'drop', ref: 2 }));
        await r.waitUp(n + 2);
        const drops = jsonOf(r.upMsgs, n).filter((j) => j.op === 'drop').map((j) => j.ref).sort();
        assert.deepStrictEqual(drops, [2, 2 + CARD_HUD].sort());
        assert.strictEqual(r.proxy.hasCard(), false);
    } finally {
        r.close();
    }
});

test('proxy 0.21: virtualMap parks cluster feed (no cluster video/card sent to cluster-render) while still mirroring turn card to HUD', async () => {
    const { CARD_HUD } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = {
        mode: 'hud', native: true, virtualMap: true, hide: null, hudShown: true,
        hud: { x: 172, y: 140, w: 456, h: 202, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0, placed: true },
        map: null,
        hudCard: { on: true, placed: true, x: 220, y: 100, scale: 1, opacity: 1, blackBg: true, alone: false }
    };
    const r = await rig2(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 1, target: 'map', x: 0, y: 0, w: 1088, h: 480, visible: 1 }));
        r.waze.write(frameMsg(1, 64, 7));
        r.waze.write(jsonMsg({ op: 'repeat', ref: 1 }));
        await r.waitDown(2);
        const down = jsonOf(r.downMsgs, 0);
        assert.ok(down.some((j) => j.ev === 'target' && j.target === 'map' && j.state === 'parked'), 'waze told map is parked (unseen)');
        assert.ok(down.some((j) => j.ev === 'layer' && j.ref === 1 && j.state === 'waiting'), 'waze told layer is waiting (keeps card alive)');
        assert.strictEqual(r.upMsgs.length, 0, 'nothing for cluster map reached cluster-render');

        /* waze sends the turn card on the parked cluster connection: ONLY the HUD copy goes to cluster-render */
        const px = Buffer.alloc(4 * 2 * 4, 255);
        r.waze.write(jsonMsg({ op: 'layer', kind: 'image', ref: 2, target: 'map', x: 364, y: 16, w: 4, h: 2, iw: 4, ih: 2 }));
        r.waze.write(imageFrameMsg(2, 1, [], px));
        await r.waitUp(2);
        const layers = jsonOf(r.upMsgs, 0).filter((j) => j.op === 'layer');
        assert.strictEqual(layers.length, 1);
        assert.deepStrictEqual([layers[0].ref, layers[0].target], [2 + CARD_HUD, 'hud']);
        assert.ok(r.upMsgs.filter((m) => m.type === 0x46).every((m) => m.body.readUInt32LE(0) === 2 + CARD_HUD));

        /* switching virtualMap off restores cluster map + cluster card while keeping HUD card */
        const n = r.upMsgs.length;
        layout.virtualMap = false;
        r.proxy.apply();
        await r.waitUp(n + 4);
        const after = jsonOf(r.upMsgs, n).filter((j) => j.op === 'layer');
        assert.ok(after.some((j) => j.ref === 1 && j.target === 'map'), 'cluster video restored');
        assert.ok(after.some((j) => j.ref === 2 && j.target === 'map'), 'cluster card restored');
    } finally {
        r.close();
    }
});

test('proxy 0.21: HUD card alone claims HUD slot with contend 1; array hide hides HUD layers and keeps cluster card alive when hiding map', async () => {
    const { CARD_HUD } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = {
        mode: 'map', native: true, virtualMap: false, hide: null, hudShown: false,
        hud: { x: 172, y: 140, w: 456, h: 202, opacity: 1, zoom: 1, rot: 0, fx: 0, fy: 0, fe: 0, placed: true },
        map: null,
        hudCard: { on: true, placed: true, x: 220, y: 100, scale: 1, opacity: 1, blackBg: true, alone: true, keepShown: true }
    };
    const r = await rig2(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'video', ref: 1, target: 'map', visible: 1 }));
        r.waze.write(jsonMsg({ op: 'layer', kind: 'image', ref: 2, target: 'map', x: 364, y: 16, w: 4, h: 2, iw: 4, ih: 2 }));
        r.waze.write(imageFrameMsg(2, 1, [], Buffer.alloc(32, 255)));
        await r.waitUp(5);
        const hc = jsonOf(r.upMsgs, 0).find((j) => j.op === 'layer' && j.ref === 2 + CARD_HUD);
        assert.ok(hc);
        assert.strictEqual(hc.contend, 1, 'card alone contends for HUD slot');
        assert.strictEqual(hc.yield, 0, 'follows keepShown when alone');

        /* EVA Sport hides ['hud']: HUD card hides */
        let n = r.upMsgs.length;
        layout.hide = ['hud'];
        r.proxy.apply();
        await r.waitUp(n + 1);
        assert.ok(jsonOf(r.upMsgs, n).some((j) => j.op === 'set' && j.ref === 2 + CARD_HUD && j.visible === 0));

        /* EVA Sport hides ['map']: cluster-render's hidden event for ref 1 is rewritten to waiting so waze keeps card alive */
        layout.hide = ['map'];
        r.proxy.apply();
        await new Promise((res) => setTimeout(res, 50));
        const dn = r.downMsgs.length;
        r.upConn.write(jsonMsg({ ev: 'layer', ref: 1, state: 'hidden' }));
        await r.waitDown(dn + 2);
        const evs = jsonOf(r.downMsgs, dn);
        assert.ok(evs.some((j) => j.ev === 'layer' && j.ref === 1 && j.state === 'waiting'), 'hidden rewritten to waiting while HUD card needs it');
    } finally {
        r.close();
    }
});

test('proxy 0.21: explicit hudCard w and h override scale and update via live set', async () => {
    const { CARD_HUD } = require('../native/mgux-hud-ctl/renderproxy.js');
    const layout = {
        mode: 'both', native: true, virtualMap: false, hide: null, hudShown: true,
        hud: { x: 172, y: 140, w: 456, h: 202, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0, placed: true },
        map: null,
        hudCard: { on: true, placed: true, x: 100, y: 40, w: 420, h: 84, scale: 0.9, opacity: 1, blackBg: true, alone: false }
    };
    const r = await rig2(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'image', ref: 2, target: 'map', x: 364, y: 16, w: 360, h: 56, iw: 4, ih: 2 }));
        r.waze.write(imageFrameMsg(2, 1, [], Buffer.alloc(32, 255)));
        await r.waitUp(4);
        const hc = jsonOf(r.upMsgs, 0).find((j) => j.op === 'layer' && j.ref === 2 + CARD_HUD);
        assert.ok(hc);
        assert.deepStrictEqual([hc.x, hc.y, hc.w, hc.h], [100, 40, 420, 84]);

        const n = r.upMsgs.length;
        layout.hudCard = Object.assign({}, layout.hudCard, { w: 300, h: 64 });
        r.proxy.apply();
        await r.waitUp(n + 1);
        const sets = jsonOf(r.upMsgs, n);
        assert.strictEqual(sets.length, 1);
        assert.strictEqual(sets[0].op, 'set');
        assert.deepStrictEqual([sets[0].ref, sets[0].w, sets[0].h], [2 + CARD_HUD, 300, 64]);
    } finally {
        r.close();
    }
});

test('proxy 0.21: hudCard bgColor and fgColor recolor plate and text cleanly (including clear borderless mode) and replay live', async () => {
    const { CARD_HUD, hudCardPixels } = require('../native/mgux-hud-ctl/renderproxy.js');
    /* 3 pixels: plate (16,20,28,224), white arrow (255,255,255,255), transparent corner (0,0,0,0) */
    const sample = Buffer.from([16, 20, 28, 224, 255, 255, 255, 255, 0, 0, 0, 0]);

    const navyAmber = hudCardPixels(sample, 'navy', 'amber');
    assert.deepStrictEqual([...navyAmber.slice(0, 4)], [10, 40, 96, 224], 'plate recolored to navy keeping alpha');
    assert.deepStrictEqual([...navyAmber.slice(4, 8)], [255, 168, 28, 255], 'white text recolored to BMW amber');
    assert.deepStrictEqual([...navyAmber.slice(8, 12)], [0, 0, 0, 0], 'transparent corner stays transparent');

    const clearGreen = hudCardPixels(sample, 'clear', 'green');
    assert.strictEqual(clearGreen[3], 0, 'clear mode strips plate alpha to 0');
    assert.deepStrictEqual([...clearGreen.slice(4, 8)], [64, 240, 128, 255], 'clear mode keeps crisp green foreground');

    const whiteBlack = hudCardPixels(sample, 'white', 'black');
    assert.deepStrictEqual([...whiteBlack.slice(0, 4)], [240, 244, 248, 224], 'white daylight plate');
    assert.deepStrictEqual([...whiteBlack.slice(4, 8)], [16, 18, 22, 255], 'black text on white plate');

    /* live proxy recolor without dropping layer */
    const layout = {
        mode: 'both', native: true, virtualMap: false, hide: null, hudShown: true,
        hud: { x: 172, y: 140, w: 456, h: 202, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0, placed: true },
        map: null,
        hudCard: { on: true, placed: true, x: 100, y: 40, scale: 1, opacity: 1, bgColor: 'navy', fgColor: 'yellow', blackBg: false, alone: false }
    };
    const r = await rig2(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'image', ref: 2, target: 'map', x: 364, y: 16, w: 2, h: 1, iw: 2, ih: 1 }));
        r.waze.write(imageFrameMsg(2, 1, [], Buffer.from([16, 20, 28, 224, 255, 255, 255, 255])));
        await r.waitUp(4);
        const f1 = r.upMsgs.find((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        assert.ok(f1);
        assert.deepStrictEqual([...f1.body.slice(14, 18)], [10, 40, 96, 224]);
        assert.deepStrictEqual([...f1.body.slice(18, 22)], [255, 232, 48, 255]);

        const n = r.upMsgs.length;
        layout.hudCard = Object.assign({}, layout.hudCard, { bgColor: 'clear', fgColor: 'green' });
        r.proxy.apply();
        await r.waitUp(n + 1);
        assert.ok(!jsonOf(r.upMsgs, n).some((j) => j.op === 'drop'), 'live recolor does not drop the layer');
        const f2 = r.upMsgs.slice(n).find((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        assert.ok(f2, 'recolored shadow buffer replayed live');
        assert.strictEqual(f2.body[17], 0, 'plate alpha stripped in clear mode');
        assert.deepStrictEqual([...f2.body.slice(18, 22)], [64, 240, 128, 255]);
    } finally {
        r.close();
    }
});

test('proxy 0.21: hudCard showTime=false detects divider, strips time segment cleanly with rounded right corners, and toggles live', async () => {
    const { CARD_HUD, findCardDivider, stripCardTime, hudCardPixels } = require('../native/mgux-hud-ctl/renderproxy.js');

    /* Build a synthetic turn_card.cpp-accurate card (w x h): plate (16,20,28,224), arrow at x=20,
     * vertical divider (96,102,112,255) at divX, and white ETA text at x = divX + 20 */
    const makeCard = (w, h, divX) => {
        const buf = Buffer.alloc(w * h * 4);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const o = (y * w + x) * 4;
                buf[o] = 16; buf[o + 1] = 20; buf[o + 2] = 28; buf[o + 3] = 224;
            }
        }
        /* white arrow pixel at (20, 20) */
        const ao = (20 * w + 20) * 4;
        buf[ao] = 255; buf[ao + 1] = 255; buf[ao + 2] = 255; buf[ao + 3] = 255;
        if (divX > 0) {
            const y0 = h <= 40 ? 7 : 10, y1 = h <= 40 ? 28 : h - 10;
            for (let y = y0; y < y1; y++) {
                const o = (y * w + divX) * 4;
                buf[o] = 96; buf[o + 1] = 102; buf[o + 2] = 112; buf[o + 3] = 255;
            }
            /* white ETA pixel to the right of divider */
            const eo = (20 * w + divX + 20) * 4;
            buf[eo] = 255; buf[eo + 1] = 255; buf[eo + 2] = 255; buf[eo + 3] = 255;
        }
        return buf;
    };

    const pxAt = (buf, w, x, y) => {
        const o = (y * w + x) * 4;
        return [buf[o], buf[o + 1], buf[o + 2], buf[o + 3]];
    };

    /* standard 360x56 card with divider at x=260 */
    const std = makeCard(360, 56, 260);
    assert.strictEqual(findCardDivider(std, 360, 56), 260, 'detects standard 360x56 divider');
    const stripped = stripCardTime(std, 360, 56);
    const shift = Math.floor((360 - 260) / 2); // 50
    assert.deepStrictEqual(pxAt(stripped, 360, 0, 20), [0, 0, 0, 0], 'left margin outside centered pill is transparent');
    assert.deepStrictEqual(pxAt(stripped, 360, 20 + shift, 20), [255, 255, 255, 255], 'arrow preserved and centered');
    assert.deepStrictEqual(pxAt(stripped, 360, 260 + shift, 20), [0, 0, 0, 0], 'divider and ETA stripped to transparent');
    assert.deepStrictEqual(pxAt(stripped, 360, 259 + shift, 0), [0, 0, 0, 0], 'new top-right corner is cleanly rounded');
    assert.deepStrictEqual(pxAt(stripped, 360, 259 + shift, 28), [16, 20, 28, 224], 'middle of new right edge stays solid plate');

    /* compact 360x34 card with divider at x=240 */
    const cmp = makeCard(360, 34, 240);
    assert.strictEqual(findCardDivider(cmp, 360, 34), 240, 'detects compact 360x34 divider');
    /* slate+white still strips time when showTime=false */
    const cmpOut = hudCardPixels(cmp, 'slate', 'white', { w: 360, h: 34, showTime: false });
    const cShift = Math.floor((360 - 240) / 2);
    assert.deepStrictEqual(pxAt(cmpOut, 360, 20 + cShift, 20), [255, 255, 255, 255]);
    assert.deepStrictEqual(pxAt(cmpOut, 360, 240 + cShift, 20), [0, 0, 0, 0]);

    /* navy+amber with showTime=false recolors trimmed pill cleanly */
    const colOut = hudCardPixels(std, 'navy', 'amber', { w: 360, h: 56, showTime: false });
    assert.deepStrictEqual(pxAt(colOut, 360, 20 + shift, 20), [255, 168, 28, 255], 'arrow recolored amber');
    assert.deepStrictEqual(pxAt(colOut, 360, 100 + shift, 20), [10, 40, 96, 224], 'trimmed plate recolored navy');
    assert.deepStrictEqual(pxAt(colOut, 360, 280 + shift, 20), [0, 0, 0, 0], 'stripped area stays transparent');

    /* card without divider is untouched */
    const noDiv = makeCard(360, 56, 0);
    assert.strictEqual(findCardDivider(noDiv, 360, 56), -1);
    assert.strictEqual(stripCardTime(noDiv, 360, 56), noDiv);

    /* live proxy toggle: showTime true -> false -> true without dropping layer, and dirty rects work while false */
    const layout = {
        mode: 'both', native: true, virtualMap: false, hide: null, hudShown: true,
        hud: { x: 172, y: 140, w: 456, h: 202, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5, fe: 0, placed: true },
        map: null,
        hudCard: { on: true, placed: true, x: 100, y: 40, scale: 1, opacity: 1, bgColor: 'black', fgColor: 'white', showTime: true, alone: false }
    };
    const r = await rig2(layout);
    try {
        r.waze.write(jsonMsg({ op: 'layer', kind: 'image', ref: 2, target: 'map', x: 364, y: 16, w: 360, h: 56, iw: 360, ih: 56 }));
        r.waze.write(imageFrameMsg(2, 1, [], std));
        await r.waitUp(4);
        const f1 = r.upMsgs.find((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        assert.deepStrictEqual(pxAt(f1.body.slice(14), 360, 280, 20), [255, 255, 255, 255], 'ETA visible while showTime=true');

        /* toggle showTime -> false live */
        const n1 = r.upMsgs.length;
        layout.hudCard = Object.assign({}, layout.hudCard, { showTime: false });
        r.proxy.apply();
        await r.waitUp(n1 + 1);
        assert.ok(!jsonOf(r.upMsgs, n1).some((j) => j.op === 'drop'), 'toggling showTime does not drop layer');
        const f2 = r.upMsgs.slice(n1).find((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        assert.ok(f2, 'replays trimmed frame live');
        assert.deepStrictEqual(pxAt(f2.body.slice(14), 360, 20 + shift, 20), [255, 255, 255, 255], 'centered arrow visible');
        assert.deepStrictEqual(pxAt(f2.body.slice(14), 360, 280 + shift, 20), [0, 0, 0, 0], 'ETA hidden');

        /* dirty rect update while showTime=false still emits trimmed whole frame */
        const n2 = r.upMsgs.length;
        const patch = Buffer.from([255, 255, 255, 255]);
        r.waze.write(imageFrameMsg(2, 2, [{ x: 30, y: 20, w: 1, h: 1 }], patch));
        await r.waitUp(n2 + 2);
        const f3 = r.upMsgs.slice(n2).find((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        assert.strictEqual(f3.body.readUInt16LE(12), 0, 'dirty rect forwarded as whole trimmed frame when showTime=false');
        assert.deepStrictEqual(pxAt(f3.body.slice(14), 360, 30 + shift, 20), [255, 255, 255, 255], 'dirty pixel applied at centered position');

        /* toggle showTime back -> true live */
        const n3 = r.upMsgs.length;
        layout.hudCard = Object.assign({}, layout.hudCard, { showTime: true });
        r.proxy.apply();
        await r.waitUp(n3 + 1);
        const f4 = r.upMsgs.slice(n3).find((m) => m.type === 0x46 && m.body.readUInt32LE(0) === 2 + CARD_HUD);
        assert.deepStrictEqual(pxAt(f4.body.slice(14), 360, 280, 20), [255, 255, 255, 255], 'ETA restored live');
    } finally {
        r.close();
    }
});


