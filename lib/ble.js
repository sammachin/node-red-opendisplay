'use strict';
/**
 * BLE transport and device operations for OpenDisplay (service/characteristic 0x2446).
 * Uses @abandonware/noble, loaded lazily so the rest of the package works without Bluetooth.
 */

const zlib = require('zlib');
const P = require('./protocol');

let noble = null;
function getNoble() {
    if (!noble) {
        try { noble = require('@abandonware/noble'); } catch (e) {
            throw new Error(`Bluetooth unavailable: could not load @abandonware/noble (${e.message})`);
        }
        noble.setMaxListeners(50);
    }
    return noble;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitPoweredOn(timeout = 10000) {
    const n = getNoble();
    if (n._state === 'poweredOn' || n.state === 'poweredOn') return n;
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => { n.removeListener('stateChange', on); reject(new Error(`Bluetooth adapter not ready (state: ${n.state})`)); }, timeout);
        function on(state) {
            if (state === 'poweredOn') { clearTimeout(t); n.removeListener('stateChange', on); resolve(n); }
        }
        n.on('stateChange', on);
    });
}

// ---------------------------------------------------------------------------
// Scanning (one shared scan, many listeners)
// ---------------------------------------------------------------------------
const seen = new Map(); // peripheral id -> { peripheral, name, address, rssi, last }
let scanUsers = 0;

function isOpenDisplay(p) {
    const adv = p.advertisement || {};
    const name = adv.localName || '';
    const md = adv.manufacturerData;
    return /^OD[0-9A-Fa-f]{6}/.test(name) ||
        (md && md.length >= 2 && md[0] === 0x46 && md[1] === 0x24) ||
        (adv.serviceUuids || []).some((u) => u.toLowerCase() === P.SERVICE_UUID || u.toLowerCase().startsWith('00002446'));
}

function onDiscover(p) {
    const prev = seen.get(p.id);
    seen.set(p.id, {
        peripheral: p,
        id: p.id,
        address: p.address && p.address !== 'unknown' ? p.address : '',
        name: (p.advertisement && p.advertisement.localName) || (prev && prev.name) || '',
        rssi: p.rssi,
        isOpenDisplay: isOpenDisplay(p) || !!(prev && prev.isOpenDisplay),
        last: Date.now()
    });
    const md = p.advertisement && p.advertisement.manufacturerData;
    if (!md) return;
    for (const w of watchers) if (matches(seen.get(p.id), w.target)) w.onAdvertisement(md);
}

let scanning = false;
let scanPauses = 0;
let scanChain = Promise.resolve();
const within = (p, ms) => Promise.race([p, sleep(ms)]);

/** Start or stop the radio scan so it matches what is wanted now. Calls run one after another. */
function applyScan() {
    const run = async () => {
        const want = scanUsers > 0 && scanPauses === 0;
        if (want === scanning || !noble) return;
        if (want) {
            await within(noble.startScanningAsync([], true), 5000);
            scanning = true;
        } else {
            scanning = false;
            await within(noble.stopScanningAsync().catch(() => {}), 3000);
        }
    };
    const next = scanChain.then(run);
    scanChain = next.catch(() => {});
    return next;
}

/** The adapter was reset, or something else stopped our scan: start again if it is still wanted. */
function onScanLost() {
    if (!scanning) return;
    scanning = false;
    setTimeout(() => applyScan().catch(() => {}), 1000);
}
function onAdapterState(state) {
    if (state === 'poweredOn') applyScan().catch(() => {}); else scanning = false;
}

async function startScan() {
    const n = await waitPoweredOn();
    if (scanUsers++ === 0) {
        n.on('discover', onDiscover);
        n.on('scanStop', onScanLost);
        n.on('stateChange', onAdapterState);
    }
    try { await applyScan(); } catch (err) { await stopScan(); throw err; }
}

async function stopScan() {
    scanUsers = Math.max(0, scanUsers - 1);
    if (scanUsers === 0 && noble) {
        noble.removeListener('discover', onDiscover);
        noble.removeListener('scanStop', onScanLost);
        noble.removeListener('stateChange', onAdapterState);
    }
    await applyScan().catch(() => {});
}

/** Many adapters cannot open a connection while scanning, so hold the scan while `fn` connects. */
async function withScanPaused(fn) {
    scanPauses++;
    try {
        await applyScan().catch(() => {});
        return await fn();
    } finally {
        scanPauses--;
        applyScan().catch(() => {});
    }
}

const watchers = new Set();
/** Listen for a display's advertisements until the returned function is called. */
async function watch(target, onAdvertisement) {
    const w = { target, onAdvertisement };
    await startScan();
    watchers.add(w);
    return async () => { if (watchers.delete(w)) await stopScan(); };
}

function matches(entry, target) {
    const t = String(target).trim().toLowerCase();
    return [entry.id, entry.address, entry.name].some((v) => v && String(v).toLowerCase() === t);
}

