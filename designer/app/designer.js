// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * designer - the HUD map's page: layout, drawing and touch. Pure logic (no kit calls but the canvas handed to draw), so
 * it runs the same in a test.
 *
 * Page (1600 x 520), laid out like the car's own Head-Up Display settings:
 *  - left, a list that scrolls: Show map on (with waze-on-cluster 0.9.0 also "Theo app waze-on-cluster", which leaves
 *    the choice to its own app), Adjusting, then a row per setting with its name and value above a − ▬▬▬ + bar (tap
 *    − or +, or drag along the bar): width and height each on their own, brightness, soft edges (HUD), place, zoom,
 *    rotation, the zoom focus; then Centre and Reset. The row last touched is lit red.
 *  - right, a preview of the chosen display with the map's rectangle: drag the map to move it, drag the orange +
 *    (the zoom focus: the zoom keeps that point in the middle) onto the car. The HUD map's place is waze-on-cluster's
 *    until it is changed here; Reset gives it back.
 * The iDrive controller works the list too (knob()): turn to move, press to change a setting or run a row.
 * Every change goes to the mgux-hud-ctl helper at once; the helper saves it (it says so under the preview).
 */
'use strict';

const { CANVAS } = require('./hudclient');
const V = require('./viet');

const LIST = { x: 24, y: 60, w: 760, h: 452 };     /* the list's window */
const PREV = { x: 808, y: 60, w: 768, h: 452 };     /* the preview panel */
const SCROLL_START = 14;
const FOCUS_HIT = 40;                               /* touch radius of the orange + */                            /* a finger moving this far up or down scrolls the list */

const C = {
    bg: '#0b0c0f', row: '#121318', line: '#2a2c33', text: '#f2f2f2', dim: '#9a9ca3', warn: '#ffb020',
    red: '#d7141e', redLit: '#ff2f3a', redFill: '#a10f18', track: '#3a3c44', thumb: '#ffffff', focus: '#ff9f1a',
    map: '#0d2a33', off: '#1a1a1a', accent: '#4fb3d9'
};

/* where the map shows: with waze-on-cluster 0.9.0 its own app can choose ("follow"); an older one has only these */
const MODES = [['map', 'Đồng hồ'], ['hud', 'HUD'], ['both', 'Cả hai']];
const MODES_NATIVE = [['follow', 'Theo app waze-on-cluster']].concat(MODES);
const modesFor = (native) => (native ? MODES_NATIVE : MODES);
const WHICH = [['hud', 'Bản đồ HUD'], ['map', 'Bản đồ đồng hồ'], ['card', 'Thẻ rẽ HUD']];
const TABS = ['HUD map', 'Cluster', 'Turn card'];
const CARD_MODES = [['with_map', 'Cùng bản đồ HUD'], ['always', 'Luôn hiện'], ['off', 'Tắt']];
const WAZE_CARD_MODES = [['top', 'Phía trên'], ['bottom', 'Phía dưới'], ['phone', 'Trên điện thoại'], ['off', 'Tắt']];
const CARD_BG_COLORS = [
    ['black', 'Đen HUD', '#06070a'],
    ['clear', 'Không nền', null],
    ['slate', 'Xám gốc', '#10141c'],
    ['navy', 'Xanh dương', '#0a2860'],
    ['green', 'Xanh lá', '#0c4424'],
    ['red', 'Đỏ BMW', '#6c0e14'],
    ['amber', 'Cam BMW', '#783408'],
    ['purple', 'Tím đậm', '#3e1266'],
    ['white', 'Trắng sáng', '#f0f4f8']
];
const CARD_FG_COLORS = [
    ['white', 'Trắng', '#ffffff'],
    ['amber', 'Cam BMW', '#ffa81c'],
    ['yellow', 'Vàng sáng', '#ffe830'],
    ['green', 'Xanh lá', '#40f080'],
    ['cyan', 'Xanh ngọc', '#40e0ff'],
    ['blue', 'Xanh dương', '#5ca8ff'],
    ['red', 'Đỏ sáng', '#ff4848'],
    ['magenta', 'Hồng tím', '#ff6ce4'],
    ['black', 'Đen', '#101216']
];

function cardBgOf(hc) {
    const k = (hc && hc.bgColor) || (hc && hc.blackBg === false ? 'slate' : 'black');
    return CARD_BG_COLORS.find((c) => c[0] === k) || CARD_BG_COLORS[0];
}

function cardFgOf(hc) {
    const k = (hc && hc.fgColor) || 'white';
    return CARD_FG_COLORS.find((c) => c[0] === k) || CARD_FG_COLORS[0];
}

const pct = (v) => `${Math.round(v * 100)} %`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round2 = (v) => Math.round(v * 100) / 100;

function canvasOf(which, canvas) {
    if (canvas && canvas.canvasW > 0 && canvas.canvasH > 0) {
        return { w: canvas.canvasW, h: canvas.canvasH };
    }
    if (canvas && canvas.x === undefined && canvas.w > 0 && canvas.h > 0) {
        return canvas;
    }
    return CANVAS[which === 'card' ? 'hud' : which] || CANVAS.hud;
}

