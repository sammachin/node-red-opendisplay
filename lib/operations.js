'use strict';
/**
 * What can be done with a connected display. Each takes an open session (Bluetooth or LAN) and plain data, so
 * that Bluetooth ones can run in the separate process (ble-worker.js).
 */

const ble = require('./ble');
const P = require('./protocol');
const encoder = require('./encoder');
const io = require('./io');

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

async function read(session) {
    const firmware = await ble.readFirmware(session).catch(() => null);
    const cfg = await ble.readConfig(session);
    return { display: cfg.displays[0], displays: cfg.displays, firmware, crcOk: cfg.crcOk, io: io.parseIo(cfg.packets), ...summarise(cfg) };
}

/** `saved` is the display settings the frame was made for. */
async function upload(session, { frame, saved, refreshMode, compress }, onProgress) {
    // Check the saved settings against what the display really is before sending anything:
    // a wrong size only shows up partway through the upload otherwise.
    const actual = (await ble.readConfig(session)).displays[0];
    const expected = encoder.frameSize(actual);
    if (frame.length !== expected) {
        const what = (d) => `${d.width}x${d.height} ${P.COLOR_SCHEME_NAMES[d.colorScheme] || 'scheme ' + d.colorScheme}`;
        throw new Error(`Display is ${what(actual)} (${expected} byte frame) but the saved settings say ` +
            `${what(saved)} (${frame.length} bytes). Open the display settings and press "Read settings from display".`);
    }
    const canCompress = !!(actual.transmissionModes & (P.TRANSMISSION.STREAMING_DECOMPRESSION | P.TRANSMISSION.ZIP));
    return ble.upload(session, frame, { refreshMode, onProgress, compress: compress !== false && canCompress });
}

async function led(session, { instance, pattern }) {
    await ble.flashLed(session, instance, pattern);
    return {};
}

module.exports = { read, upload, led };
