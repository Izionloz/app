// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * hudclient - the designer's link to the mgux-hud-ctl helper (/dev/shm/mgux-hud/ctl.sock, newline JSON).
 * It keeps the helper's last state, sends absolute `rect` changes at most every SEND_MS (a finger drag makes
 * many), and falls back to a local demo state when the helper is not there, so the page still draws.
 * Node 8 compatible.
 */
'use strict';

const net = require('net');

const HELPER_PATH = '/dev/shm/mgux-hud/ctl.sock';
const RETRY_MS = 1000;
const SEND_MS = 60;
const CANVAS = { hud: { w: 800, h: 480 }, map: { w: 1088, h: 480 } };
const MIN_W = 40, MIN_H = 20;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function demoRect(which) {
    const c = CANVAS[which];
    return which === 'hud' ? { custom: false, x: 172, y: 140, w: 456, h: 202, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 }
        : { custom: false, x: 0, y: 0, w: c.w, h: c.h, opacity: 1, zoom: 1, rot: 0, fx: 0.5, fy: 0.5 };
}

function demoCard(hud) {
    const mr = hud || demoRect('hud');
    const cw = mr.canvasW || CANVAS.hud.w, ch = mr.canvasH || CANVAS.hud.h;
    const scale = cw <= 500 ? 0.75 : 0.9;
    const iw = 360, ih = 56;
    const w = clamp(Math.round(iw * scale), 40, cw);
    const h = clamp(Math.round(ih * scale), 16, ch);
    return {
        mode: 'with_map', placed: false,
        x: clamp(Math.round(mr.x + (mr.w - w) / 2), 0, Math.max(0, cw - w)),
        y: clamp(Math.round(mr.y + 8), 0, Math.max(0, ch - h)),
        w, h, iw, ih, sized: false, canvasW: cw, canvasH: ch,
        scale, scalePct: Math.round(scale * 100),
        opacity: 1, bright: 100, bgColor: 'black', fgColor: 'white', blackBg: true, showTime: true, active: false
    };
}

class HudClient {
    constructor(opts) {
        const o = opts || {};
        this.path = o.path || HELPER_PATH;
        this.log = o.log || { info() {}, warn() {} };
        this.hs = null;
        this.sock = null;
        this.ready = false;
        this.buf = '';
        this.timer = null;
        this.wanted = false;
        this.pend = { hud: null, map: null };
        this.pendCard = null;
        this.sendTimer = null;
        const hud = demoRect('hud');
        this.demo = { mode: 'hud', hud, map: demoRect('map'), hudCard: demoCard(hud) };
        if (typeof process !== 'undefined' && process.env && process.env.HUDD_DEMO) {
            try { const d = JSON.parse(process.env.HUDD_DEMO); this.demo = Object.assign(this.demo, d); } catch (e) { /* a preview aid only */ }
        }
        this.onChange = null;
    }

    open() {
        this.wanted = true;
        this._connect();
    }

    close() {
        this.wanted = false;
        clearTimeout(this.timer);
        clearTimeout(this.sendTimer);
        this.sendTimer = null;
        this.pend = { hud: null, map: null };
        this.pendCard = null;
        const s = this.sock;
        this.sock = null;
        this.ready = false;
        if (s) {
            s.removeAllListeners('data');
            s.on('error', () => {});
            s.destroy();
        }
    }

    connected() {
        return this.ready && !!this.hs;
    }

    /* whether the helper is there, and what it says about the saved settings */
    info() {
        const live = this.connected();
        const hc = live && this.hs.hudCard ? this.hs.hudCard : this.demo.hudCard;
        return { live, loaded: live ? this.hs.loaded : null, savedAt: live ? this.hs.savedAt : null,
            connections: live ? this.hs.connections : null, note: live ? this.hs.note : '', mode: live ? this.hs.mode : this.demo.mode,
            waze: live ? this.hs.waze : null, virtualMap: live ? !!this.hs.virtualMap : false,
            hudCardMode: hc ? hc.mode : 'with_map' };
    }