/* the settings rows of one display (or the HUD turn card): value <-> rect/card; lim(r) gives [min, max]; `sym` fills from middle */
function sliders(which, canvas) {
    const c = canvasOf(which, canvas);
    if (which === 'card') {
        const defScale = c.w <= 500 ? 0.75 : 0.9;
        const defW = Math.round(360 * defScale), defH = Math.round(56 * defScale);
        return [
            { key: 'cardScale', label: 'Tỉ lệ thẻ rẽ', lim: () => [0.5, 1.8], def: defScale, step: 0.05, show: pct,
                get: (r) => r.scale,
                put: (v, r) => {
                    const scale = round2(v);
                    if (!r.placed) {
                        return { scale };
                    }
                    const iw = r.iw || 360, ih = r.ih || 56;
                    const nw = clamp(Math.round(iw * scale), 40, c.w);
                    const nh = clamp(Math.round(ih * scale), 16, c.h);
                    return { scale, x: Math.round(clamp(r.x + (r.w - nw) / 2, 0, c.w - nw)),
                        y: Math.round(clamp(r.y + (r.h - nh) / 2, 0, c.h - nh)) };
                } },
            { key: 'cardWidth', label: 'Chiều rộng thẻ rẽ', lim: () => [40, c.w], def: defW, step: 4,
                show: (v) => `${Math.round(v)} px`, get: (r) => r.w,
                put: (v, r) => {
                    const w = Math.round(v);
                    return r.placed ? { w, x: Math.round(clamp(r.x + (r.w - w) / 2, 0, c.w - w)) } : { w };
                } },
            { key: 'cardTall', label: 'Chiều cao thẻ rẽ', lim: () => [16, c.h], def: defH, step: 4,
                show: (v) => `${Math.round(v)} px`, get: (r) => r.h,
                put: (v, r) => {
                    const h = Math.round(v);
                    return r.placed ? { h, y: Math.round(clamp(r.y + (r.h - h) / 2, 0, c.h - h)) } : { h };
                } },
            { key: 'cardBright', label: 'Độ sáng thẻ rẽ', lim: () => [0.1, 1], def: 1, step: 0.05, show: pct,
                get: (r) => r.opacity, put: (v) => ({ opacity: round2(v) }) },
            { key: 'cardHeight', label: 'Độ cao thẻ rẽ', sym: true, step: 4, show: (v) => `${Math.round(v)} px`,
                lim: (r) => [-(c.h - r.h) / 2, (c.h - r.h) / 2], def: 0,
                get: (r) => c.h / 2 - (r.y + r.h / 2), put: (v, r) => ({ y: Math.round(c.h / 2 - v - r.h / 2) }) },
            { key: 'cardSide', label: 'Vị trí ngang thẻ rẽ', sym: true, step: 4, show: (v) => `${Math.round(v)} px`,
                lim: (r) => [-(c.w - r.w) / 2, (c.w - r.w) / 2], def: 0,
                get: (r) => r.x + r.w / 2 - c.w / 2, put: (v, r) => ({ x: Math.round(c.w / 2 + v - r.w / 2) }) }
        ];
    }
    /* soft edges: the HUD only (on the cluster the fade would be a black frame) */
    const soft = which === 'hud' ? [{ key: 'fe', label: 'Làm mờ viền', lim: () => [0, 0.45], def: 0.15, step: 0.03, show: pct,
        get: (r) => (typeof r.fe === 'number' ? r.fe : 0.15), put: (v) => ({ fe: round2(v) }) }] : [];
    return [
        { key: 'width', label: 'Chiều rộng', lim: () => [40, c.w], def: which === 'hud' ? Math.round(c.w * 456 / 800) : c.w, step: 4,
            show: (v) => `${Math.round(v)} px`, get: (r) => r.w,
            put: (v, r) => {
                const w = Math.round(v);
                return { w, x: Math.round(clamp(r.x + r.w / 2 - w / 2, 0, c.w - w)) };
            } },
        { key: 'tall', label: 'Chiều cao', lim: () => [20, c.h], def: which === 'hud' ? Math.round(c.h * 202 / 480) : c.h, step: 4,
            show: (v) => `${Math.round(v)} px`, get: (r) => r.h,
            put: (v, r) => {
                const h = Math.round(v);
                return { h, y: Math.round(clamp(r.y + r.h / 2 - h / 2, 0, c.h - h)) };
            } },
        { key: 'bright', label: 'Độ sáng', lim: () => [0.1, 1], def: 1, step: 0.05, show: pct,
            get: (r) => r.opacity, put: (v) => ({ opacity: round2(v) }) },
        ...soft,
        { key: 'height', label: 'Độ cao', sym: true, step: 4, show: (v) => `${Math.round(v)} px`,
            lim: (r) => [-(c.h - r.h) / 2, (c.h - r.h) / 2], def: 0,
            get: (r) => c.h / 2 - (r.y + r.h / 2), put: (v, r) => ({ y: Math.round(c.h / 2 - v - r.h / 2) }) },
        { key: 'side', label: 'Vị trí ngang', sym: true, step: 4, show: (v) => `${Math.round(v)} px`,
            lim: (r) => [-(c.w - r.w) / 2, (c.w - r.w) / 2], def: 0,
            get: (r) => r.x + r.w / 2 - c.w / 2, put: (v, r) => ({ x: Math.round(c.w / 2 + v - r.w / 2) }) },
        { key: 'zoom', label: 'Thu phóng', lim: () => [0.3, 3], def: 1, step: 0.05, show: pct,
            get: (r) => r.zoom, put: (v) => ({ zoom: round2(v) }) },
        { key: 'rot', label: 'Xoay', sym: true, lim: () => [-180, 180], def: 0, step: 1, show: (v) => `${Math.round(v)} độ`,
            get: (r) => r.rot, put: (v) => ({ rot: Math.round(v) }) },
        { key: 'fx', label: 'Tâm thu phóng (ngang)', lim: () => [0, 1], def: 0.5, step: 0.02, show: pct,
            get: (r) => (typeof r.fx === 'number' ? r.fx : 0.5), put: (v) => ({ fx: round2(v) }) },
        { key: 'fy', label: 'Tâm thu phóng (dọc)', lim: () => [0, 1], def: 0.5, step: 0.02, show: pct,
            get: (r) => (typeof r.fy === 'number' ? r.fy : 0.5), put: (v) => ({ fy: round2(v) }) }
    ];
}

/* the list's rows, top to bottom, with their heights */
function rows(which, opts) {
    const o = opts || {};
    const waze = o.waze || null;
    const out = [{ kind: 'choice', id: 'mode', label: 'Hiện bản đồ trên', h: 76 }, { kind: 'choice', id: 'which', label: 'Đang chỉnh', h: 76 }];
    if (which === 'hud') {
        out.push({ kind: 'choice', id: 'cardMode', label: 'Thẻ rẽ trên HUD', h: 76 });
        if (waze && waze.hudKeepShown !== null && waze.hudKeepShown !== undefined) {
            out.push({ kind: 'choice', id: 'hudKeepShown', label: 'Giữ HUD khi có thông báo', h: 76 });
        }
    } else if (which === 'card') {
        out.push({ kind: 'choice', id: 'cardMode', label: 'Thẻ rẽ trên HUD', h: 76 });
        if (waze && waze.hasTurnCard) {
            out.push({ kind: 'choice', id: 'wazeCard', label: 'Kiểu thẻ rẽ (waze)', h: 76 });
        }
        out.push({ kind: 'choice', id: 'cardBg', label: 'Màu nền thẻ rẽ', h: 76 });
        out.push({ kind: 'choice', id: 'cardFg', label: 'Màu chữ thẻ rẽ', h: 76 });
        out.push({ kind: 'choice', id: 'cardTime', label: 'Thời gian thẻ rẽ', h: 76 });
    } else if (which === 'map') {
        if (waze && waze.hasTurnCard) {
            out.push({ kind: 'choice', id: 'wazeCard', label: 'Kiểu thẻ rẽ (waze)', h: 76 });
        }
        if (waze && waze.hideBmwGuidance !== null && waze.hideBmwGuidance !== undefined) {
            out.push({ kind: 'choice', id: 'hideBmwGuidance', label: 'Ẩn hộp rẽ BMW', h: 76 });
        }
    }
    sliders(which, o.canvas).forEach((s) => out.push({ kind: 'slider', id: s.key, def: s, label: s.label, h: 104 }));
    if (which === 'card') {
        if (waze && waze.hasTurnCard) {
            out.push({ kind: 'action', id: 'cardExample', label: 'Thử thẻ rẽ (10 giây)', h: 70 });
        }
        out.push({ kind: 'action', id: 'centre', label: 'Theo vị trí bản đồ HUD', h: 70 });
        out.push({ kind: 'action', id: 'reset', label: 'Đặt lại thẻ rẽ', h: 70 });
    } else {
        out.push({ kind: 'action', id: 'centre', label: 'Căn giữa', h: 70 });
        out.push({ kind: 'action', id: 'reset', label: 'Đặt lại bản đồ này', h: 70 });
    }
    let y = 0;
    out.forEach((r) => { r.top = y; y += r.h; });
    return out;
}

