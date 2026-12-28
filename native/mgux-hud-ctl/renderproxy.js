// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * renderproxy - sits between waze-on-cluster and cluster-render so the map's
 * display and rectangle can change while the map runs (no restart, so CarPlay's
 * stream is never cut), and so the same map can be on the cluster and the HUD
 * at once.
 *
 * waze-on-cluster is started with render_socket = the proxy's socket. The
 * proxy speaks cluster-render's protocol (PROTOCOL.md: u32 length LE | u8 type |
 * body; J = JSON, F = frame, M = mesh) to both sides and passes every message
 * through unchanged except for the map's video layer:
 *   - waze's `layer` for its video layer is not forwarded as it is: the proxy
 *     creates the layer(s) itself, on the target(s) and in the rectangle(s) the
 *     settings ask for (mode map | hud | both), and drops/re-creates them when
 *     the settings change; a rectangle change is a `set`;
 *   - waze's `set` for that layer keeps its fields except x, y, w, h;
 *   - every frame (F) for that layer is sent to each of its layers, the last
 *     one is kept and replayed into a layer made later;
 *   - `drop` drops all of them; events about the extra layer are not passed on.
 * Node 8 compatible.
 */
'use strict';

const net = require('net');
const fs = require('fs');

const DUP = 1000000;                 /* the second layer's ref = the map's ref + DUP */
const FX = 2 * DUP;                  /* a map layer's soft-edge layer: its ref + FX */
const CARD_HUD = 3 * DUP;            /* the turn card mirrored onto the HUD: card's ref + CARD_HUD */
/* The soft edges: an effect layer just above the HUD map, black, opaque at the map's sides and clear inside it
 * (u_f: the fade's width as a part of the width and height). The renderer blends quads with their alpha, and
 * black is no light on the HUD, so the map fades into the glass instead of ending in a square. */
const FEATHER_FS = [
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform vec2 u_f;',
    'void main() {',
    '    vec2 f = max(u_f, vec2(0.0001));',
    '    float ax = min(smoothstep(0.0, f.x, v_uv.x), smoothstep(0.0, f.x, 1.0 - v_uv.x));',
    '    float ay = min(smoothstep(0.0, f.y, v_uv.y), smoothstep(0.0, f.y, 1.0 - v_uv.y));',
    '    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0 - ax * ay);',
    '}'
].join('\n');
const MAX_MSG = 5529664 + 64;
const HIGH_WATER = 2 * MAX_MSG;      /* bytes queued for cluster-render before waze is paused */
const HUD = 'hud', MAP = 'map';
/* A moved or resized layer gets a `set` with its new place: cluster-render's `set` takes x/y/w/h and re-places
 * the layer (server.cpp apply() -> Compositor::changed() -> VideoLayer::place()), so the map follows a drag
 * without a blink. HUDCTL_LIVE_SET=0 (an older cluster-render that does not) drops and re-makes it instead. */
const liveSet = () => process.env.HUDCTL_LIVE_SET !== '0';

/* the layer's brightness: a display's opacity setting, 1 when it has none */
function opacityOf(rect) {
    return rect && typeof rect.opacity === 'number' ? rect.opacity : 1;
}

function zoomOf(rect) {
    return rect && typeof rect.zoom === 'number' ? rect.zoom : 1;
}

function rotOf(rect) {
    return rect && typeof rect.rot === 'number' ? rect.rot : 0;
}

function focusOf(rect, k) {
    return rect && typeof rect[k] === 'number' ? rect[k] : 0.5;
}

/* cluster-render scales and turns a layer about its pivot (px, py; the rect's centre by default). For the
 * focus f (0-1, a point of the picture) to show in the middle at zoom z, the pivot p has p + z (f - p) = 0.5,
 * so p = (z f - 0.5) / (z - 1). It is held to 0-1 (the rect): there a zoom >= 1 still fills the rect, so a
 * focus near the picture's edge goes as near the middle as it can. A zoom of 1 or less turns about the middle. */
function pivot(z, f) {
    if (z <= 1.001) {
        return 0.5;
    }
    return Math.max(0, Math.min(1, (z * f - 0.5) / (z - 1)));
}

function frame(type, bodyBuf) {
    const head = Buffer.alloc(5);
    head.writeUInt32LE(bodyBuf.length + 1, 0);
    head.writeUInt8(type, 4);
    return Buffer.concat([head, bodyBuf]);
}

function jsonMsg(obj) {
    return frame(0x4A, Buffer.from(JSON.stringify(obj), 'utf8'));
}

/* Parses cluster-render's hello targets string ("map:1088x480,panel:1920x720,hud:800x480"). */
function parseTargets(str) {
    const out = {};
    if (typeof str !== 'string') {
        return out;
    }
    str.split(',').forEach((part) => {
        const m = /^([^:]+):(\d+)x(\d+)$/.exec(part.trim());
        if (m) {
            out[m[1]] = { w: Number(m[2]), h: Number(m[3]) };
        }
    });
    return out;
}

const CARD_BG_RGB = {
    black: [0, 0, 0],
    clear: null,
    slate: [16, 20, 28],
    navy: [10, 40, 96],
    green: [12, 68, 36],
    red: [108, 14, 20],
    amber: [120, 52, 8],
    purple: [62, 18, 102],
    white: [240, 244, 248]
};
const CARD_FG_RGB = {
    white: [255, 255, 255],
    amber: [255, 168, 28],
    yellow: [255, 232, 48],
    green: [64, 240, 128],
    cyan: [64, 224, 255],
    blue: [92, 168, 255],
    red: [255, 72, 72],
    magenta: [255, 108, 228],
    black: [16, 18, 22]
};
const PLATE_LUM = 0.299 * 16 + 0.587 * 20 + 0.114 * 28;

function isDividerPx(src, o) {
    return Math.abs(src[o] - 96) <= 3 && Math.abs(src[o + 1] - 102) <= 3 && Math.abs(src[o + 2] - 112) <= 3 && src[o + 3] >= 250;
}

/* Locates waze-on-cluster's 1-px vertical grey divider (96, 102, 112, 255) separating the turn/road text from the
 * arrival/remaining time segment on the right. Works for both standard (56 px: y 10..45) and compact (34 px: y 7..27)
 * turn cards at any width (300..360 px). Returns divider x or -1 if no arrival time segment is present. */
