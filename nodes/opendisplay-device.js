'use strict';

const ble = require('../lib/ble');
const lan = require('../lib/lan');
const P = require('../lib/protocol');
const encoder = require('../lib/encoder');
const io = require('../lib/io');

// One operation at a time per display (connections to e-paper tags are slow and exclusive).
const locks = new Map();
function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(key, next.catch(() => {}));
    return next;
}

/** conn: { transport: 'ble', target } or { transport: 'lan', host, port } */
function connKey(conn) {
    return conn.transport === 'lan' ? `lan:${conn.host}:${conn.port || lan.DEFAULT_PORT}` : `ble:${String(conn.target).toLowerCase()}`;
}

function checkConn(conn) {
    if (conn.transport === 'lan' ? !conn.host : !conn.target) throw new Error('No display address configured');
}

async function withSession(conn, fn, log) {
    checkConn(conn);
    return withLock(connKey(conn), async () => {
        const session = conn.transport === 'lan'
            ? await lan.connect(conn.host, conn.port, { log })
            : await ble.connect(conn.target, { log });
        try { return await fn(session); } finally { await session.close(); }
    });
}

const PACKET_NAMES = {
    0x01: 'system', 0x02: 'manufacturer', 0x04: 'power', 0x20: 'display', 0x21: 'led', 0x23: 'sensor',
    0x24: 'databus', 0x25: 'binary inputs', 0x26: 'wifi', 0x27: 'security', 0x28: 'touch', 0x29: 'buzzer',
    0x2a: 'nfc', 0x2b: 'flash', 0x2c: 'data extended', 0x2d: 'findmy'
};
const cstr = (b) => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString('utf8'); };

/** Which config blocks a display has, plus its WiFi settings (never the password). */
function summarise(cfg) {
    const packets = cfg.packets.map((p) => ({
        type: `0x${p.type.toString(16).padStart(2, '0')}`,
        name: PACKET_NAMES[p.type] || (p.type >= 0x80 ? 'length-prefixed' : 'unknown'),
        bytes: p.data.length
    }));
    const out = { packets };
    const sys = cfg.packets.find((p) => p.type === 0x01);
    if (sys) out.system = { icType: sys.data.readUInt16LE(0), commModes: sys.data[2], deviceFlags: sys.data[3] };
    const wifi = cfg.packets.find((p) => p.type === 0x26);
    if (wifi) {
        const d = wifi.data;
        out.wifi = {
            ssid: cstr(d.subarray(0, 32)),
            passwordSet: d[32] !== 0,
            encryption: d[64],
            serverHost: d.length >= 129 ? cstr(d.subarray(65, 129)) : '',
            serverPort: d.length >= 131 ? d.readUInt16BE(129) : 0
        };
    }
    return out;
}

async function readDisplay(conn, log) {
    return withSession(conn, async (s) => {
        const firmware = await ble.readFirmware(s).catch(() => null);
        const cfg = await ble.readConfig(s);
        return { display: cfg.displays[0], displays: cfg.displays, firmware, crcOk: cfg.crcOk, io: io.parseIo(cfg.packets), ...summarise(cfg) };
    }, log);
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
        const log = (m) => { if (node.debug) node.log(m); };

        /** Display geometry/scheme: from the editor settings, or read from the device once. */
        this.getDisplay = async function () {
            if (node.cachedDisplay) return node.cachedDisplay;
            const r = await readDisplay(node.conn, log);
            node.cachedDisplay = { ...r.display, io: r.io };
            return node.cachedDisplay;
        };

        this.upload = async function (frame, opts = {}) {
            const saved = await node.getDisplay();
            return withSession(node.conn, async (s) => {
                // Check the saved settings against what the display really is before sending anything:
                // a wrong size only shows up partway through the upload otherwise.
                const actual = (await ble.readConfig(s)).displays[0];
                const expected = encoder.frameSize(actual);
                if (frame.length !== expected) {
                    const what = (d) => `${d.width}x${d.height} ${P.COLOR_SCHEME_NAMES[d.colorScheme] || 'scheme ' + d.colorScheme}`;
                    throw new Error(`Display is ${what(actual)} (${expected} byte frame) but the saved settings say ` +
                        `${what(saved)} (${frame.length} bytes). Open the display settings and press "Read settings from display".`);
                }
                const compress = opts.compress !== false &&
                    !!(actual.transmissionModes & (P.TRANSMISSION.STREAMING_DECOMPRESSION | P.TRANSMISSION.ZIP));
                return ble.upload(s, frame, { ...opts, compress });
            }, log);
        };

        /** Buttons, NFC and LEDs: saved with the settings, or read from the device once. */
        this.getIo = async function () {
            if (!node.cachedDisplay || !node.cachedDisplay.io) {
                const r = await readDisplay(node.conn, log);
                node.cachedDisplay = { ...(node.cachedDisplay || r.display), io: r.io };
            }
            return node.cachedDisplay.io;
        };

        /** Call onAdvertisement(manufacturerData) for each BLE advertisement. Resolves to a stop function. */
        this.watch = async function (onAdvertisement) {
            if (node.conn.transport !== 'ble') throw new Error('Button events need a display connected by Bluetooth');
            checkConn(node.conn);
            return ble.watch(node.conn.target, onAdvertisement);
        };

        this.flashLed = function (instance, pattern) {
            return withSession(node.conn, (s) => ble.flashLed(s, instance, pattern), log);
        };

        this.refreshSettings = async function () {
            const r = await readDisplay(node.conn, log);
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
            const r = await readDisplay(conn);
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

module.exports.withSession = withSession;