/* a slider row's bar: − and + targets and the track, page px */
function bar(x, y, w) {
    const cy = y + 76;
    return { cy, minus: { x, y: y + 48, w: 86, h: 56 }, plus: { x: x + w - 86, y: y + 48, w: 86, h: 56 },
        trackX: x + 92, trackW: w - 184 };
}

function previewBox(which, canvas) {
    const c = canvasOf(which, canvas);
    const maxW = PREV.w - 40, maxH = PREV.h - 156;
    const s = Math.min(maxW / c.w, maxH / c.h);
    const w = c.w * s, h = c.h * s;
    return { s, x: PREV.x + (PREV.w - w) / 2, y: PREV.y + 52, w, h };
}

/* the rectangle's place on the page */
function rectOnPage(which, r, canvas) {
    const b = previewBox(which, canvas || r);
    return { x: b.x + r.x * b.s, y: b.y + r.y * b.s, w: r.w * b.s, h: r.h * b.s };
}

/* the focus (where the zoom centres: put it on the car) as a point of the page rectangle */
function focusOnPage(p, r) {
    const fx = typeof r.fx === 'number' ? r.fx : 0.5, fy = typeof r.fy === 'number' ? r.fy : 0.5;
    return { x: p.x + fx * p.w, y: p.y + fy * p.h };
}

/* The pivot (as a part of the rectangle) cluster-render scales and turns the layer about, for a zoom z and a focus f: the
 * focus shows in the middle when it can (the same as the helper's proxy sends). */
function pivotOf(z, f) {
    return z <= 1.001 ? 0.5 : Math.max(0, Math.min(1, (z * f - 0.5) / (z - 1)));
}

/* Where the map's layer is on the page: its rectangle p scaled by the zoom and turned by the rotation about the pivot,
 * as cluster-render draws it (it is not clipped to the rectangle: a zoomed map is bigger than it). `to(x, y)` takes a
 * point of the rectangle to the page; `corners` is the layer's four corners, clockwise from the top left. */
function layerQuad(p, r) {
    const z = typeof r.zoom === 'number' ? r.zoom : 1, ang = ((typeof r.rot === 'number' ? r.rot : 0) * Math.PI) / 180;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const px = p.x + pivotOf(z, typeof r.fx === 'number' ? r.fx : 0.5) * p.w;
    const py = p.y + pivotOf(z, typeof r.fy === 'number' ? r.fy : 0.5) * p.h;
    const to = (x, y) => {
        const dx = (x - px) * z, dy = (y - py) * z;
        return [px + dx * ca - dy * sa, py + dx * sa + dy * ca];
    };
    return { to, pivot: [px, py], corners: [to(p.x, p.y), to(p.x + p.w, p.y), to(p.x + p.w, p.y + p.h), to(p.x, p.y + p.h)] };
}

/* Liang-Barsky: the part of segment a-b inside rectangle p, as [x1, y1, x2, y2], or null */
function clipSegment(a, b, p) {
    let t0 = 0, t1 = 1;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const tests = [[-dx, a[0] - p.x], [dx, p.x + p.w - a[0]], [-dy, a[1] - p.y], [dy, p.y + p.h - a[1]]];
    for (let i = 0; i < 4; i++) {
        const q = tests[i][0], v = tests[i][1];
        if (q === 0) {
            if (v < 0) { return null; }
        } else {
            const t = v / q;
            if (q < 0) {
                if (t > t1) { return null; }
                if (t > t0) { t0 = t; }
            } else {
                if (t < t0) { return null; }
                if (t < t1) { t1 = t; }
            }
        }
    }
    return [a[0] + t0 * dx, a[1] + t0 * dy, a[0] + t1 * dx, a[1] + t1 * dy];
}

/* waze-on-cluster's state of one feed (state for the cluster's, hud_state for the HUD's) in words */
function feedText(st) {
    switch (st) {
    case 'showing': return 'đang hiện';
    case 'starting': return 'đang khởi động';
    case 'frozen': return 'bị đứng, hãy kết nối lại CarPlay';
    case 'error': return 'lỗi';
    case 'disabled': return 'bị cluster-render chặn (root: cluster-render guard-reset)';
    case 'off': return 'tắt';
    default: return 'chờ CarPlay dẫn đường';
    }
}

/* the map's state in one line (what the button app showed) from the helper's report of waze-on-cluster */
function statusLine(info) {
    const w = info.waze;
    let text, warn = false;
    if (!info.live) {
        text = 'Bản đồ: chưa có dịch vụ nền';
        warn = true;
    } else if (!w || !w.connected) {
        text = 'Bản đồ: chưa thấy waze-on-cluster';
        warn = true;
    } else if (w.bmwRoute) {
        text = 'Bản đồ: tạm ẩn khi dẫn đường BMW đang chạy';
        warn = false;
    } else if (!w.native) {
        text = `Bản đồ: ${feedText(w.state)}. waze-on-cluster cũ, cập nhật lên 0.9.0 để HUD có nền đen`;
        warn = w.state === 'frozen' || w.state === 'error';
    } else {
        /* both feeds are always named: a HUD that is off says so (it is turned on with "Hiện bản đồ trên") */
        const mapPart = info.virtualMap ? 'đồng hồ tắt (lấy thẻ rẽ cho HUD)'
            : (w.cluster ? `đồng hồ ${feedText(w.state)}` : 'đồng hồ tắt');
        const hudPart = w.hud ? `HUD ${feedText(w.hudState)}` : 'HUD tắt (chọn ở Hiện bản đồ trên)';
        text = `Bản đồ: ${mapPart}, ${hudPart}`;
        warn = (!info.virtualMap && w.state === 'frozen') || w.state === 'error'
            || w.hudState === 'frozen' || w.hudState === 'error' || w.hudState === 'disabled';
        if (w.turnCardBlocked === 'assisted_driving_view') {
            text += '; thẻ rẽ tạm ẩn (chế độ Assisted Driving)';
        } else if (w.turnCardBlocked === 'off') {
            text += '; thẻ rẽ đang tắt trên waze';
        } else if (info.hudCardMode && info.hudCardMode !== 'off' && w.hasTurnCard && (w.turnCard === 'off' || w.carplayCard === 1)) {
            text += '; bật Kiểu thẻ rẽ (waze) để hiện thẻ rẽ HUD';
            warn = true;
        }
    }
    if (info.live && info.connections === 0) {
        text += ', chưa liên kết: khởi động lại head unit một lần';
        warn = true;
    }
    return { text, warn };
}