function findCardDivider(src, iw, ih) {
    if (!src || iw < 80 || ih < 24 || src.length < iw * ih * 4) {
        return -1;
    }
    const compact = ih <= 40;
    const y0 = compact ? 7 : 10;
    const y1 = compact ? Math.min(ih - 6, 28) : ih - 10;
    if (y1 - y0 < 12) {
        return -1;
    }
    const midY = (y0 + y1) >> 1;
    const minX = Math.max(56, Math.floor(iw * 0.35));
    for (let x = iw - 16; x >= minX; x--) {
        if (!isDividerPx(src, (midY * iw + x) * 4)) {
            continue;
        }
        if (isDividerPx(src, (midY * iw + (x - 1)) * 4)) {
            continue;
        }
        if (y0 > 0 && isDividerPx(src, ((y0 - 1) * iw + x) * 4)) {
            continue;
        }
        if (y1 < ih && isDividerPx(src, (y1 * iw + x) * 4)) {
            continue;
        }
        let ok = true;
        for (let y = y0; y < y1; y++) {
            if (!isDividerPx(src, (y * iw + x) * 4)) {
                ok = false;
                break;
            }
        }
        if (ok) {
            return x;
        }
    }
    return -1;
}

/* Strips the divider and right-side arrival/remaining time segment from a turn card RGBA8 frame, smoothly re-rounds
 * the new right corners to match turn_card.cpp's radius, and centers the trimmed pill inside the iw x ih texture so
 * the text never stretches and stays centered over the HUD. Returns src unchanged if no divider is present. */
function stripCardTime(src, iw, ih) {
    const divX = findCardDivider(src, iw, ih);
    if (divX < 0) {
        return src;
    }
    const cutW = divX;
    const rad = ih <= 40 ? 10 : 12;
    const shift = Math.max(0, Math.floor((iw - cutW) / 2));
    const out = Buffer.alloc(src.length);
    for (let y = 0; y < ih; y++) {
        const fy = y + 0.5;
        const inCornerY = fy < rad || fy > ih - rad;
        const cy = fy < rad ? rad : ih - rad;
        const rowOff = y * iw;
        for (let x = 0; x < cutW; x++) {
            const sOff = (rowOff + x) * 4;
            let a = src[sOff + 3];
            if (a === 0) {
                continue;
            }
            if (inCornerY && x >= cutW - rad) {
                const dx = (x + 0.5) - (cutW - rad);
                const dy = fy - cy;
                const cov = Math.max(0, Math.min(1, rad - Math.sqrt(dx * dx + dy * dy) + 0.5));
                a = Math.round(a * cov);
                if (a <= 0) {
                    continue;
                }
            }
            const dOff = (rowOff + x + shift) * 4;
            out[dOff] = src[sOff];
            out[dOff + 1] = src[sOff + 1];
            out[dOff + 2] = src[sOff + 2];
            out[dOff + 3] = a;
        }
    }
    return out;
}

/* Recolors waze-on-cluster's monochrome turn card (dark-slate plate (16, 20, 28) with white/grey arrows and text)
 * into any background color (including pure black for HUD glass or 'clear' for borderless floating text) and any
 * foreground text/arrow color, preserving smooth anti-aliased edges and rounded-corner alpha.
 * Accepts legacy boolean blackBg as second argument (true -> 'black', false -> 'slate').
 * Optional opts { w, h, showTime }: when showTime is false, strips the arrival/remaining time segment first. */
function hudCardPixels(src, bgOpt, fgOpt, opts) {
    const input = opts && opts.showTime === false && opts.w > 0 && opts.h > 0
        ? stripCardTime(src, opts.w, opts.h)
        : src;
    const bg = typeof bgOpt === 'boolean'
        ? (bgOpt ? 'black' : 'slate')
        : (typeof bgOpt === 'string' && Object.prototype.hasOwnProperty.call(CARD_BG_RGB, bgOpt) ? bgOpt : 'black');
    const fg = typeof fgOpt === 'string' && Object.prototype.hasOwnProperty.call(CARD_FG_RGB, fgOpt) ? fgOpt : 'white';
    if (bg === 'slate' && fg === 'white') {
        return input;
    }
    const fgRGB = CARD_FG_RGB[fg];
    const out = Buffer.allocUnsafe(input.length);
    if (bg === 'clear') {
        for (let i = 0; i + 3 < input.length; i += 4) {
            const a = input[i + 3];
            if (a === 0) {
                out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; out[i + 3] = 0;
                continue;
            }
            const lum = 0.299 * input[i] + 0.587 * input[i + 1] + 0.114 * input[i + 2];
            let t = (lum - PLATE_LUM) / (255 - PLATE_LUM);
            if (t <= 0.02) {
                out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; out[i + 3] = 0;
            } else {
                if (t > 1) { t = 1; }
                out[i] = fgRGB[0];
                out[i + 1] = fgRGB[1];
                out[i + 2] = fgRGB[2];
                out[i + 3] = Math.round(t * a);
            }
        }
        return out;
    }
    const bgRGB = CARD_BG_RGB[bg];
    const br = bgRGB[0], bgG = bgRGB[1], bb = bgRGB[2];
    const dr = fgRGB[0] - br, dg = fgRGB[1] - bgG, db = fgRGB[2] - bb;
    for (let i = 0; i + 3 < input.length; i += 4) {
        const a = input[i + 3];
        if (a === 0) {
            out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; out[i + 3] = 0;
            continue;
        }
        const lum = 0.299 * input[i] + 0.587 * input[i + 1] + 0.114 * input[i + 2];
        let t = (lum - PLATE_LUM) / (255 - PLATE_LUM);
        if (t <= 0) { t = 0; } else if (t > 1) { t = 1; }
        out[i] = Math.round(br + dr * t);
        out[i + 1] = Math.round(bgG + dg * t);
        out[i + 2] = Math.round(bb + db * t);
        out[i + 3] = a;
    }
    return out;
}

/* Applies a cluster-render image F frame body (whole or dirty rects) into an RGBA8 shadow buffer (iw x ih x 4). */
function applyImageFrame(dst, iw, ih, body) {
    if (!dst || !body || body.length < 14) {
        return false;
    }
    const nrects = body.readUInt16LE(12);
    const pxOff = 14 + nrects * 8;
    if (body.length < pxOff) {
        return false;
    }
    if (nrects === 0) {
        if (body.length - pxOff !== dst.length) {
            return false;
        }
        body.copy(dst, 0, pxOff);
        return true;
    }
    let cur = pxOff;
    for (let i = 0; i < nrects; i++) {
        const ro = 14 + i * 8;
        const rx = body.readUInt16LE(ro), ry = body.readUInt16LE(ro + 2);
        const rw = body.readUInt16LE(ro + 4), rh = body.readUInt16LE(ro + 6);
        const need = rw * rh * 4;
        if (rx + rw > iw || ry + rh > ih || cur + need > body.length) {
            return false;
        }
        const rowBytes = rw * 4;
        for (let yy = 0; yy < rh; yy++) {
            const dstOff = ((ry + yy) * iw + rx) * 4;
            body.copy(dst, dstOff, cur, cur + rowBytes);
            cur += rowBytes;
        }
    }
    return true;
}

