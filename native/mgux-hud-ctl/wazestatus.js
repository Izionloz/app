// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * wazestatus - what waze-on-cluster reports about itself, read from the status file it writes
 * (/run/waze-on-cluster/status.json, mode 0644, the same line its control socket sends: {"ev":"status",...}).
 * Reading the file takes nothing from the control socket, which has one owner at a time and belongs to waze-on-cluster's
 * own app: choosing the cluster, the HUD or both, and the HUD map's size and place, stay with that app.
 *
 * waze-on-cluster 0.9.0 and later draws the HUD's map itself (`hud_state`); 0.14.21+ writes status.json only when its
 * text changes (so an older mtime is still live while `isAlive()` holds); 0.15.0+ adds the turn card (`turn_card`),
 * 0.16.7+ `bmw_route`, and 0.19.0+ `turn_card_size_pct`.
 * Node 8 compatible; the process never exits on an error.
 */
'use strict';

const fs = require('fs');

const POLL_MS = 2000;
const STALE_MS = 15000;        /* older than this counts as live only when isAlive() says waze-on-cluster runs */

const numOrNull = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

/* True when a Linux process named waze-on-cluster is running (checked only when status.json has not changed recently). */
function wazeProcessRunning() {
    try {
        const entries = fs.readdirSync('/proc');
        for (let i = 0; i < entries.length; i++) {
            const p = entries[i];
            if (!/^\d+$/.test(p)) {
                continue;
            }
            try {
                if (fs.readFileSync(`/proc/${p}/comm`, 'utf8').trim() === 'waze-on-cluster') {
                    return true;
                }
            } catch (e) { /* exited meanwhile */ }
        }
    } catch (e) { /* not Linux or unreadable */ }
    return false;
}

class WazeStatus {
    constructor(opts) {
        const o = opts || {};
        this.file = o.file || '/run/waze-on-cluster/status.json';
        this.onChange = o.onChange || (() => {});
        this.now = o.now || Date.now;
        this.isAlive = typeof o.isAlive === 'function' ? o.isAlive : () => false;
        this.status = null;            /* the last status line, null when the file is missing or stale */
        this.timer = null;
        this.last = '';
    }

    open() {
        if (!this.timer) {
            this.poll();
            this.timer = setInterval(() => this.poll(), POLL_MS);
        }
    }

    close() {
        clearInterval(this.timer);
        this.timer = null;
    }

    poll() {
        let st = null;
        try {
            const age = this.now() - fs.statSync(this.file).mtime.getTime();
            if (age <= STALE_MS || this.isAlive()) {
                const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                if (j && j.ev === 'status') {
                    st = j;
                }
            }
        } catch (e) { /* not there, or being replaced: the next poll */ }
        this.status = st;
        const sum = JSON.stringify(this.summary());
        if (sum !== this.last) {
            this.last = sum;
            try { this.onChange(); } catch (e) { /* the helper never stops for it */ }
        }
    }

    /* this waze-on-cluster draws the HUD's map itself */
    native() {
        return !!(this.status && typeof this.status.hud_state === 'string');
    }

    /* waze-on-cluster 0.15.0+ renders a turn card overlay on the cluster feed */
    hasTurnCard() {
        return !!(this.status && typeof this.status.turn_card === 'string');
    }

    summary() {
        const s = this.status || {};
        return {
            connected: !!this.status,
            native: this.native(),
            hasTurnCard: this.hasTurnCard(),
            state: s.state || null,
            reason: s.reason || null,
            cluster: numOrNull(s.cluster),
            hud: numOrNull(s.hud),
            hudState: s.hud_state || null,
            hudWidthPct: numOrNull(s.hud_width_pct),
            hudMaxPct: numOrNull(s.hud_max_pct),
            hudStandardPct: numOrNull(s.hud_standard_pct),
            hudX: numOrNull(s.hud_x),
            hudY: numOrNull(s.hud_y),
            hudKeepShown: numOrNull(s.hud_keep_shown),
            hideBmwGuidance: numOrNull(s.hide_bmw_guidance),
            turnCard: typeof s.turn_card === 'string' ? s.turn_card : null,
            turnCardSizePct: numOrNull(s.turn_card_size_pct),
            carplayCard: numOrNull(s.carplay_card),
            turnCardBlocked: typeof s.turn_card_blocked === 'string' && s.turn_card_blocked ? s.turn_card_blocked : null,
            bmwRoute: s.bmw_route === 1 || s.bmw_route === true,
            hosted: s.hosted === 1 || s.hosted === true
        };
    }
}

module.exports = { WazeStatus, wazeProcessRunning };