const inRect = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

class Designer {
    constructor(client) {
        this.client = client;
        this.which = 'hud';
        this.drag = null;
        this.selected = 2;          /* the row lit red */
        this.editing = false;       /* the iDrive knob changes the lit row's value (else it moves the light) */
        this.scroll = 0;
    }

    tabIndex() {
        const i = WHICH.findIndex((m) => m[0] === this.which);
        return i >= 0 ? i : 0;
    }

    setTab(i) {
        if (i >= 0 && i < WHICH.length) {
            const changed = this.which !== WHICH[i][0];
            this.which = WHICH[i][0];
            this.editing = false;
            this.drag = null;
            if (changed) {
                this.scroll = 0;
                this.selected = 0;
            } else {
                this.scroll = clamp(this.scroll, 0, this.maxScroll());
                this.selected = clamp(this.selected, 0, this.rows().length - 1);
            }
        }
    }

    canvasNow(which, st) {
        const s = st || this.client.state();
        const key = (which || this.which) === 'map' ? 'map' : 'hud';
        const r = s[key];
        return canvasOf(key, r);
    }

    rectNow() {
        const st = this.client.state();
        return this.which === 'card' ? st.hudCard : st[this.which];
    }

    applyPatch(patch) {
        if (this.which === 'card') {
            this.client.card(patch);
        } else {
            this.client.rect(this.which, patch);
        }
    }

    wazeInfo() {
        const i = this.client.info ? this.client.info() : null;
        return i && i.live && i.waze ? i.waze : null;
    }

    /* waze-on-cluster draws the HUD itself (0.9.0 and later) */
    native() {
        const w = this.wazeInfo();
        return !!(w && w.native);
    }

    rows() {
        return rows(this.which, { canvas: this.canvasNow(this.which), waze: this.wazeInfo() });
    }

    maxScroll() {
        const rs = this.rows(), last = rs[rs.length - 1];
        return Math.max(0, last.top + last.h - LIST.h);
    }

    /* a row's top on the page */
    rowY(r) {
        return LIST.y + r.top - this.scroll;
    }

    /* what is under the finger */
    hit(x, y) {
        if (inRect(LIST, x, y)) {
            const rs = this.rows();
            for (let i = 0; i < rs.length; i++) {
                const r = rs[i], ry = this.rowY(r);
                if (y >= ry && y < ry + r.h) {
                    if (r.kind === 'slider') {
                        const b = bar(LIST.x, ry, LIST.w);
                        if (inRect(b.minus, x, y)) { return { type: 'row', i, part: 'minus' }; }
                        if (inRect(b.plus, x, y)) { return { type: 'row', i, part: 'plus' }; }
                        if (y >= ry + 48 && x >= b.trackX - 16 && x <= b.trackX + b.trackW + 16) { return { type: 'row', i, part: 'track' }; }
                    }
                    return { type: 'row', i, part: 'row' };
                }
            }
            return { type: 'list' };
        }
        const st = this.client.state();
        if (this.which === 'card') {
            const cp = rectOnPage('hud', st.hudCard, this.canvasNow('hud', st));
            if (Math.hypot(cp.x + cp.w - x, cp.y + cp.h - y) < 24) { return { type: 'cardResize' }; }
            if (inRect({ x: cp.x - 14, y: cp.y - 14, w: cp.w + 28, h: cp.h + 28 }, x, y)) { return { type: 'card' }; }
            return null;
        }
        /* the preview: the orange + places the zoom focus; on HUD, the turn card pill drags on its own; the rest of the map moves the map */
        const p = rectOnPage(this.which, st[this.which], this.canvasNow(this.which, st));
        const f = focusOnPage(p, st[this.which]);
        if (Math.hypot(f.x - x, f.y - y) < FOCUS_HIT) { return { type: 'focus' }; }
        if (this.which === 'hud' && st.hudCard && st.hudCard.mode !== 'off') {
            const cp = rectOnPage('hud', st.hudCard, this.canvasNow('hud', st));
            if (inRect({ x: cp.x - 8, y: cp.y - 8, w: cp.w + 16, h: cp.h + 16 }, x, y)) { return { type: 'card' }; }
        }
        if (inRect({ x: p.x - 10, y: p.y - 10, w: p.w + 20, h: p.h + 20 }, x, y)) { return { type: 'body' }; }
        return null;
    }

    touch(phase, x, y) {
        if (phase === 1) {
            const h = this.hit(x, y);
            const r0 = h && (h.type === 'card' || h.type === 'cardResize') ? this.client.state().hudCard : this.rectNow();
            this.drag = h ? { hit: h, x0: x, y0: y, s0: this.scroll, r0: Object.assign({}, r0), scrolling: false } : null;
            this.editing = false;
            if (h && h.type === 'row') {
                this.selected = h.i;
                if (h.part === 'track') {
                    this._slider(h.i, x);
                }
            }
            return !!this.drag;
        } else if (phase === 2 && this.drag) {
            const d = this.drag, t = d.hit.type;
            if (t === 'row' && d.hit.part === 'track') {
                this._slider(d.hit.i, x);
            } else if (t === 'row' || t === 'list') {
                if (d.scrolling || Math.abs(y - d.y0) > SCROLL_START) {
                    d.scrolling = true;
                    this.scroll = clamp(d.s0 - (y - d.y0), 0, this.maxScroll());
                }
            } else if (t === 'body') {
                this._moveRect(x, y);
            } else if (t === 'focus') {
                this._moveFocus(x, y);
            } else if (t === 'card') {
                this._moveCard(x, y);
            } else if (t === 'cardResize') {
                this._resizeCard(x, y);
            }
            return true;
        } else if (phase === 3) {
            const d = this.drag;
            if (d && d.hit.type === 'row' && !d.scrolling) {
                const h = this.hit(x, y);
                if (h && h.type === 'row' && h.i === d.hit.i && h.part === d.hit.part) {
                    this._tap(h);
                }
            }
            this.drag = null;
            return !!d;
        }
        return false;
    }