    /* the state to draw: the helper's, else the local demo */
    state() {
        const s = this.connected() ? this.hs : this.demo;
        const hud = Object.assign({ canvasW: 800, canvasH: 480 }, s.hud);
        const map = Object.assign({ canvasW: 1088, canvasH: 480 }, s.map);
        const baseCard = demoCard(hud);
        const hudCard = Object.assign(baseCard, { canvasW: hud.canvasW, canvasH: hud.canvasH }, s.hudCard || {});
        return { mode: s.mode, hud, map, hudCard };
    }

    _connect() {
        if (!this.wanted || this.sock) {
            return;
        }
        const s = net.connect(this.path);
        this.sock = s;
        s.setEncoding('utf8');
        s.on('connect', () => { this.ready = true; this._changed(); });
        s.on('data', (d) => {
            this.buf += d;
            if (this.buf.length > 65536 && this.buf.indexOf('\n') < 0) {
                this.buf = '';
            }
            let i;
            while ((i = this.buf.indexOf('\n')) >= 0) {
                const line = this.buf.slice(0, i);
                this.buf = this.buf.slice(i + 1);
                try {
                    const m = JSON.parse(line);
                    if (m.ev === 'state') {
                        this.hs = m;
                        this._changed();
                    }
                } catch (e) { /* ignored */ }
            }
        });
        s.on('error', () => {});
        s.on('close', () => {
            if (this.sock === s) {
                this.sock = null;
                this.ready = false;
                this.hs = null;
                this._changed();
                if (this.wanted && !this.timer) {
                    this.timer = setTimeout(() => { this.timer = null; this._connect(); }, RETRY_MS);
                }
            }
        });
    }

    _changed() {
        if (this.onChange) {
            this.onChange();
        }
    }

    _send(obj) {
        if (this.ready) {
            this.sock.write(`${JSON.stringify(obj)}\n`);
        }
    }

    _scheduleSend() {
        if (!this.sendTimer) {
            this.sendTimer = setTimeout(() => {
                this.sendTimer = null;
                ['hud', 'map'].forEach((w) => {
                    if (this.pend[w]) {
                        this._send(Object.assign({ cmd: 'rect', which: w }, this.pend[w]));
                        this.pend[w] = null;
                    }
                });
                if (this.pendCard) {
                    this._send(Object.assign({ cmd: 'card' }, this.pendCard));
                    this.pendCard = null;
                }
            }, SEND_MS);
        }
    }

    setMode(mode) {
        if (this.connected()) {
            this._send({ cmd: 'set', mode });
        } else {
            this.demo.mode = mode;
        }
    }

    /* absolute values for one display; bursts are merged and sent every SEND_MS */
    rect(which, patch) {
        const cur = this.state()[which];
        // the screen follows the finger at once, ahead of the helper's answer
        const local = Object.assign({}, cur, patch, { custom: true });
        const c = { w: cur.canvasW || CANVAS[which].w, h: cur.canvasH || CANVAS[which].h };
        local.w = clamp(local.w, MIN_W, c.w);
        local.h = clamp(local.h, MIN_H, c.h);
        local.x = clamp(local.x, 0, c.w - local.w);
        local.y = clamp(local.y, 0, c.h - local.h);
        const target = this.connected() ? this.hs : this.demo;
        target[which] = Object.assign({}, target[which], local);
        if (!this.connected()) {
            /* demo only: nothing is queued, or a later connection would send these old changes */
            if (which === 'hud' && this.demo.hudCard && !this.demo.hudCard.placed) {
                const hc = this.demo.hudCard;
                hc.x = clamp(Math.round(local.x + (local.w - hc.w) / 2), 0, Math.max(0, c.w - hc.w));
                hc.y = clamp(Math.round(local.y + 8), 0, Math.max(0, c.h - hc.h));
            }
            return;
        }
        this.pend[which] = Object.assign(this.pend[which] || {}, patch);
        this._scheduleSend();
    }

