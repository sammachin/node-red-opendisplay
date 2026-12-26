'use strict';
/**
 * Node-RED's side of the Bluetooth process (ble-worker.js): starts it when needed, gives it one job at a time,
 * and replaces it if it crashes or hangs. It listens for advertisements whenever it has no job.
 */

const path = require('path');
const { fork } = require('child_process');

const PRIORITY = { led: 0, read: 1, upload: 2 };
const norm = (target) => String(target).trim().toLowerCase();

class BleClient {
    constructor(opts = {}) {
        this.opts = {
            worker: path.join(__dirname, 'ble-worker.js'), args: [],
            stallMs: 60000, // silent for this long during a job = hung
            limits: { led: 120000, read: 120000, upload: 900000 },
            idleMs: 60000, checkMs: 1000, retryMs: 1000,
            ...opts
        };
        this.child = null;
        this.nextId = 1;
        this.requests = new Map(); // id -> { resolve, reject, onProgress, log }
        this.queue = [];
        this.running = null;
        this.watchers = new Set();
        this.last = new Map(); // target -> latest advertisement
        this.retryDelay = this.opts.retryMs;
    }

    // ---- process ----------------------------------------------------------
    start() {
        if (this.child) return this.child;
        const child = fork(this.opts.worker, this.opts.args, {
            serialization: 'advanced', // keeps Buffers
            execArgv: [], // not Node-RED's: a shared --inspect port would stop it starting
            detached: true, // Ctrl-C goes to Node-RED only, which then closes it
            windowsHide: true,
            stdio: ['ignore', 'inherit', 'inherit', 'ipc']
        });
        this.child = child;
        this.heard = Date.now();
        child.on('message', (m) => { if (child === this.child) this.onMessage(m); });
        child.on('error', (err) => this.lost(child, `Could not run the Bluetooth process: ${err.message}`));
        child.on('exit', (code, signal) => this.lost(child, `The Bluetooth process stopped unexpectedly (${signal || 'code ' + code})`));
        // Never keep Node-RED from exiting.
        child.unref();
        if (child.channel) child.channel.unref();
        return child;
    }

    /** The process is gone or being given up on: fail what it was doing and carry on with a new one. */
    lost(child, message) {
        if (child !== this.child) return;
        this.child = null;
        child.kill('SIGKILL'); // a process blocked in a system call ignores anything gentler
        const requests = [...this.requests.values()];
        this.requests.clear();
        for (const r of requests) r.reject(new Error(message));
        for (const w of this.watchers) if (w.onDown) w.onDown(message);
        this.scheduleSync();
    }

    onMessage(m) {
        this.heard = Date.now();
        if (m.type === 'advertisement') {
            this.last.set(m.target, m.data);
            for (const w of this.watchers) if (w.target === m.target) w.onAdvertisement(m.data);
            return;
        }
        const r = this.requests.get(m.id);
        if (!r) return;
        if (m.type === 'progress') { if (r.onProgress) r.onProgress(m.sent, m.total); return; }
        if (m.type === 'log') { if (r.log) r.log(m.message); return; }
        this.requests.delete(m.id);
        if (m.type === 'error') r.reject(new Error(m.message)); else r.resolve(m.value);
        if (m.restart) this.lost(this.child, 'Restarting Bluetooth after a failed connection');
    }