    /* ---------------- the iDrive controller ----------------
     * Like the car's own settings pages: turning moves the red row; a press on a setting starts changing it (the
     * row gets a white frame) and turning then steps its value, a press or a push left ends that; a press on a
     * choice or a command runs it. At row 0, pushing up or turning counter-clockwise hands focus to the header tabs;
     * pushed left with nothing being changed is left to the kit (it leaves the app). */
    knob(e) {
        const rs = this.rows();
        this.selected = clamp(this.selected, 0, rs.length - 1);
        const row = rs[this.selected];
        if (e.tilt) {
            if (this.editing && (e.tilt === 'W' || e.tilt === 'N' || e.tilt === 'S')) {
                this.editing = false;
                if (e.tilt === 'W') { return true; }
            }
            if (e.tilt === 'N' && this.selected === 0) {
                return false;
            }
            if (e.tilt === 'N' || e.tilt === 'S') {
                this.select(this.selected + (e.tilt === 'N' ? -1 : 1));
                return true;
            }
            if (e.tilt === 'E' && row.kind === 'slider') {
                this.editing = true;
                return true;
            }
            return false;
        }
        if (e.turn) {
            if (this.editing && row.kind === 'slider') {
                const n = Math.min(10, Math.abs(e.turn));
                for (let i = 0; i < n; i++) { this.step(row.def, e.turn > 0 ? 1 : -1); }
            } else {
                this.editing = false;
                if (this.selected === 0 && e.turn < 0) { return false; }
                this.select(this.selected + e.turn);
            }
            return true;
        }
        if (e.press) {
            if (row.kind === 'slider') {
                this.editing = !this.editing;
            } else {
                this._tap({ i: this.selected, part: 'row' });
            }
            return true;
        }
        return false;
    }

    /* light row i, scrolling the list so it shows */
    select(i) {
        const rs = this.rows();
        this.selected = clamp(i, 0, rs.length - 1);
        const r = rs[this.selected];
        if (r.top < this.scroll) {
            this.scroll = r.top;
        } else if (r.top + r.h > this.scroll + LIST.h) {
            this.scroll = r.top + r.h - LIST.h;
        }
        this.scroll = clamp(this.scroll, 0, this.maxScroll());
    }

    _tap(h) {
        const r = this.rows()[h.i];
        const w = this.wazeInfo();
        if (r.kind === 'choice' && r.id === 'mode') {
            const modes = modesFor(this.native());
            const cur = this.client.state().mode;
            const i = modes.findIndex((m) => m[0] === cur);
            this.client.setMode(modes[(i + 1) % modes.length][0]);
        } else if (r.kind === 'choice' && r.id === 'which') {
            const i = WHICH.findIndex((m) => m[0] === this.which);
            this.which = WHICH[(i + 1) % WHICH.length][0];
            this.scroll = clamp(this.scroll, 0, this.maxScroll());
            this.selected = Math.min(this.selected, this.rows().length - 1);
        } else if (r.kind === 'choice' && r.id === 'cardMode') {
            const cur = this.client.state().hudCard.mode;
            const i = CARD_MODES.findIndex((m) => m[0] === cur);
            this.client.card({ mode: CARD_MODES[(i + 1) % CARD_MODES.length][0] });
        } else if (r.kind === 'choice' && r.id === 'cardBg') {
            const cur = cardBgOf(this.client.state().hudCard)[0];
            const i = CARD_BG_COLORS.findIndex((m) => m[0] === cur);
            this.client.card({ bgColor: CARD_BG_COLORS[(i + 1) % CARD_BG_COLORS.length][0] });
        } else if (r.kind === 'choice' && r.id === 'cardFg') {
            const cur = cardFgOf(this.client.state().hudCard)[0];
            const i = CARD_FG_COLORS.findIndex((m) => m[0] === cur);
            this.client.card({ fgColor: CARD_FG_COLORS[(i + 1) % CARD_FG_COLORS.length][0] });
        } else if (r.kind === 'choice' && r.id === 'cardTime') {
            this.client.card({ showTime: !(this.client.state().hudCard.showTime !== false) });
        } else if (r.kind === 'choice' && r.id === 'wazeCard') {
            const cur = w && w.turnCard ? w.turnCard : 'top';
            const i = WAZE_CARD_MODES.findIndex((m) => m[0] === cur);
            this.client.wazeCmd({ turn_card: WAZE_CARD_MODES[(i + 1) % WAZE_CARD_MODES.length][0] });
        } else if (r.kind === 'choice' && r.id === 'hudKeepShown') {
            this.client.wazeCmd({ hud_keep_shown: !(w && w.hudKeepShown === 1) });
        } else if (r.kind === 'choice' && r.id === 'hideBmwGuidance') {
            this.client.wazeCmd({ hide_bmw_guidance: !(w && w.hideBmwGuidance === 1) });
        } else if (r.kind === 'action') {
            if (r.id === 'cardExample') { this.client.wazeCmd({ example: true }); }
            else if (r.id === 'centre') { this.client.centre(this.which); }
            else { this.client.reset(this.which); }
        } else if (r.kind === 'slider' && (h.part === 'minus' || h.part === 'plus')) {
            this.step(r.def, h.part === 'plus' ? 1 : -1);
        }
    }

    /* − or + on a setting: one step */
    step(def, dir) {
        const cur = this.rectNow();
        const lim = def.lim(cur);
        this.applyPatch(def.put(clamp(def.get(cur) + dir * def.step, lim[0], lim[1]), cur));
    }

    _slider(i, x) {
        const r = this.rows()[i];
        if (r.kind !== 'slider') {
            return;
        }
        const def = r.def, cur = this.rectNow(), lim = def.lim(cur);
        const b = bar(LIST.x, this.rowY(r), LIST.w);
        const f = clamp((x - b.trackX) / b.trackW, 0, 1);
        const v = lim[0] + f * (lim[1] - lim[0]);
        // a small pull to the default, so it is easy to hit
        const value = Math.abs(v - def.def) < (lim[1] - lim[0]) * 0.015 ? def.def : v;
        this.applyPatch(def.put(value, cur));
    }

    /* the focus follows the finger, held inside the map's rectangle */
    _moveFocus(x, y) {
        const cur = this.rectNow();
        const p = rectOnPage(this.which, cur, this.canvasNow(this.which));
        const fx = clamp((x - p.x) / p.w, 0, 1), fy = clamp((y - p.y) / p.h, 0, 1);
        this.client.rect(this.which, { fx: round2(fx), fy: round2(fy) });
    }