/* Encodes a whole-image F frame (rect_count = 0) for `ref`. */
function wholeImageFrame(ref, frameId, pixels) {
    const head = Buffer.alloc(14);
    head.writeUInt32LE(ref >>> 0, 0);
    head.writeUInt32LE(frameId >>> 0, 4);
    head.writeUInt32LE(0, 8);
    head.writeUInt16LE(0, 12);
    return frame(0x46, Buffer.concat([head, pixels]));
}

/* Rewrites an incoming image F frame body for `ref`, applying bgColor/fgColor recoloring to its pixel payload. */
function rewriteImageFrame(ref, body, bgColor, fgColor) {
    const nrects = body.readUInt16LE(12);
    const pxOff = 14 + nrects * 8;
    const head = Buffer.from(body.slice(0, pxOff));
    head.writeUInt32LE(ref >>> 0, 0);
    const px = hudCardPixels(body.slice(pxOff), bgColor, fgColor);
    return frame(0x46, Buffer.concat([head, px]));
}

/* Splits a byte stream into whole messages {type, body, raw}. A frame of several MB comes in many
 * socket chunks: they are kept in a list and joined once the whole message is there, not re-copied
 * on every chunk. */
class Splitter {
    constructor(onMessage, onBad) {
        this.chunks = [];
        this.len = 0;                      /* bytes held in chunks */
        this.need = 0;                     /* bytes of the message being collected, 0 = header not read yet */
        this.onMessage = onMessage;
        this.onBad = onBad;
    }

    /* the first n bytes held, as one buffer (the chunk list then starts with it) */
    head(n) {
        if (this.chunks[0].length < n) {
            this.chunks = [Buffer.concat(this.chunks, this.len)];
        }
        return this.chunks[0];
    }

    push(chunk) {
        if (!chunk.length) {
            return;
        }
        this.chunks.push(chunk);
        this.len += chunk.length;
        while (this.len >= 5) {
            if (!this.need) {
                const len = this.head(5).readUInt32LE(0);
                if (len < 1 || len > MAX_MSG) {
                    this.chunks = [];
                    this.len = 0;
                    this.onBad(new Error(`bad message length ${len}`));
                    return;
                }
                this.need = 4 + len;
            }
            if (this.len < this.need) {
                return;
            }
            const buf = this.head(this.need);
            const raw = buf.slice(0, this.need);
            const rest = buf.slice(this.need);
            this.chunks.shift();
            if (rest.length) {
                this.chunks.unshift(rest);
            }
            this.len -= this.need;
            this.need = 0;
            this.onMessage({ type: raw.readUInt8(4), body: raw.slice(5), raw });
        }
    }
}

class Link {
    /* One waze connection and its upstream. `getLayout()` gives the wanted layout. */
    constructor(client, upstreamPath, getLayout, log, proxy) {
        this.client = client;
        this.getLayout = getLayout;
        this.log = log;
        this.proxy = proxy || null;
        this.up = net.connect(upstreamPath);
        this.upReady = false;
        this.pending = [];                 /* client bytes before the upstream connected */
        this.pendingBytes = 0;
        this.paused = false;               /* waze's socket is paused until the upstream catches up */
        this.base = null;                  /* waze's layer message for its video layer */
        this.cur = null;                   /* that message plus every later `set` of waze's (visible, opacity, ...) */
        this.ref = null;
        this.actual = {};                  /* ref -> { target, rect: key } */
        this.lastFrame = null;
        this.virtualMap = false;           /* cluster feed parked virtually so waze keeps rendering turn card for HUD */
        this.cardRef = null;               /* waze's turn card image layer ref (0.15.0+) */
        this.cardBase = null;
        this.cardCur = null;
        this.cardW = 0;
        this.cardH = 0;
        this.cardBuf = null;               /* shadow RGBA8 buffer for full replay across dirty rects */
        this.cardHasPixels = false;
        this.cardFrameId = 0;
        this.cardClusterLive = false;
        this.cardHudLive = false;
        this.cardHudPlace = '';
        this.cardHudBg = 'black';
        this.cardHudFg = 'white';
        this.closed = false;
        this.reapplyOnFrame = false;       /* send the whole layout again with the next frame */
        this.layerStates = {};             /* ref -> the renderer's last layer state, to see it change */
        this.fx = {};                      /* soft-edge layers: ref -> { target, place, uf } */
        this.timers = [];
        this.fromClient = new Splitter((m) => this.onClient(m), (e) => this.fail(e));
        this.fromUp = new Splitter((m) => this.onUp(m), (e) => this.fail(e));
        this.up.on('connect', () => {
            this.upReady = true;
            const queued = this.pending;
            this.pending = [];
            this.pendingBytes = 0;
            queued.forEach((b) => this.toUp(b));
            if (this.paused && this.up.bufferSize < HIGH_WATER) {
                this.resume();
            }
        });
        this.up.on('drain', () => this.resume());
        this.up.on('data', (d) => this.fromUp.push(d));
        this.up.on('error', () => this.close());
        this.up.on('close', () => this.close());
        client.on('data', (d) => this.fromClient.push(d));
        client.on('error', () => this.close());
        client.on('close', () => this.close());
    }

    fail(e) {
        this.log(`renderproxy: ${e.message}`);
        this.close();
    }

    close() {
        if (this.closed) {
            return;
        }
        const hadCard = this.cardRef !== null;
        this.closed = true;
        this.cardRef = null;
        this.timers.forEach((t) => clearTimeout(t));
        this.timers = [];
        try { this.client.destroy(); } catch (e) { /* gone */ }
        try { this.up.destroy(); } catch (e) { /* gone */ }
        if (this.onClose) {
            this.onClose(this);
        }
        if (hadCard && this.proxy) {
            this.proxy.notifyCard();
        }
    }