    request(message, { onProgress, log } = {}) {
        clearTimeout(this.idleTimer);
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const child = this.start();
            this.requests.set(id, { resolve, reject, onProgress, log });
            child.send({ ...message, id }, (err) => { if (err) this.lost(child, `Lost the Bluetooth process: ${err.message}`); });
        }).finally(() => this.checkIdle());
    }

    checkIdle() {
        clearTimeout(this.idleTimer);
        if (!this.child || this.busy()) return;
        this.idleTimer = setTimeout(() => { if (!this.busy()) this.stop(); }, this.opts.idleMs);
        this.idleTimer.unref();
    }

    busy() { return !!(this.running || this.queue.length || this.requests.size || this.watchers.size); }

    /** Close the process; the next request starts a new one. */
    stop() {
        const child = this.child;
        this.child = null;
        this.last.clear();
        if (child && child.connected) child.disconnect();
    }

    // ---- jobs -------------------------------------------------------------
    /**
     * Connect to a display and run one of operations.js. LED jobs go before waiting images. A job with the same
     * `replaces` as a waiting one takes its place, and the old one resolves to { superseded: true }.
     */
    job(op, target, args, { replaces, onProgress, log } = {}) {
        return new Promise((resolve, reject) => {
            const key = replaces === undefined ? null : `${op}:${norm(target)}:${replaces}`;
            const old = key ? this.queue.findIndex((j) => j.key === key) : -1;
            if (old >= 0) this.queue.splice(old, 1)[0].resolve({ superseded: true });
            this.queue.push({ op, target, args, key, onProgress, log, resolve, reject });
            this.pump();
        });
    }

    async pump() {
        if (this.running || !this.queue.length) return;
        const best = Math.min(...this.queue.map((j) => PRIORITY[j.op]));
        const j = this.queue.splice(this.queue.findIndex((x) => PRIORITY[x.op] === best), 1)[0];
        this.running = j;
        const stopWatchdog = this.watchdog(this.opts.limits[j.op]);
        try {
            j.resolve(await this.request({ type: 'job', op: j.op, target: j.target, args: j.args, debug: !!j.log }, j));
        } catch (err) { j.reject(err); }
        stopWatchdog();
        this.running = null;
        this.pump();
        this.checkIdle();
    }

    watchdog(limit) {
        this.heard = Date.now();
        const end = Date.now() + limit;
        let tick = Date.now();
        const t = setInterval(() => {
            const now = Date.now(), late = now - tick > this.opts.checkMs * 3;
            tick = now;
            // If we were the one held up (or the computer slept), its messages are still waiting to be read.
            if (late) { this.heard = now; return; }
            if (!this.child) return;
            if (now - this.heard > this.opts.stallMs) this.lost(this.child, 'Bluetooth stopped responding and was restarted');
            else if (now > end) this.lost(this.child, 'Bluetooth took too long and was restarted');
        }, this.opts.checkMs);
        return () => clearInterval(t);
    }

    // ---- listening --------------------------------------------------------
    scan(seconds) { return this.request({ type: 'scan', seconds }); }

    sync() {
        return this.request({ type: 'watch', targets: [...new Set([...this.watchers].map((w) => w.target))] });
    }

    /** Get listening again after losing the process, trying less often each time. */
    scheduleSync() {
        clearTimeout(this.syncTimer);
        if (!this.watchers.size) return;
        this.syncTimer = setTimeout(() => {
            if (!this.watchers.size) return;
            this.sync().then(() => { this.retryDelay = this.opts.retryMs; }, () => this.scheduleSync());
        }, this.retryDelay);
        this.syncTimer.unref();
        this.retryDelay = Math.min(this.retryDelay * 2, 60000);
    }

    /**
     * Call onAdvertisement(manufacturerData) when a display's advertisement changes, and onDown(message) if
     * listening is interrupted (it restarts by itself). Resolves to a stop function.
     */
    async watch(target, onAdvertisement, onDown) {
        const w = { target: norm(target), onAdvertisement, onDown };
        this.watchers.add(w);
        const remove = () => {
            this.watchers.delete(w);
            if (![...this.watchers].some((x) => x.target === w.target)) this.last.delete(w.target);
        };
        try { await this.sync(); } catch (err) { remove(); throw err; }
        // Unchanged advertisements are not repeated, so a second listener needs the current one.
        if (this.last.has(w.target)) onAdvertisement(this.last.get(w.target));
        return async () => {
            if (!this.watchers.has(w)) return;
            remove();
            if (this.child) await this.sync().catch(() => {});
        };
    }
}

module.exports = { BleClient, client: new BleClient() };