    /* HUD turn card overlay settings; bursts merge and send at most every SEND_MS */
    card(patch) {
        const st = this.state();
        const cur = st.hudCard;
        const c = { w: cur.canvasW || CANVAS.hud.w, h: cur.canvasH || CANVAS.hud.h };
        const iw = cur.iw || 360;
        const ih = cur.ih || 56;
        const sizedPatch = patch.w !== undefined || patch.h !== undefined;
        const scale = clamp(patch.scale !== undefined ? patch.scale : cur.scale, 0.5, 1.8);
        let w, h, sized;
        if (sizedPatch) {
            w = clamp(Math.round(patch.w !== undefined ? patch.w : cur.w), MIN_W, c.w);
            h = clamp(Math.round(patch.h !== undefined ? patch.h : cur.h), 16, c.h);
            sized = true;
        } else if (patch.scale !== undefined) {
            w = clamp(Math.round(iw * scale), MIN_W, c.w);
            h = clamp(Math.round(ih * scale), 16, c.h);
            sized = false;
        } else {
            w = cur.w;
            h = cur.h;
            sized = !!cur.sized;
        }
        const placed = patch.placed === false ? false : (cur.placed || patch.x !== undefined || patch.y !== undefined);
        let x, y;
        if (placed) {
            x = clamp(Math.round(patch.x !== undefined ? patch.x : cur.x), 0, Math.max(0, c.w - w));
            y = clamp(Math.round(patch.y !== undefined ? patch.y : cur.y), 0, Math.max(0, c.h - h));
        } else {
            const mr = st.hud;
            x = clamp(Math.round(mr.x + (mr.w - w) / 2), 0, Math.max(0, c.w - w));
            y = clamp(Math.round(mr.y + 8), 0, Math.max(0, c.h - h));
        }
        const opacity = clamp(patch.opacity !== undefined ? patch.opacity : cur.opacity, 0.1, 1);
        const bgColor = typeof patch.bgColor === 'string'
            ? patch.bgColor
            : (typeof patch.blackBg === 'boolean' ? (patch.blackBg ? 'black' : 'slate') : (cur.bgColor || (cur.blackBg === false ? 'slate' : 'black')));
        const fgColor = typeof patch.fgColor === 'string' ? patch.fgColor : (cur.fgColor || 'white');
        const blackBg = bgColor === 'black';
        const showTime = typeof patch.showTime === 'boolean' ? patch.showTime : cur.showTime !== false;
        const local = Object.assign({}, cur, {
            mode: patch.mode !== undefined ? patch.mode : cur.mode,
            placed, x, y, w, h, iw, ih, sized, scale, scalePct: Math.round(scale * 100),
            opacity, bright: Math.round(opacity * 100),
            bgColor, fgColor, blackBg, showTime
        });
        const target = this.connected() ? this.hs : this.demo;
        target.hudCard = local;
        if (!this.connected()) {
            return;
        }
        this.pendCard = Object.assign(this.pendCard || {}, patch);
        if (patch.scale !== undefined && !sizedPatch) {
            delete this.pendCard.w;
            delete this.pendCard.h;
        } else if (sizedPatch && patch.scale === undefined) {
            delete this.pendCard.scale;
        }
        if (patch.bgColor !== undefined) {
            delete this.pendCard.blackBg;
        } else if (patch.blackBg !== undefined) {
            delete this.pendCard.bgColor;
        }
        this._scheduleSend();
    }

    /* forward a waze-on-cluster 0.21 control setting through mgux-hud-ctl */
    wazeCmd(patch) {
        if (this.connected()) {
            this._send(Object.assign({ cmd: 'waze' }, patch));
        }
    }

    centre(which) {
        if (this.connected()) {
            this._send({ cmd: 'centre', which });
        } else if (which === 'card') {
            this.card({ placed: false });
        } else {
            const r = this.demo[which], c = CANVAS[which];
            r.x = Math.round((c.w - r.w) / 2);
            r.y = Math.round((c.h - r.h) / 2);
        }
    }

    reset(which) {
        if (this.connected()) {
            this._send({ cmd: 'reset', which });
        } else if (which === 'card') {
            this.demo.hudCard = demoCard(this.demo.hud);
        } else {
            this.demo[which] = demoRect(which);
        }
    }
}

module.exports = { HudClient, CANVAS, MIN_W, MIN_H };