    /* Writes to cluster-render. When it falls behind (a slow upstream, or not connected yet), waze's
     * socket is paused until the upstream drains, so frames do not pile up in memory. */
    toUp(buf) {
        if (this.closed) {
            return;
        }
        if (this.upReady) {
            if (!this.up.write(buf) && this.up.bufferSize >= HIGH_WATER) {
                this.pause();
            }
        } else {
            this.pending.push(buf);
            this.pendingBytes += buf.length;
            if (this.pendingBytes >= HIGH_WATER) {
                this.pause();
            }
        }
    }

    pause() {
        if (!this.paused && !this.closed) {
            this.paused = true;
            this.client.pause();
        }
    }

    resume() {
        if (this.paused && !this.closed) {
            this.paused = false;
            this.client.resume();
        }
    }

    toClient(buf) {
        if (!this.closed) {
            this.client.write(buf);
        }
    }

    /* Tells waze-on-cluster its cluster map is parked/waiting: waze stops sending cluster video frames
     * (MapFeed::unseen() == true) while still rendering the turn card for the HUD. */
    sendSyntheticParked() {
        if (this.ref === null || this.closed) {
            return;
        }
        this.toClient(jsonMsg({ ev: 'target', target: MAP, state: 'parked', holder: 'stock', reason: 'parked behind stock' }));
        this.toClient(jsonMsg({ ev: 'layer', ref: this.ref, state: 'waiting', reason: 'parked behind stock' }));
    }

    wantsHudCard(L) {
        const hc = L && L.hudCard;
        if (!hc || !hc.on) {
            return false;
        }
        const hudShown = L.hudShown !== undefined
            ? !!L.hudShown
            : (L.mode === HUD || L.mode === 'both' || (this.proxy && this.proxy.hasHudVideo()));
        return !!(hudShown || hc.alone);
    }

    /* ---- server -> waze ---- */
    onUp(m) {
        if (m.type === 0x4A) {
            let j = null;
            try { j = JSON.parse(m.body.toString('utf8')); } catch (e) { j = null; }
            if (j && j.ev === 'hello') {
                if (this.proxy && typeof j.targets === 'string') {
                    this.proxy.handleTargets(parseTargets(j.targets));
                }
                /* Node's net.Socket cannot forward SCM_RIGHTS file descriptors for shm frames: stripping
                 * shm_frames/bin_slot makes waze-on-cluster send standard F frames over the socket cleanly. */
                if (j.shm_frames || j.bin_slot) {
                    delete j.shm_frames;
                    delete j.bin_slot;
                    this.toClient(jsonMsg(j));
                    return;
                }
            }
            if (j && typeof j.ref === 'number' && this.actual[j.ref] && typeof j.state === 'string'
                && this.layerStates[j.ref] !== j.state) {
                /* one of our layers changed state (made, shown, the slot taken back...): the layout again */
                this.layerStates[j.ref] = j.state;
                this.reapplySoon(150);
            }
            if (j && typeof j.ref === 'number' && j.ref >= DUP) {
                return;                               /* the extra layer (DUP, FX, CARD_HUD) is ours */
            }
            /* While the cluster map is virtually parked, suppress real map target/layer events so waze stays parked. */
            if (this.virtualMap && j && ((j.ev === 'target' && j.target === MAP) || (j.ev === 'layer' && j.ref === this.ref))) {
                return;
            }
            /* While EVA hides the cluster map, rewriting "hidden" -> parked/waiting keeps waze rendering the turn card for HUD. */
            if (j && j.ev === 'layer' && j.ref === this.ref && j.state === 'hidden'
                && this.base && this.base.target === MAP && this.hidden(MAP) && this.wantsHudCard(this.getLayout())) {
                this.sendSyntheticParked();
                return;
            }
        }
        this.toClient(m.raw);
    }