    /* the map follows the finger, its size kept and its place held inside the display */
    _moveRect(x, y) {
        const d = this.drag, c = this.canvasNow(this.which), b = previewBox(this.which, c), r0 = d.r0;
        const dx = (x - d.x0) / b.s, dy = (y - d.y0) / b.s;
        this.client.rect(this.which, { x: Math.round(clamp(r0.x + dx, 0, c.w - r0.w)), y: Math.round(clamp(r0.y + dy, 0, c.h - r0.h)) });
    }

    /* the HUD turn card follows the finger inside the HUD canvas */
    _moveCard(x, y) {
        const d = this.drag, c = this.canvasNow('hud'), b = previewBox('hud', c), r0 = d.r0;
        const dx = (x - d.x0) / b.s, dy = (y - d.y0) / b.s;
        this.client.card({ x: Math.round(clamp(r0.x + dx, 0, Math.max(0, c.w - r0.w))),
            y: Math.round(clamp(r0.y + dy, 0, Math.max(0, c.h - r0.h))) });
    }

    /* bottom-right handle resizes the HUD turn card live while keeping top-left anchored */
    _resizeCard(x, y) {
        const d = this.drag, c = this.canvasNow('hud'), b = previewBox('hud', c), r0 = d.r0;
        const dx = (x - d.x0) / b.s, dy = (y - d.y0) / b.s;
        const w = Math.round(clamp(r0.w + dx, 40, Math.max(40, c.w - r0.x)));
        const h = Math.round(clamp(r0.h + dy, 16, Math.max(16, c.h - r0.y)));
        this.client.card({ w, h, x: r0.x, y: r0.y });
    }

    /* ---------------- drawing ---------------- */
    draw(cv) {
        const st = this.client.state();
        cv.fillRect(0, LIST.y - 4, 1600, 520 - LIST.y + 4, C.bg);
        this._drawList(cv, st);
        this._drawPreview(cv, st);
    }

    _choiceValue(row, st, w) {
        switch (row.id) {
        case 'mode': return (MODES_NATIVE.find((m) => m[0] === st.mode) || ['', '-'])[1];
        case 'which': return (WHICH.find((m) => m[0] === this.which) || ['', ''])[1];
        case 'cardMode': return (CARD_MODES.find((m) => m[0] === st.hudCard.mode) || ['', '-'])[1];
        case 'cardBg': return cardBgOf(st.hudCard)[1];
        case 'cardFg': return cardFgOf(st.hudCard)[1];
        case 'cardTime': return st.hudCard.showTime !== false ? 'Hiện' : 'Ẩn';
        case 'wazeCard': return (WAZE_CARD_MODES.find((m) => m[0] === (w && w.turnCard)) || ['', '-'])[1];
        case 'hudKeepShown': return w && w.hudKeepShown === 1 ? 'Bật' : 'Tắt';
        case 'hideBmwGuidance': return w && w.hideBmwGuidance === 1 ? 'Bật' : 'Tắt';
        default: return '';
        }
    }

    _drawList(cv, st) {
        const rs = this.rows(), r = this.which === 'card' ? st.hudCard : st[this.which];
        const w = this.wazeInfo();
        this.selected = Math.min(this.selected, rs.length - 1);
        this.scroll = clamp(this.scroll, 0, this.maxScroll());
        cv.clip(LIST.x, LIST.y, LIST.w, LIST.h);
        rs.forEach((row, i) => {
            const y = this.rowY(row);
            if (y + row.h < LIST.y || y > LIST.y + LIST.h) {
                return;
            }
            const lit = i === this.selected;
            if (lit) {
                cv.fillRect(LIST.x, y, LIST.w, row.h, C.redFill);
                cv.fillRect(LIST.x, y, LIST.w, 3, C.redLit);
                cv.fillRect(LIST.x, y + row.h - 3, LIST.w, 3, C.redLit);
                if (this.editing) {
                    /* being changed with the knob: a white frame */
                    cv.strokeRoundRect(LIST.x + 3, y + 3, LIST.w - 6, row.h - 6, 4, 3, '#ffffff');
                }
            } else {
                cv.fillRect(LIST.x, y + row.h - 1, LIST.w, 1, C.line);
            }
            if (row.kind === 'slider') {
                this._drawSlider(cv, row, y, r, lit);
            } else {
                V.text(cv, row.label, LIST.x + 28, y + row.h / 2 + 11, 31, C.text);
                const value = this._choiceValue(row, st, w);
                const rx = LIST.x + LIST.w - 30;
                const cy = y + row.h / 2;
                let textRight = rx - 26;
                if (row.id === 'cardBg' || row.id === 'cardFg') {
                    const entry = row.id === 'cardBg' ? cardBgOf(st.hudCard) : cardFgOf(st.hudCard);
                    const sx = rx - 48, sy = cy - 12, ss = 24;
                    cv.roundRect(sx, sy, ss, ss, 4, entry[2] || '#0b0c0f');
                    cv.strokeRoundRect(sx, sy, ss, ss, 4, 1.5, lit ? C.text : C.dim);
                    if (!entry[2]) {
                        cv.line(sx + 3, sy + ss - 3, sx + ss - 3, sy + 3, 2, C.redLit);
                    }
                    textRight = sx - 12;
                }
                if (value) {
                    V.text(cv, value, textRight, y + row.h / 2 + 10, 28, lit ? C.text : C.dim, { align: 'right' });
                }
                cv.polyline([[rx - 8, cy - 11], [rx + 3, cy], [rx - 8, cy + 11]], 3, lit ? C.text : C.dim);
            }
        });
        cv.noclip();
        // scroll bar, as the car's own lists have
        const max = this.maxScroll();
        if (max > 0) {
            const bh = LIST.h * LIST.h / (LIST.h + max), by = LIST.y + (LIST.h - bh) * (this.scroll / max);
            cv.fillRect(LIST.x + LIST.w + 6, LIST.y, 2, LIST.h, C.line);
            cv.fillRect(LIST.x + LIST.w + 4, by, 6, bh, C.text);
        }
    }