/** Scan for `seconds` and return OpenDisplay devices heard. */
async function scan(seconds = 5) {
    await startScan();
    try { await sleep(seconds * 1000); } finally { await stopScan(); }
    const since = Date.now() - seconds * 1000 - 500;
    return [...seen.values()].filter((e) => e.isOpenDisplay && e.last >= since)
        .map(({ id, address, name, rssi }) => ({ id, address, name, rssi }))
        .sort((a, b) => (b.rssi || -999) - (a.rssi || -999));
}

/** Find a peripheral by id (macOS), MAC address (Linux) or advertised name. */
async function findPeripheral(target, timeout = 15000) {
    for (const e of seen.values()) if (matches(e, target)) return e.peripheral;
    await startScan();
    try {
        const until = Date.now() + timeout;
        while (Date.now() < until) {
            for (const e of seen.values()) if (matches(e, target)) return e.peripheral;
            await sleep(200);
        }
    } finally { await stopScan(); }
    throw new Error(`Display "${target}" not found (is it in range and awake?)`);
}

// ---------------------------------------------------------------------------
// Session: one connection, notification queue, request/response helpers
// ---------------------------------------------------------------------------
class Session {
    constructor(peripheral, characteristic, log) {
        this.peripheral = peripheral;
        this.char = characteristic;
        this.log = log || (() => {});
        this.queue = [];
        this.waiter = null;
        this.closed = false;
        this.onData = (data) => {
            this.log(`<- ${data.toString('hex')}`);
            if (this.waiter) { const w = this.waiter; this.waiter = null; w.resolve(Buffer.from(data)); } else this.queue.push(Buffer.from(data));
        };
        this.onDisconnect = () => {
            this.closed = true;
            if (this.waiter) { const w = this.waiter; this.waiter = null; w.reject(new Error('Display disconnected')); }
        };
        const props = characteristic.properties || [];
        this.canWriteNoResp = props.includes('writeWithoutResponse');
        this.canWriteResp = props.includes('write') || !this.canWriteNoResp;
        const mtu = Number(peripheral.mtu);
        // ATT payload is MTU-3; a frame is 2 opcode bytes + data.
        this.chunkSize = mtu > 23 ? Math.min(P.CHUNK_SIZE, mtu - 3 - 2) : P.CHUNK_SIZE;
    }

    async init() {
        this.char.on('data', this.onData);
        this.peripheral.once('disconnect', this.onDisconnect);
        await this.char.subscribeAsync();
    }

    async write(buf, fast = false) {
        if (this.closed) throw new Error('Display disconnected');
        this.log(`-> ${buf.length > 24 ? buf.subarray(0, 24).toString('hex') + `... (${buf.length} B)` : buf.toString('hex')}`);
        const withoutResponse = fast ? this.canWriteNoResp : !this.canWriteResp;
        await this.char.writeAsync(buf, withoutResponse);
    }

    read(timeout) {
        if (this.queue.length) return Promise.resolve(this.queue.shift());
        if (this.closed) return Promise.reject(new Error('Display disconnected'));
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => { this.waiter = null; reject(new Error(`Timed out after ${timeout / 1000}s waiting for display`)); }, timeout);
            this.waiter = {
                resolve: (v) => { clearTimeout(t); resolve(v); },
                reject: (e) => { clearTimeout(t); reject(e); }
            };
        });
    }

    /** Read until a frame answers one of `cmdLows` (OK or error); skip up to `maxStray` other frames. */
    async readFor(cmdLows, timeout, maxStray = 8) {
        const want = [].concat(cmdLows);
        for (let i = 0; i <= maxStray; i++) {
            const buf = await this.read(timeout);
            const r = P.parseReply(buf);
            if ((r.ok || r.error) && want.includes(r.cmd)) return { buf, ...r };
            this.log(`ignoring stray frame ${buf.toString('hex')}`);
        }
        throw new Error('Too many unexpected frames from display');
    }

    async close() {
        this.char.removeListener('data', this.onData);
        this.peripheral.removeListener('disconnect', this.onDisconnect);
        if (!this.closed) {
            try { await this.char.unsubscribeAsync(); } catch (e) { /* ignore */ }
            try { await this.peripheral.disconnectAsync(); } catch (e) { /* ignore */ }
        }
        this.closed = true;
    }
}