    /* ---- waze -> server ---- */
    onClient(m) {
        if (m.type === 0x46 && this.ref !== null && m.body.length >= 4 && m.body.readUInt32LE(0) === this.ref) {
            this.lastFrame = m.raw;
            if (this.virtualMap) {
                return;
            }
            Object.keys(this.actual).forEach((r) => this.sendFrame(Number(r), m.raw));
            if (this.reapplyOnFrame) {
                this.reapplyOnFrame = false;
                this.reapply();
            }
            return;
        }
        if (m.type === 0x46 && this.cardRef !== null && m.body.length >= 14 && m.body.readUInt32LE(0) === this.cardRef) {
            if (applyImageFrame(this.cardBuf, this.cardW, this.cardH, m.body)) {
                this.cardHasPixels = true;
                this.cardFrameId++;
            }
            if (this.cardClusterLive) {
                this.toUp(m.raw);
            }
            if (this.cardHudLive) {
                if (this.cardHudShowTime === false && this.cardHasPixels) {
                    const px = hudCardPixels(this.cardBuf, this.cardHudBg, this.cardHudFg, { w: this.cardW, h: this.cardH, showTime: false });
                    this.toUp(wholeImageFrame(this.cardRef + CARD_HUD, ++this.cardFrameId, px));
                } else {
                    this.toUp(rewriteImageFrame(this.cardRef + CARD_HUD, m.body, this.cardHudBg, this.cardHudFg));
                }
            }
            return;
        }
        if (m.type !== 0x4A) {
            this.toUp(m.raw);
            return;
        }
        let j = null;
        try { j = JSON.parse(m.body.toString('utf8')); } catch (e) { j = null; }
        if (!j) {
            this.toUp(m.raw);
            return;
        }
        if (j.op === 'layer' && j.kind === 'video') {
            this.base = j;
            this.cur = Object.assign({}, j);
            this.ref = j.ref;
            this.actual = {};
            this.lastFrame = null;
            this.virtualMap = false;
            this.reconcile();
            return;
        }
        if (j.op === 'layer' && j.kind === 'image') {
            this.dropCardLayers();
            this.cardRef = j.ref;
            this.cardBase = j;
            this.cardCur = Object.assign({}, j);
            this.cardW = typeof j.iw === 'number' && j.iw > 0 ? j.iw : (typeof j.w === 'number' && j.w > 0 ? j.w : 360);
            this.cardH = typeof j.ih === 'number' && j.ih > 0 ? j.ih : (typeof j.h === 'number' && j.h > 0 ? j.h : 56);
            this.cardBuf = Buffer.alloc(this.cardW * this.cardH * 4);
            this.cardHasPixels = false;
            this.cardFrameId = 0;
            this.reconcileCard();
            if (this.proxy) {
                this.proxy.notifyCard();
            }
            return;
        }
        if (this.cardRef !== null && j.ref === this.cardRef) {
            if (j.op === 'drop') {
                this.dropCardLayers();
                this.cardRef = null;
                this.cardBase = null;
                this.cardCur = null;
                this.cardBuf = null;
                this.cardHasPixels = false;
                if (this.proxy) {
                    this.proxy.notifyCard();
                }
                return;
            }
            if (j.op === 'set') {
                Object.keys(j).forEach((k) => {
                    if (k !== 'op' && k !== 'ref') {
                        this.cardCur[k] = j[k];
                    }
                });
                if (this.cardClusterLive) {
                    this.toUp(m.raw);
                }
                this.reconcileCard();
                return;
            }
        }
        if (this.ref !== null && j.ref === this.ref) {
            if (j.op === 'repeat') {
                if (!this.virtualMap) {
                    Object.keys(this.actual).forEach((r) => this.toUp(jsonMsg({ op: 'repeat', ref: Number(r) })));
                }
                return;
            }
            if (j.op === 'drop') {
                Object.keys(this.actual).forEach((r) => this.toUp(jsonMsg({ op: 'drop', ref: Number(r) })));
                Object.keys(this.fx).forEach((r) => this.toUp(jsonMsg({ op: 'drop', ref: Number(r) })));
                this.fx = {};
                this.actual = {};
                this.base = null;
                this.cur = null;
                this.ref = null;
                this.lastFrame = null;
                this.virtualMap = false;
                return;
            }
            if (j.op === 'set') {
                Object.keys(j).forEach((k) => {
                    if (k !== 'op' && k !== 'ref') {
                        this.cur[k] = j[k];
                    }
                });
                if (this.virtualMap) {
                    this.sendSyntheticParked();
                    return;
                }
                if (j.visible !== undefined) {
                    /* the soft edges show and hide with the map (a black frame must not hold the HUD alone) */
                    Object.keys(this.fx).forEach((r) => this.toUp(jsonMsg({ op: 'set', ref: Number(r), visible: this.hidden(this.fx[r].target) ? 0 : j.visible })));
                }
                Object.keys(this.actual).forEach((r) => {
                    /* a place waze-on-cluster gives goes on while the place is not ours (its app moves the HUD map) */
                    const m2 = Object.assign({}, j, { ref: Number(r) });
                    if (this.actual[r].own) {
                        ['x', 'y', 'w', 'h'].forEach((k) => { delete m2[k]; });
                    }
                    if (m2.visible !== undefined && this.hidden(this.actual[r].target)) {
                        m2.visible = 0;
                    }
                    if (typeof m2.opacity === 'number') {
                        m2.opacity = Math.round(m2.opacity * this.actual[r].opacity * 1000) / 1000;
                    }
                    if (Object.keys(m2).length > 2) {   /* op and ref only: nothing left */
                        this.toUp(jsonMsg(m2));
                    }
                });
                /* waze shows or hides the map (the stream came or went): our place and look go with it */
                this.reapply();
                this.reapplyOnFrame = true;
                return;
            }
        }
        this.toUp(m.raw);
    }

    dropCardLayers() {
        if (this.cardClusterLive && this.cardRef !== null) {
            this.toUp(jsonMsg({ op: 'drop', ref: this.cardRef }));
        }
        if (this.cardHudLive && this.cardRef !== null) {
            this.toUp(jsonMsg({ op: 'drop', ref: this.cardRef + CARD_HUD }));
        }
        this.cardClusterLive = false;
        this.cardHudLive = false;
        this.cardHudPlace = '';
    }

    reconcileCard() {
        if (this.cardRef === null || !this.cardBase || this.closed) {
            return;
        }
        const L = this.getLayout();
        const cardTarget = this.cardBase.target || MAP;
        const wantCluster = !this.virtualMap && !L.panelMap && !this.hidden(cardTarget);
        if (wantCluster && !this.cardClusterLive) {
            this.toUp(jsonMsg(this.cardCur));
            this.cardClusterLive = true;
            if (this.cardHasPixels) {
                this.toUp(wholeImageFrame(this.cardRef, ++this.cardFrameId, this.cardBuf));
            }
        } else if (!wantCluster && this.cardClusterLive) {
            this.toUp(jsonMsg({ op: 'drop', ref: this.cardRef }));
            this.cardClusterLive = false;
        }

        const hc = L.hudCard;
        const wantHud = this.wantsHudCard(L);
        if (!wantHud) {
            if (this.cardHudLive) {
                this.toUp(jsonMsg({ op: 'drop', ref: this.cardRef + CARD_HUD }));
                this.cardHudLive = false;
                this.cardHudPlace = '';
            }
            return;
        }

        const hudShown = L.hudShown !== undefined
            ? !!L.hudShown
            : (L.mode === HUD || L.mode === 'both' || (this.proxy && this.proxy.hasHudVideo()));
        const cw = this.fullW(HUD), ch = this.fullH(HUD);
        const scale = typeof hc.scale === 'number' ? hc.scale : (cw < 600 ? 0.75 : 0.9);
        const w = Math.max(1, Math.min(cw, Math.round(typeof hc.w === 'number' && hc.w > 0 ? hc.w : this.cardW * scale)));
        const h = Math.max(1, Math.min(ch, Math.round(typeof hc.h === 'number' && hc.h > 0 ? hc.h : this.cardH * scale)));
        let x, y;
        if (hc.placed) {
            x = Math.max(0, Math.min(cw - w, Math.round(typeof hc.x === 'number' ? hc.x : 0)));
            y = Math.max(0, Math.min(ch - h, Math.round(typeof hc.y === 'number' ? hc.y : 0)));
        } else {
            const mr = (L.hud && L.hud.placed)
                ? L.hud
                : ((this.proxy && this.proxy.hudPlace()) || L.hud || { x: Math.round((cw - Math.min(cw, 456)) / 2), y: Math.round((ch - Math.min(ch, 202)) / 2), w: Math.min(cw, 456), h: Math.min(ch, 202) });
            x = Math.max(0, Math.min(cw - w, Math.round(mr.x + (mr.w - w) / 2)));
            const atBottom = hc.position === 'bottom';
            y = atBottom
                ? Math.max(0, Math.min(ch - h, Math.round(mr.y + mr.h - h - 8)))
                : Math.max(0, Math.min(ch - h, Math.round(mr.y + 8)));
        }
        const opacity = typeof hc.opacity === 'number' ? Math.round(hc.opacity * 1000) / 1000 : 1;
        const contend = hudShown ? 0 : 1;
        const yld = hudShown ? 1 : (hc.keepShown ? 0 : 1);
        const visible = this.hidden(HUD) || this.cardCur.visible === 0 || this.cardCur.visible === false ? 0 : 1;
        const bgColor = typeof hc.bgColor === 'string' && Object.prototype.hasOwnProperty.call(CARD_BG_RGB, hc.bgColor)
            ? hc.bgColor : (hc.blackBg === false ? 'slate' : 'black');
        const fgColor = typeof hc.fgColor === 'string' && Object.prototype.hasOwnProperty.call(CARD_FG_RGB, hc.fgColor)
            ? hc.fgColor : 'white';
        const showTime = hc.showTime !== false;
        const fields = { x, y, w, h, opacity, visible, contend, yield: yld };
        const placeKey = JSON.stringify(fields);
        const href = this.cardRef + CARD_HUD;
        const pxOpts = { w: this.cardW, h: this.cardH, showTime };

        if (!this.cardHudLive) {
            const msg = Object.assign({
                op: 'layer', ref: href, target: HUD, kind: 'image', class: 'content', z: 5,
                iw: this.cardW, ih: this.cardH, fps: 5, sampling: 'bilinear', guide_hold: 1,
                sx: 1, sy: 1, rotate: 0
            }, fields);
            this.toUp(jsonMsg(msg));
            this.cardHudLive = true;
            this.cardHudPlace = placeKey;
            this.cardHudBg = bgColor;
            this.cardHudFg = fgColor;
            this.cardHudShowTime = showTime;
            if (this.cardHasPixels) {
                this.toUp(wholeImageFrame(href, ++this.cardFrameId, hudCardPixels(this.cardBuf, bgColor, fgColor, pxOpts)));
            }
            return;
        }
        if (this.cardHudPlace !== placeKey) {
            this.toUp(jsonMsg(Object.assign({ op: 'set', ref: href }, fields)));
            this.cardHudPlace = placeKey;
        }
        if (this.cardHudBg !== bgColor || this.cardHudFg !== fgColor || this.cardHudShowTime !== showTime) {
            this.cardHudBg = bgColor;
            this.cardHudFg = fgColor;
            this.cardHudShowTime = showTime;
            if (this.cardHasPixels) {
                this.toUp(wholeImageFrame(href, ++this.cardFrameId, hudCardPixels(this.cardBuf, bgColor, fgColor, pxOpts)));
            }
        }
    }