    _drawSlider(cv, row, y, r, lit) {
        const def = row.def, v = def.get(r), lim = def.lim(r);
        V.text(cv, row.label, LIST.x + 28, y + 40, 31, C.text);
        V.text(cv, def.show(v), LIST.x + LIST.w - 30, y + 38, 26, lit ? C.text : C.dim, { align: 'right' });
        const b = bar(LIST.x, y, LIST.w);
        // − and +
        const mx = LIST.x + 44, px = LIST.x + LIST.w - 44;
        cv.line(mx - 11, b.cy, mx + 11, b.cy, 3, C.text);
        cv.line(px - 11, b.cy, px + 11, b.cy, 3, C.text);
        cv.line(px, b.cy - 11, px, b.cy + 11, 3, C.text);
        // the track: a thin line, the value as red segments (from the middle for a setting about 0), a white thumb
        const span = lim[1] - lim[0] || 1;
        const f = clamp((v - lim[0]) / span, 0, 1);
        cv.fillRect(b.trackX, b.cy - 1, b.trackW, 2, C.track);
        const from = def.sym ? 0.5 : 0;
        const a = b.trackX + b.trackW * Math.min(from, f), e = b.trackX + b.trackW * Math.max(from, f);
        for (let sx = a; sx < e - 1; sx += 20) {
            cv.fillRect(sx, b.cy - 5, Math.min(16, e - sx), 10, C.red);
        }
        const df = clamp((def.def - lim[0]) / span, 0, 1);
        cv.fillRect(b.trackX + b.trackW * df - 1, b.cy - 12, 2, 24, C.dim);
        const tx = b.trackX + b.trackW * f;
        cv.quad([[tx - 9, b.cy + 7], [tx - 3, b.cy - 7], [tx + 13, b.cy - 7], [tx + 7, b.cy + 7]], C.thumb);
    }

    _drawPreview(cv, st) {
        const display = this.which === 'map' ? 'map' : 'hud';
        const c = this.canvasNow(display, st);
        const b = previewBox(display, c), r = st[display], hc = st.hudCard;
        const dragCard = !!(this.drag && (this.drag.hit.type === 'card' || this.drag.hit.type === 'cardResize'));
        if (this.which === 'card' || dragCard) {
            V.text(cv, `Thẻ rẽ HUD  ${c.w} x ${c.h}`, PREV.x + 20, PREV.y + 32, 26, C.text, { font: 'bold' });
            V.text(cv, `${Math.round(hc.w)} x ${Math.round(hc.h)} tại ${Math.round(hc.x)}, ${Math.round(hc.y)}${!hc.placed ? ' (theo bản đồ)' : ''}`,
                PREV.x + PREV.w - 20, PREV.y + 32, 22, C.dim, { align: 'right' });
        } else {
            V.text(cv, `${display === 'hud' ? 'HUD' : 'Đồng hồ'}  ${c.w} x ${c.h}`, PREV.x + 20, PREV.y + 32, 26, C.text, { font: 'bold' });
            const follows = this.native() && display === 'hud' && !r.placed;     /* the place is waze-on-cluster's */
            V.text(cv, `${Math.round(r.w)} x ${Math.round(r.h)} tại ${Math.round(r.x)}, ${Math.round(r.y)}${follows ? ' (theo waze)' : ''}`,
                PREV.x + PREV.w - 20, PREV.y + 32, 22, C.dim, { align: 'right' });
        }
        // the display
        cv.roundRect(b.x, b.y, b.w, b.h, 10, '#000000');
        cv.strokeRoundRect(b.x, b.y, b.w, b.h, 10, 2, C.line);
        for (let i = 1; i < 8; i++) {
            cv.line(b.x + (b.w * i) / 8, b.y, b.x + (b.w * i) / 8, b.y + b.h, 1, '#14161a');
        }
        for (let i = 1; i < 5; i++) {
            cv.line(b.x, b.y + (b.h * i) / 5, b.x + b.w, b.y + (b.h * i) / 5, 1, '#14161a');
        }
        const p = rectOnPage(display, r, c);
        const info = this.client.info ? this.client.info() : { live: false };
        const w = info.waze;
        /* is the map on this display: waze-on-cluster's report (0.9.0), else what the mode asks */
        const shown = this.native() ? (display === 'hud' ? !!w.hud : (!info.virtualMap && !!w.cluster))
            : (st.mode === 'both' || st.mode === display);
        /* the map as the display draws it: its rectangle zoomed and turned about the pivot, reaching past the rectangle,
         * cut at the display's own edge only */
        const q = layerQuad(p, r);
        cv.clip(b.x, b.y, b.w, b.h);
        cv.quad(q.corners, shown ? C.map : C.off);
        this._roads(cv, p, q, shown);
        if (display === 'hud' && shown) {
            this._softEdges(cv, p, q, r);
        }
        if (Math.abs(r.zoom - 1) > 0.005 || Math.abs(r.rot) > 0.5) {
            /* where the rectangle is before the zoom and turn: the focus + sits in it */
            cv.polyline([[p.x, p.y], [p.x + p.w, p.y], [p.x + p.w, p.y + p.h], [p.x, p.y + p.h], [p.x, p.y]], 1.5, C.dim);
        }
        cv.polyline(q.corners.concat([q.corners[0]]), this.which === 'card' ? 1.5 : 3, shown ? C.accent : C.dim);
        if (display === 'hud' && hc && hc.mode !== 'off') {
            this._drawCardPreview(cv, rectOnPage('hud', hc, c), hc, dragCard);
        }
        cv.noclip();
        if (!shown && this.which !== 'card') {
            V.text(cv, 'không hiện trên màn này', p.x + 12, p.y + 30, 20, C.dim);
        }
        if (this.which !== 'card') {
            // the focus: a ring with a cross, put on the car so the zoom keeps it in the middle
            const f = focusOnPage(p, r);
            cv.circle(f.x, f.y, 15, C.focus);
            cv.circle(f.x, f.y, 11, shown ? C.map : C.off);
            cv.line(f.x - 20, f.y, f.x + 20, f.y, 3, C.focus);
            cv.line(f.x, f.y - 20, f.x, f.y + 20, 3, C.focus);
        }
        // help, the map's state (as the older button app showed it) and whether the settings are kept
        const ly = b.y + b.h + 28;
        const help = this.which === 'card'
            ? 'Kéo thẻ rẽ để di chuyển, kéo góc dưới phải để đổi kích thước.'
            : (this.which === 'hud' && hc && hc.mode !== 'off'
                ? 'Kéo bản đồ hoặc thẻ rẽ để di chuyển, kéo dấu + cam vào vị trí xe.'
                : 'Kéo bản đồ để di chuyển, kéo dấu + cam vào vị trí xe.');
        V.text(cv, help, PREV.x + 20, ly, 20, C.dim);
        const line = statusLine(info);
        V.text(cv, line.text, PREV.x + 20, ly + 28, 20, line.warn ? C.warn : C.dim);
        let saved = 'Chưa kết nối dịch vụ nền: chế độ thử', col = C.warn;
        if (info.live) {
            const from = info.loaded && info.loaded.from;
            saved = from === 'saved' ? 'Tự động lưu. Đã khôi phục cài đặt đã lưu.'
                : from === 'backup' ? 'Tự động lưu. Đã khôi phục từ bản sao lưu.'
                    : 'Tự động lưu. Lúc khởi động không có cài đặt đã lưu.';
            col = from === 'saved' || from === 'backup' ? C.dim : C.warn;
            if (info.note) { saved = info.note; col = C.warn; }
        }
        V.text(cv, saved, PREV.x + 20, ly + 56, 20, col);
    }