async function connect(target, { log, timeout = 20000 } = {}) {
    await waitPoweredOn();
    const peripheral = await findPeripheral(target, timeout);
    return withScanPaused(async () => {
        const conn = peripheral.connectAsync();
        await Promise.race([conn, sleep(timeout).then(() => { throw new Error('Timed out connecting to display'); })]);
        try {
            const { characteristics } = await peripheral.discoverSomeServicesAndCharacteristicsAsync([P.SERVICE_UUID], [P.CHAR_UUID]);
            const ch = characteristics.find((c) => c.uuid.toLowerCase() === P.CHAR_UUID || c.uuid.toLowerCase().startsWith('00002446'));
            if (!ch) throw new Error('Device does not expose the OpenDisplay characteristic (0x2446)');
            const s = new Session(peripheral, ch, log);
            await s.init();
            return s;
        } catch (err) {
            await peripheral.disconnectAsync().catch(() => {});
            throw err;
        }
    });
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** Read and assemble the stored config blob (0x0040), then parse it. */
async function readConfig(session) {
    await session.write(P.cmd(P.CMD.READ_CONFIG));
    let first;
    for (let i = 0; i < 8; i++) {
        first = await session.readFor(0x40, 5000);
        // a late chunk of an earlier read has a non-zero chunk number
        if (first.error || first.buf.length < 4 || first.buf.readUInt16LE(2) === 0) break;
    }
    if (first.error) throw new Error(P.describeError(first));
    if (first.buf.length >= 3 && first.buf[2] === 0xfe && first.buf.length === 3) throw new Error(P.describeError({ cmd: 0x40, code: 0xfe }));
    const c0 = first.buf.subarray(2);
    const total = c0.readUInt16LE(2);
    const parts = [c0.subarray(4)];
    let have = parts[0].length, expected = 1, prev = first.buf;
    while (have < total) {
        const next = await session.readFor(0x40, 3000);
        if (next.buf.equals(prev)) continue; // duplicated notification
        const c = next.buf.subarray(2);
        const num = c.readUInt16LE(0);
        if (num !== expected) throw new Error(`Config read lost a chunk (expected ${expected}, got ${num})`);
        if (c.length <= 2) throw new Error('Config read stalled');
        parts.push(c.subarray(2));
        have += c.length - 2;
        expected++;
        prev = next.buf;
    }
    const blob = Buffer.concat(parts);
    return P.parseConfig(blob);
}

async function readFirmware(session) {
    await session.write(P.cmd(P.CMD.FIRMWARE_VERSION));
    const r = await session.readFor(0x43, 3000);
    if (!r.ok) return null;
    const d = r.buf.subarray(2);
    return d.length >= 2 ? { major: d[0], minor: d[1], raw: d.toString('hex') } : { raw: d.toString('hex') };
}

/**
 * Upload a packed frame and wait for the refresh.
 * @param {Session} session
 * @param {Buffer} frame
 * @param {{compress?:boolean, refreshMode?:number, onProgress?:(sent:number,total:number)=>void}} opts
 */
async function upload(session, frame, opts = {}) {
    const { refreshMode = 0, onProgress = () => {} } = opts;
    let payload = frame, compressed = null;
    if (opts.compress) {
        compressed = zlib.deflateSync(frame, { windowBits: 9, level: 9, memLevel: 9 });
        if (compressed.length >= frame.length) compressed = null;
    }

    const start = async (comp) => {
        const s = P.buildStart(comp, frame.length);
        for (let attempt = 0; attempt < 2; attempt++) {
            await session.write(s.frame);
            const r = await session.readFor(0x70, 10000);
            if (r.ok) return { ok: true, rest: s.rest };
            if (r.code === 0x09 && attempt === 0) { await sleep(5500); continue; }
            return { ok: false, reply: r };
        }
        return { ok: false, reply: { cmd: 0x70, code: 0x09 } };
    };

    let st = compressed ? await start(compressed) : await start(null);
    if (!st.ok && compressed && ![0x09, 0xfd, 0xfe, 0x08].includes(st.reply.code)) {
        session.log('compressed START refused, falling back to uncompressed');
        compressed = null;
        st = await start(null);
    }
    if (!st.ok) throw new Error(P.describeError(st.reply));
    payload = compressed ? st.rest : frame;

    let autoCompleted = false;
    const total = payload.length;
    for (let off = 0; off < total; off += session.chunkSize) {
        const chunk = payload.subarray(off, off + session.chunkSize);
        await session.write(P.buildData(chunk), true);
        const r = await session.readFor([0x71, 0x72], 30000);
        if (r.error) throw new Error(P.describeError(r));
        onProgress(Math.min(off + chunk.length, total), total);
        if (r.cmd === 0x72) { autoCompleted = true; break; }
    }

    if (!autoCompleted) {
        await session.write(P.buildEnd(refreshMode));
        const r = await session.readFor(0x72, 90000);
        if (r.error) throw new Error(P.describeError(r));
    }
    let done;
    try {
        done = await session.readFor([0x73, 0x74], 130000);
    } catch (err) {
        // Some LAN firmware closes the connection when the refresh finishes instead of sending 0x73.
        // The image was fully accepted (END was acknowledged), so report success without confirmation.
        if (session.closed) {
            return { bytes: frame.length, sent: total, compressed: !!compressed, refreshConfirmed: false };
        }
        throw err;
    }
    if (done.cmd === 0x74) throw new Error('Display reported a refresh timeout (panel BUSY)');
    if (done.error) throw new Error(P.describeError(done));
    return { bytes: frame.length, sent: total, compressed: !!compressed, refreshConfirmed: true };
}

/** Run a 12-byte LED flash pattern (see lib/io.js). Some displays only answer once the pattern has finished. */
async function flashLed(session, instance, pattern) {
    await session.write(P.cmd(P.CMD.LED_ACTIVATE, Buffer.concat([Buffer.from([instance]), pattern])));
    const r = await session.readFor(0x73, 15000);
    if (r.error) throw new Error(r.code === 0x02 ? `Display has no LED ${instance + 1}` : P.describeError(r));
}

module.exports = { scan, watch, flashLed, connect, readConfig, readFirmware, upload, waitPoweredOn, Session };