    sendFrame(ref, raw) {
        if (ref === this.ref) {
            this.toUp(raw);
            return;
        }
        /* the same frame for another layer: a new header with that layer's ref, then the same pixels
         * (no copy of the whole frame) */
        const head = Buffer.from(raw.slice(0, 9));
        head.writeUInt32LE(ref, 5);
        this.toUp(head);
        this.toUp(raw.slice(9));
    }

    /* ---- what the layers should be ---- */
    desired() {
        const L = this.getLayout();
        /* own: the place and size are ours; else they are waze-on-cluster's (its HUD layer, while the HUD rect has not
         * been placed here) */
        const one = (ref, target, rect, own) => ({ ref, target, rect, own: own === undefined ? !!rect : !!own && !!rect,
            opacity: opacityOf(rect), zoom: zoomOf(rect), rot: rotOf(rect),
            fx: focusOf(rect, 'fx'), fy: focusOf(rect, 'fy'), fe: target === HUD && rect && typeof rect.fe === 'number' ? rect.fe : 0,
            /* hide: the EVA cluster app shows, and a layer of this target shown would hold the slot (the HUD, while the panel
             * shares its scene; the cluster's map, when the panel has the map's scene so that the HUD can show with it) */
            hide: this.hidden(target) });
        /* EVA Comfort draws the cluster's map in the panel's scene (L.panelMap, panel pixels): the BMW cluster shows the map slot only in its
         * map view, the panel is always there. Only the cluster's map moves; the HUD's, if waze draws one, stays. */
        if (L.panelMap && this.base.target !== HUD && L.mode !== HUD) {
            const P = L.panelMap;
            const rect = Object.assign({}, L.map || {}, { x: P.x, y: P.y, w: P.w, h: P.h, zoom: typeof P.zoom === 'number' ? P.zoom : 1, rot: typeof P.rot === 'number' ? P.rot : 0,
                fx: typeof P.fx === 'number' ? P.fx : 0.5, fy: typeof P.fy === 'number' ? P.fy : 0.5 }, typeof P.opacity === 'number' ? { opacity: P.opacity } : {});
            return !L.native && L.mode === 'both' ? [one(this.ref, 'panel', rect), one(this.ref + DUP, HUD, L.hud)] : [one(this.ref, 'panel', rect)];
        }
        if (L.native) {
            /* waze-on-cluster 0.9.0 and later draws the cluster's map and the HUD's each as a layer of its own (the
             * HUD's scaled to its size, black background, rounded corners): each is only placed and looked after here,
             * no frame is copied to another display */
            return this.base.target === HUD ? [one(this.ref, HUD, L.hud, !!L.hud && L.hud.placed === true)] : [one(this.ref, MAP, L.map)];
        }
        if (L.mode === HUD) {
            return [one(this.ref, HUD, L.hud)];
        }
        if (L.mode === 'both') {
            return [one(this.ref, MAP, L.map), one(this.ref + DUP, HUD, L.hud)];
        }
        return [one(this.ref, MAP, L.map)];
    }

    /* the layer's size on its target: the rect, else waze's own place, else the whole target */
    sizeOf(d) {
        if (d.own) {
            return { w: d.rect.w, h: d.rect.h };
        }
        const b = d.target === this.base.target ? Object.assign({}, this.base, this.cur) : {};
        return { w: typeof b.w === 'number' ? b.w : this.fullW(d.target), h: typeof b.h === 'number' ? b.h : this.fullH(d.target) };
    }

    /* `visible` only when the HUD layer is hidden for the EVA cluster, or shown again after that */
    visPatch(d, a) {
        const hid = !!(a && a.hid);
        if (d.hide === hid) {
            return {};
        }
        if (d.hide) {
            return { visible: 0 };
        }
        const v = this.cur && (this.cur.visible === 0 || this.cur.visible === false) ? 0 : 1;
        return { visible: v };
    }

    /* zoom, turn and pivot, as layer fields; the pivot is always sent (cluster-render keeps the last one) */
    look(d) {
        const sz = this.sizeOf(d);
        return { sx: d.zoom, sy: d.zoom, rotate: d.rot,
            px: Math.round(pivot(d.zoom, d.fx) * sz.w), py: Math.round(pivot(d.zoom, d.fy) * sz.h) };
    }