    /* turn card overlay preview on the HUD canvas in the chosen background & foreground colors */
    _drawCardPreview(cv, cp, hc, lit) {
        const active = this.which === 'card' || !!lit;
        const bgEntry = cardBgOf(hc), fgEntry = cardFgOf(hc);
        const fg = fgEntry[2];
        const fgDim = fgEntry[0] === 'black' ? '#4a4e58' : fg;
        const border = active ? C.focus : (hc.active ? '#46d369' : '#6c7a89');
        if (bgEntry[2]) {
            cv.roundRect(cp.x, cp.y, cp.w, cp.h, 6, bgEntry[2]);
        }
        cv.strokeRoundRect(cp.x, cp.y, cp.w, cp.h, 6, active ? 3 : 1.5, border);
        /* left turn arrow */
        const ah = Math.max(8, cp.h * 0.56);
        const ax = cp.x + Math.max(8, cp.h * 0.38);
        const ay = cp.y + cp.h / 2;
        cv.polyline([[ax + ah * 0.35, ay + ah * 0.4], [ax + ah * 0.35, ay - ah * 0.15], [ax - ah * 0.3, ay - ah * 0.15]], 2.5, fg);
        cv.polyline([[ax - ah * 0.05, ay - ah * 0.4], [ax - ah * 0.35, ay - ah * 0.15], [ax - ah * 0.05, ay + ah * 0.1]], 2.5, fg);
        /* distance + road bars, plus optional right-side time block */
        const showTime = hc.showTime !== false;
        const tx = ax + ah * 0.85;
        const rightEnd = cp.x + cp.w - 10;
        const timeW = showTime && rightEnd - tx > 48 ? Math.max(20, Math.min(48, (rightEnd - tx) * 0.3)) : 0;
        const divX = timeW ? rightEnd - timeW - 6 : rightEnd;
        const tw = Math.max(12, divX - tx - (timeW ? 6 : 0));
        if (cp.h >= 24) {
            cv.fillRect(tx, cp.y + cp.h * 0.24, tw * 0.45, Math.max(3, cp.h * 0.2), fg);
            cv.fillRect(tx, cp.y + cp.h * 0.6, tw * 0.85, Math.max(2, cp.h * 0.16), fgDim);
        } else {
            cv.fillRect(tx, ay - 2, tw * 0.65, 4, fg);
        }
        if (timeW) {
            const padY = Math.max(4, cp.h * 0.18);
            cv.line(divX, cp.y + padY, divX, cp.y + cp.h - padY, 1.5, '#606670');
            const ex = divX + 6;
            if (cp.h >= 24) {
                cv.fillRect(ex, cp.y + cp.h * 0.24, timeW * 0.85, Math.max(3, cp.h * 0.2), fg);
                cv.fillRect(ex, cp.y + cp.h * 0.6, timeW * 0.65, Math.max(2, cp.h * 0.16), fgDim);
            } else {
                cv.fillRect(ex, ay - 2, timeW * 0.85, 4, fg);
            }
        }
        /* bottom-right corner handle on the dedicated Turn card tab */
        if (this.which === 'card') {
            const hs = 12;
            cv.roundRect(cp.x + cp.w - hs, cp.y + cp.h - hs, hs, hs, 2, C.focus);
            cv.strokeRoundRect(cp.x + cp.w - hs, cp.y + cp.h - hs, hs, hs, 2, 1.5, C.thumb);
        }
    }

    /* the soft edges as the HUD shows them: black bands along the layer's own sides (zoomed and turned with it), darker
     * towards the sides (black is no light there) */
    _softEdges(cv, p, q, r) {
        const fe = typeof r.fe === 'number' ? r.fe : 0.15;
        const side = Math.min(p.w, p.h) * fe;
        const N = 10;
        if (side < 1) {
            return;
        }
        const ring = (inset) => [q.to(p.x + inset, p.y + inset), q.to(p.x + p.w - inset, p.y + inset),
            q.to(p.x + p.w - inset, p.y + p.h - inset), q.to(p.x + inset, p.y + p.h - inset)];
        for (let i = 0; i < N; i++) {
            const t = (i + 0.5) / N;                       /* 0 at the side, 1 inside */
            const a = Math.round(255 * (1 - t * t * (3 - 2 * t)));
            const col = `#000000${(a < 16 ? '0' : '') + a.toString(16)}`;
            const o = ring(side * i / N), n = ring(side * (i + 1) / N);
            for (let k = 0; k < 4; k++) {
                const k2 = (k + 1) % 4;
                cv.quad([o[k], o[k2], n[k2], n[k]], col);
            }
        }
    }

    /* a sample map: roads kept to the rectangle, then zoomed and turned with it */
    _roads(cv, p, q, shown) {
        const k = Math.min(p.w, p.h) / 2;
        const ox = p.x + p.w / 2, oy = p.y + p.h / 2;
        const pt = (ux, uy) => [ox + ux * k * 1.4, oy + uy * k * 1.4];
        const col = shown ? ['#2f6f82', '#245a6a', '#3a8aa0'] : ['#3a3a3a', '#333333', '#444444'];
        const road = (pts, w, c) => {
            for (let i = 0; i + 1 < pts.length; i++) {
                const seg = clipSegment(pt(pts[i][0], pts[i][1]), pt(pts[i + 1][0], pts[i + 1][1]), p);
                if (seg) {
                    const a = q.to(seg[0], seg[1]), b = q.to(seg[2], seg[3]);
                    cv.line(a[0], a[1], b[0], b[1], w, c);
                }
            }
        };
        road([[-2, -0.55], [-0.6, -0.3], [0.3, -0.35], [2, 0.1]], 7, col[0]);
        road([[-1.6, 0.7], [-0.4, 0.25], [0.5, 0.2], [1.8, 0.8]], 6, col[0]);
        road([[-0.5, -2], [-0.3, -0.5], [-0.35, 0.4], [-0.1, 2]], 5, col[1]);
        road([[0.9, -2], [0.6, -0.4], [0.5, 0.5], [0.8, 2]], 5, col[1]);
        road([[-2, 0], [2, 0]], 2, col[2]);
        road([[0, -2], [0, 2]], 2, col[2]);
    }
}

module.exports = { Designer, sliders, rows, bar, statusLine, previewBox, rectOnPage, focusOnPage, layerQuad, pivotOf, MODES, MODES_NATIVE, WHICH, TABS, CARD_MODES, WAZE_CARD_MODES, CARD_BG_COLORS, CARD_FG_COLORS, PREV, LIST };
