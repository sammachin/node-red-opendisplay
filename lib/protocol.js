'use strict';
/**
 * OpenDisplay wire protocol: opcodes, config parsing and frame builders.
 * Spec: https://opendisplay.org/protocol/standard.html
 * Struct layouts: github.com/OpenDisplay/opendisplay-protocol src/opendisplay_structs.h
 *
 * Commands are a 2-byte big-endian opcode followed by a payload.
 * Replies are [0x00][cmd low byte][...] on success, [0xFF][cmd low byte][code] on error.
 * Multi-byte fields inside config structs are little-endian.
 */

const SERVICE_UUID = '2446';
const CHAR_UUID = '2446';

const CMD = {
    READ_CONFIG: 0x0040,
    FIRMWARE_VERSION: 0x0043,
    READ_IDENT: 0x0046,
    DIRECT_WRITE_START: 0x0070,
    DIRECT_WRITE_DATA: 0x0071,
    DIRECT_WRITE_END: 0x0072,
    REFRESH_COMPLETE: 0x0073, // as a notification after an upload
    LED_ACTIVATE: 0x0073, // as a command
    REFRESH_TIMEOUT: 0x0074
};

const COLOR_SCHEME = {
    MONO: 0,
    BWR: 1,
    BWY: 2,
    BWRY: 3,
    BWGBRY: 4,
    GRAY4: 5,
    GRAY16: 6,
    SEVEN_COLOR: 7,
    BWGBRY_SPLIT: 8 // retired: BWGBRY with frame_split HALVES
};

const COLOR_SCHEME_NAMES = {
    0: 'Black/White',
    1: 'Black/White/Red',
    2: 'Black/White/Yellow',
    3: 'Black/White/Red/Yellow',
    4: '6-colour (Spectra 6)',
    5: '4-level grey',
    6: '16-level grey',
    7: '7-colour',
    8: '6-colour (Spectra 6, split)'
};

const TRANSMISSION = {
    STREAMING_DECOMPRESSION: 1 << 0,
    ZIP: 1 << 1,
    DIRECT_WRITE: 1 << 3,
    PIPE_WRITE: 1 << 4
};

// Fixed payload sizes of the legacy config packets (type < 0x80).
const PACKET_SIZES = {
    0x01: 22, 0x02: 22, 0x04: 30, 0x20: 46, 0x21: 22, 0x23: 30, 0x24: 30,
    0x25: 30, 0x26: 160, 0x27: 64, 0x28: 32, 0x29: 32, 0x2a: 32, 0x2b: 32,
    0x2c: 288, 0x2d: 128
};

const CHUNK_SIZE = 230; // data bytes per 0x71 frame on plain BLE
const MAX_START_PAYLOAD = 200; // whole compressed START frame, opcode included

function cmd(code, payload) {
    const head = Buffer.from([(code >> 8) & 0xff, code & 0xff]);
    return payload && payload.length ? Buffer.concat([head, payload]) : head;
}

/** Low byte of the command a reply answers, and whether it is an error. */
function parseReply(buf) {
    if (!buf || buf.length < 2) return { ok: false, cmd: -1, code: null };
    return {
        ok: buf[0] === 0x00,
        error: buf[0] === 0xff,
        cmd: buf[1],
        code: buf.length > 2 ? buf[2] : null,
        data: buf.subarray(2)
    };
}