    layerMessage(d) {
        const msg = Object.assign({}, this.cur, { ref: d.ref, target: d.target });
        /* waze's own place is kept for the target it asked for, until a rectangle is set */
        if (d.own || d.target !== this.base.target) {
            ['x', 'y', 'w', 'h'].forEach((k) => { delete msg[k]; });
        }
        if (d.own) {
            msg.x = d.rect.x; msg.y = d.rect.y; msg.w = d.rect.w; msg.h = d.rect.h;
        }
        Object.assign(msg, this.look(d));
        if (d.hide) {
            msg.visible = 0;
        }
        if (d.opacity !== 1) {
            msg.opacity = this.layerOpacity(d);
        }
        return msg;
    }

    /* Brings the real layers to the wanted ones. A changed target is a drop and a new layer (with the last
     * frame replayed). A changed rectangle, zoom, turn, focus or brightness is a `set` (cluster-render takes any
     * layer field in a `set`), so the map does not blink while they move. */
    reconcile() {
        if (this.closed) {
            return;
        }
        if (this.ref === null || !this.base) {
            this.reconcileCard();
            return;
        }
        const L = this.getLayout();
        const wantVirtual = !!(L.virtualMap && this.base.target === MAP && !L.panelMap);
        if (wantVirtual) {
            Object.keys(this.actual).forEach((r) => this.toUp(jsonMsg({ op: 'drop', ref: Number(r) })));
            Object.keys(this.fx).forEach((r) => this.toUp(jsonMsg({ op: 'drop', ref: Number(r) })));
            this.actual = {};
            this.fx = {};
            const entered = !this.virtualMap;
            this.virtualMap = true;
            if (entered) {
                this.sendSyntheticParked();
            }
            this.reconcileCard();
            return;
        }
        this.virtualMap = false;
        const want = this.desired();
        let made = false;
        const wantRefs = {};
        want.forEach((d) => { wantRefs[d.ref] = true; });
        Object.keys(this.actual).forEach((r) => {
            if (!wantRefs[r]) {
                this.toUp(jsonMsg({ op: 'drop', ref: Number(r) }));
                delete this.actual[r];
            }
        });
        want.forEach((d) => {
            const place = d.own ? `${d.rect.x},${d.rect.y},${d.rect.w},${d.rect.h}` : '';
            const look = Object.assign(this.look(d), { opacity: this.layerOpacity(d) });
            const lookKey = JSON.stringify(look);
            const cur = this.actual[d.ref];
            if (cur && cur.target !== d.target) {
                this.toUp(jsonMsg({ op: 'drop', ref: d.ref }));
                delete this.actual[d.ref];
            }
            const was = this.actual[d.ref];
            const vis = this.visPatch(d, was);
            if (was && was.place === place) {
                if (was.look !== lookKey || vis.visible !== undefined) {
                    this.toUp(jsonMsg(Object.assign({ op: 'set', ref: d.ref }, look, vis)));
                    was.look = lookKey;
                    was.opacity = d.opacity;
                    was.hid = d.hide;
                }
                return;
            }
            if (was && liveSet() && was.own && d.own) {
                this.toUp(jsonMsg(Object.assign({ op: 'set', ref: d.ref, x: d.rect.x, y: d.rect.y, w: d.rect.w, h: d.rect.h }, look, vis)));
                this.actual[d.ref] = { target: d.target, place, look: lookKey, own: true, opacity: d.opacity, hid: d.hide };
                return;
            }
            if (was) {
                /* from waze's own place to a rectangle (or back), or HUDCTL_LIVE_SET=0: a drop and a new
                 * layer with the last frame replayed, which shows at once */
                this.toUp(jsonMsg({ op: 'drop', ref: d.ref }));
            }
            this.toUp(jsonMsg(this.layerMessage(d)));
            this.actual[d.ref] = { target: d.target, place, look: lookKey, own: d.own, opacity: d.opacity, hid: d.hide };
            delete this.layerStates[d.ref];
            if (this.lastFrame) {
                this.sendFrame(d.ref, this.lastFrame);
            }
            made = true;
        });
        this.syncFx(want, false);
        this.reconcileCard();
        if (made) {
            /* a layer made at start-up could keep only part of its place (seen on the car: the height was the
             * default until any setting was touched): the whole layout is sent again as a `set` with the first
             * frame and a little later, as a touch of the settings would */
            this.reapplyOnFrame = true;
            this.reapplySoon(1500);
            this.reapplySoon(5000);
        }
    }

    reapplySoon(ms) {
        if (this.closed) {
            return;
        }
        const t = setTimeout(() => {
            this.timers = this.timers.filter((x) => x !== t);
            this.reapply();
        }, ms);
        this.timers.push(t);
    }

    /* Every layer gets its whole place (when it has a rectangle) and look again in one `set`. */
    reapply() {
        if (this.ref === null || !this.base || this.closed || this.virtualMap) {
            return;
        }
        this.desired().forEach((d) => {
            const a = this.actual[d.ref];
            if (!a || a.target !== d.target) {
                return;
            }
            const msg = Object.assign({ op: 'set', ref: d.ref }, this.look(d), { opacity: this.layerOpacity(d) });
            if (d.own) {
                Object.assign(msg, { x: d.rect.x, y: d.rect.y, w: d.rect.w, h: d.rect.h });
            }
            this.toUp(jsonMsg(msg));
        });
        this.syncFx(this.desired(), true);
        this.reconcileCard();
    }

