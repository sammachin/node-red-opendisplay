'use strict';

const { client: ble } = require('../lib/ble-client');
const lan = require('../lib/lan');
const operations = require('../lib/operations');
const P = require('../lib/protocol');
const encoder = require('../lib/encoder');

// One operation at a time per WiFi display. Bluetooth jobs queue in lib/ble-client.js.
const locks = new Map();
function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(key, next.catch(() => {}));
    return next;
}

/** conn: { transport: 'ble', target } or { transport: 'lan', host, port } */
function checkConn(conn) {
    if (conn.transport === 'lan' ? !conn.host : !conn.target) throw new Error('No display address configured');
}

/** Run one of lib/operations.js on a display. */
async function run(conn, op, args, { onProgress, log, replaces } = {}) {
    checkConn(conn);
    if (conn.transport === 'ble') return ble.job(op, conn.target, args, { onProgress, log, replaces });
    return withLock(`${conn.host}:${conn.port}`, async () => {
        const session = await lan.connect(conn.host, conn.port, { log });
        try { return await operations[op](session, args, onProgress); } finally { await session.close(); }
    });
}

module.exports = function (RED) {
    function OpenDisplayDeviceNode(n) {
        RED.nodes.createNode(this, n);
        this.name = n.name;
        this.target = (n.target || '').trim();
        this.conn = n.transport === 'lan'
            ? { transport: 'lan', host: (n.host || '').trim(), port: Number(n.port) || lan.DEFAULT_PORT }
            : { transport: 'ble', target: this.target };
        this.debug = !!n.debug;
        let stored = null;
        try { stored = n.display ? JSON.parse(n.display) : null; } catch (e) { this.warn(`Invalid stored display settings: ${e.message}`); }
        this.cachedDisplay = stored && stored.width ? stored : null;
        const node = this;
        const log = node.debug ? (m) => node.log(m) : undefined;

        /** Display geometry/scheme: from the editor settings, or read from the device once. */
        this.getDisplay = async function () {
            if (node.cachedDisplay) return node.cachedDisplay;
            const r = await run(node.conn, 'read', {}, { log });
            node.cachedDisplay = { ...r.display, io: r.io };
            return node.cachedDisplay;
        };

        /** Resolves to { superseded: true } if a newer image for this display replaced it while it waited. */
        this.upload = async function (frame, { onProgress, refreshMode, compress } = {}) {
            const saved = await node.getDisplay();
            return run(node.conn, 'upload', { frame, saved, refreshMode, compress }, { onProgress, log, replaces: '' });
        };

        /** Buttons, NFC and LEDs: saved with the settings, or read from the device once. */
        this.getIo = async function () {
            if (!node.cachedDisplay || !node.cachedDisplay.io) {
                const r = await run(node.conn, 'read', {}, { log });
                node.cachedDisplay = { ...(node.cachedDisplay || r.display), io: r.io };
            }
            return node.cachedDisplay.io;
        };

        /** See watch() in lib/ble-client.js. */
        this.watch = async function (onAdvertisement, onDown) {
            if (node.conn.transport !== 'ble') throw new Error('Button events need a display connected by Bluetooth');
            checkConn(node.conn);
            return ble.watch(node.conn.target, onAdvertisement, onDown);
        };

        this.flashLed = function (instance, pattern) {
            return run(node.conn, 'led', { instance, pattern }, { log, replaces: instance });
        };

        this.refreshSettings = async function () {
            const r = await run(node.conn, 'read', {}, { log });
            node.cachedDisplay = { ...r.display, io: r.io };
            return r;
        };
    }
    RED.nodes.registerType('opendisplay-device', OpenDisplayDeviceNode);

    // ---- editor endpoints -------------------------------------------------
    const perm = RED.auth.needsPermission('opendisplay.write');

    RED.httpAdmin.get('/opendisplay/scan', perm, async (req, res) => {
        try {
            const seconds = Math.min(30, Math.max(1, Number(req.query.seconds) || 6));
            res.json(await ble.scan(seconds));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    RED.httpAdmin.get('/opendisplay/discover', perm, async (req, res) => {
        try {
            const seconds = Math.min(15, Math.max(1, Number(req.query.seconds) || 4));
            res.json(await lan.discover(seconds));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    RED.httpAdmin.post('/opendisplay/read', perm, async (req, res) => {
        const b = req.body || {};
        const conn = b.transport === 'lan'
            ? { transport: 'lan', host: String(b.host || '').trim(), port: Number(b.port) || lan.DEFAULT_PORT }
            : { transport: 'ble', target: String(b.target || '').trim() };
        try {
            checkConn(conn);
        } catch (err) {
            return res.status(400).json({ error: err.message });
        }
        try {
            const r = await run(conn, 'read', {});
            res.json({
                ...r,
                schemeName: P.COLOR_SCHEME_NAMES[r.display.colorScheme] || `scheme ${r.display.colorScheme}`,
                logical: encoder.logicalSize(r.display),
                frameSize: encoder.frameSize(r.display)
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