function crc16ccittFalse(buf) {
    let crc = 0xffff;
    for (const b of buf) {
        crc ^= b << 8;
        for (let i = 0; i < 8; i++) {
            crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
    }
    return crc;
}

/** DisplayConfig (packet 0x20, 46 bytes). */
function parseDisplay(p) {
    return {
        instance: p[0],
        technology: p[1],
        panelIc: p.readUInt16LE(2),
        width: p.readUInt16LE(4),
        height: p.readUInt16LE(6),
        widthMm: p.readUInt16LE(8),
        heightMm: p.readUInt16LE(10),
        rotation: p[14] & 0x03, // 0,1,2,3 = 0/90/180/270 degrees clockwise
        partialUpdate: p[20],
        colorScheme: p[21],
        transmissionModes: p[22],
        layout: {
            frameSplit: p[33],
            frameScan: p[34],
            partWidth: p.readUInt16LE(35),
            partStride: p.readUInt16LE(37),
            planeInvert: p[39],
            pixelPack: p[40],
            rowOrder: p[41]
        }
    };
}

/**
 * Parse an assembled config blob: [length u16][version u8][packets...][crc u16].
 * Returns { version, displays: [...], crcOk }.
 */
function parseConfig(blob) {
    if (blob.length < 5) throw new Error(`Config too short (${blob.length} bytes)`);
    const version = blob[2];
    const body = blob.subarray(3, blob.length - 2);
    const check = Buffer.from(blob.subarray(0, blob.length - 2));
    check[0] = 0; check[1] = 0;
    const crcOk = crc16ccittFalse(check) === blob.readUInt16LE(blob.length - 2);

    const displays = [];
    const packets = []; // every packet: { number, type, data }
    let off = 0;
    while (off + 2 <= body.length) {
        const type = body[off + 1];
        if (type >= 0x80) {
            // length-prefixed: [number][type][len u16 LE][body]
            if (off + 4 > body.length) break;
            const len = body.readUInt16LE(off + 2);
            packets.push({ number: body[off], type, data: body.subarray(off + 4, off + 4 + len) });
            off += 4 + len;
            continue;
        }
        const size = PACKET_SIZES[type];
        if (size === undefined) break; // unknown packet: stop, keep what we have
        off += 2;
        if (off + size > body.length) {
            if (type === 0x26 && body.length - off === 65) { off = body.length; continue; } // legacy wifi
            throw new Error(`Config packet 0x${type.toString(16)} truncated`);
        }
        packets.push({ number: body[off - 2], type, data: body.subarray(off, off + size) });
        if (type === 0x20) displays.push(parseDisplay(body.subarray(off, off + size)));
        off += size;
    }
    if (!displays.length) throw new Error('Config has no display packet');
    return { version, displays, packets, crcOk };
}

/** START for an uncompressed upload, or a compressed one carrying the first bytes of the stream. */
function buildStart(compressed, uncompressedSize) {
    if (!compressed) return { frame: cmd(CMD.DIRECT_WRITE_START), rest: null };
    const size = Buffer.alloc(4);
    size.writeUInt32LE(uncompressedSize);
    const room = MAX_START_PAYLOAD - 6;
    return {
        frame: cmd(CMD.DIRECT_WRITE_START, Buffer.concat([size, compressed.subarray(0, room)])),
        rest: compressed.subarray(room)
    };
}

function buildData(chunk) { return cmd(CMD.DIRECT_WRITE_DATA, chunk); }

/** END: refresh mode 0 = full, 1 = fast. */
function buildEnd(refreshMode) { return cmd(CMD.DIRECT_WRITE_END, Buffer.from([refreshMode ? 1 : 0])); }

function describeError(reply) {
    const c = reply.cmd;
    const code = reply.code;
    if (c === 0x70 && code === 0xfd) return 'Display is in claim mode / needs a key: encrypted displays are not supported yet';
    if (c === 0x70 && code === 0x09) return 'Display panel is busy';
    if (c === 0x70 && code === 0x08) return 'Display needs a config update (drive data) before it can take images';
    if (code === 0xfe) return 'Display requires authentication: encrypted displays are not supported yet';
    if (c === 0x40) return 'Display has no stored config';
    if (c === 0x72) return 'Display rejected END: frame was shorter than expected';
    if (c === 0x71) return 'Display rejected image data: no upload in progress (usually the frame is larger than the display expects, so it finished early)';
    return `Display returned error for command 0x00${c.toString(16).padStart(2, '0')}` +
        (code !== null ? ` (code 0x${code.toString(16)})` : '');
}

module.exports = {
    SERVICE_UUID, CHAR_UUID, CMD, COLOR_SCHEME, COLOR_SCHEME_NAMES, TRANSMISSION,
    CHUNK_SIZE, MAX_START_PAYLOAD,
    cmd, parseReply, parseConfig, parseDisplay, crc16ccittFalse,
    buildStart, buildData, buildEnd, describeError
};