    /* The soft-edge layer of each HUD map that has soft edges: made, moved, changed or dropped with it. */
    syncFx(want, again) {
        const keep = {};
        want.forEach((d) => {
            const e = d.ref + FX;
            const a = this.actual[d.ref];
            if (!(d.fe > 0.001) || !a || a.target !== d.target) {
                return;
            }
            const r = d.own ? d.rect : this.wazeRect();
            if (!r) {
                return;
            }
            keep[e] = true;
            const side = Math.max(1, Math.min(r.w, r.h)) * d.fe;
            const uf = `${Math.round(side / r.w * 1000) / 1000} ${Math.round(side / r.h * 1000) / 1000}`;
            const look = this.look(d);
            /* the same scale, turn and pivot as the map's layer, or the fade stays at the unzoomed rectangle while the
             * zoomed map reaches past it: the fade then lies inside the picture and the picture's own edge is cut hard */
            const fields = { x: r.x, y: r.y, w: r.w, h: r.h, sx: look.sx, sy: look.sy, rotate: look.rotate, px: look.px, py: look.py };
            const place = JSON.stringify(fields);
            const cur = this.fx[e];
            if (cur && cur.target !== d.target) {
                this.toUp(jsonMsg({ op: 'drop', ref: e }));
                delete this.fx[e];
            }
            if (!this.fx[e]) {
                const msg = Object.assign({ op: 'layer', ref: e, target: d.target, kind: 'effect', fs: FEATHER_FS,
                    class: typeof this.cur.class === 'string' ? this.cur.class : 'content',
                    z: Math.min(1000, (typeof this.cur.z === 'number' ? this.cur.z : 0) + 1) }, fields);
                if (this.cur.visible !== undefined) {
                    msg.visible = this.cur.visible;
                }
                if (d.hide) {
                    msg.visible = 0;
                }
                this.toUp(jsonMsg(msg));
                this.toUp(jsonMsg({ op: 'uniform', ref: e, name: 'u_f', v: uf }));
                this.fx[e] = { target: d.target, place, uf, hid: d.hide };
                return;
            }
            if (this.fx[e].hid !== d.hide) {
                this.toUp(jsonMsg({ op: 'set', ref: e, visible: d.hide ? 0 : (this.cur.visible === 0 || this.cur.visible === false ? 0 : 1) }));
                this.fx[e].hid = d.hide;
            }
            if (again || this.fx[e].place !== place) {
                this.toUp(jsonMsg(Object.assign({ op: 'set', ref: e }, fields)));
                this.fx[e].place = place;
            }
            if (again || this.fx[e].uf !== uf) {
                this.toUp(jsonMsg({ op: 'uniform', ref: e, name: 'u_f', v: uf }));
                this.fx[e].uf = uf;
            }
        });
        Object.keys(this.fx).forEach((e) => {
            if (!keep[e]) {
                this.toUp(jsonMsg({ op: 'drop', ref: Number(e) }));
                delete this.fx[e];
            }
        });
    }

    /* the EVA cluster app shows: this target's layers are hidden so its scene is free for the panel */
    hidden(target) {
        try {
            const h = this.getLayout().hide;
            return Array.isArray(h) ? h.indexOf(target) >= 0 : h === target;
        } catch (e) {
            return false;
        }
    }

    /* waze-on-cluster's own place of its layer, as it made it or moved it last */
    wazeRect() {
        const c = this.cur;
        return c && typeof c.x === 'number' && typeof c.y === 'number' && typeof c.w === 'number' && typeof c.h === 'number'
            ? { x: c.x, y: c.y, w: c.w, h: c.h } : null;
    }

    /* the layer's opacity: waze's own (from its `set`s) times the display's brightness setting */
    layerOpacity(d) {
        return Math.round((typeof this.cur.opacity === 'number' ? this.cur.opacity : 1) * d.opacity * 1000) / 1000;
    }

    fullW(target) {
        if (target === HUD) {
            return (this.proxy && this.proxy.hudSize && this.proxy.hudSize.w) || 800;
        }
        return 1088;
    }

    fullH(target) {
        if (target === HUD) {
            return (this.proxy && this.proxy.hudSize && this.proxy.hudSize.h) || 480;
        }
        return 480;
    }
}

class RenderProxy {
    constructor(opts) {
        this.sock = opts.sock;
        this.upstream = opts.upstream;
        this.getLayout = opts.getLayout;
        this.log = opts.log || (() => {});
        this.onTargets = opts.onTargets || null;
        this.onCardChange = opts.onCardChange || null;
        this.hudSize = { w: 800, h: 480 };
        this.links = new Set();
        this.server = null;
    }

    handleTargets(targets) {
        if (targets && targets.hud && targets.hud.w > 0 && targets.hud.h > 0) {
            const changed = targets.hud.w !== this.hudSize.w || targets.hud.h !== this.hudSize.h;
            this.hudSize = { w: targets.hud.w, h: targets.hud.h };
            if (changed && this.onTargets) {
                try { this.onTargets(targets); } catch (e) { /* keep running */ }
            }
        }
    }

    notifyCard() {
        if (this.onCardChange) {
            try { this.onCardChange(this.cardInfo()); } catch (e) { /* keep running */ }
        }
    }

    start(gid) {
        try { fs.unlinkSync(this.sock); } catch (e) { /* none */ }
        this.server = net.createServer((client) => {
            const link = new Link(client, this.upstream, this.getLayout, this.log, this);
            link.onClose = (l) => this.links.delete(l);
            this.links.add(link);
        });
        this.server.on('error', (e) => this.log(`renderproxy: ${e.message}`));
        this.server.listen(this.sock, () => {
            try {
                if (gid !== null && gid !== undefined) { fs.chownSync(this.sock, 0, gid); }
                fs.chmodSync(this.sock, 0o660);
            } catch (e) { this.log(`renderproxy: socket permissions: ${e.message}`); }
            this.log(`renderproxy: listening on ${this.sock}, upstream ${this.upstream}`);
        });
    }

    /* The layout changed: every connection moves its layers now. */
    update() {
        if (this.timer) {
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.apply();
        }, 80);
    }

    apply() {
        this.links.forEach((l) => { try { l.reconcile(); } catch (e) { this.log(`renderproxy: ${e.message}`); } });
    }

    stats() {
        return { connections: this.links.size };
    }

    hasHudVideo() {
        for (const l of this.links) {
            if (l.base && l.base.target === HUD && !l.closed) {
                return true;
            }
        }
        return false;
    }

    hasCard() {
        return this.cardInfo().active;
    }

    cardInfo() {
        for (const l of this.links) {
            if (l.cardRef !== null && !l.closed) {
                return { active: true, iw: l.cardW, ih: l.cardH };
            }
        }
        return { active: false, iw: 360, ih: 56 };
    }

    /* where waze-on-cluster has its own HUD layer (0.9.0: its feed of its own), null when there is none */
    hudPlace() {
        for (const l of this.links) {
            if (l.base && l.base.target === HUD && !l.closed) {
                const r = l.wazeRect();
                if (r) {
                    return r;
                }
            }
        }
        return null;
    }
}

module.exports = { RenderProxy, Splitter, frame, jsonMsg, DUP, FX, CARD_HUD, FEATHER_FS, pivot, parseTargets, findCardDivider, stripCardTime, hudCardPixels, applyImageFrame, CARD_BG_RGB, CARD_FG_RGB };