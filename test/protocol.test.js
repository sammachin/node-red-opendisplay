'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = require('../lib/protocol');

function packet(type, size, fill) {
    const b = Buffer.alloc(2 + size);
    b[0] = 0; b[1] = type;
    if (fill) fill(b.subarray(2));
    return b;
}

function blob(packets, version = 1) {
    const body = Buffer.concat(packets);
    const b = Buffer.alloc(3 + body.length + 2);
    b.writeUInt16LE(b.length, 0);
    b[2] = version;
    body.copy(b, 3);
    const c = Buffer.from(b.subarray(0, b.length - 2));
    c[0] = 0; c[1] = 0;
    b.writeUInt16LE(P.crc16ccittFalse(c), b.length - 2);
    return b;
}

test('CRC-16/CCITT-FALSE check value', () => {
    assert.strictEqual(P.crc16ccittFalse(Buffer.from('123456789')), 0x29b1);
});

test('parses a display packet among others', () => {
    const cfg = blob([
        packet(0x01, 22),
        packet(0x02, 22),
        packet(0x04, 30),
        packet(0x20, 46, (p) => {
            p.writeUInt16LE(0x0023, 2);
            p.writeUInt16LE(800, 4);
            p.writeUInt16LE(480, 6);
            p[14] = 1; // rotation 90
            p[21] = 4; // BWGBRY
            p[22] = 0x09; // compression + direct write
            p[33] = 1; // frame split halves
        }),
        packet(0x21, 22),
        // a length-prefixed packet (type >= 0x80) is skipped by its length
        Buffer.from([0, 0xb1, 3, 0, 9, 9, 9])
    ]);
    const r = P.parseConfig(cfg);
    assert.strictEqual(r.crcOk, true);
    assert.strictEqual(r.displays.length, 1);
    const d = r.displays[0];
    assert.strictEqual(d.width, 800);
    assert.strictEqual(d.height, 480);
    assert.strictEqual(d.rotation, 1);
    assert.strictEqual(d.colorScheme, 4);
    assert.strictEqual(d.panelIc, 0x23);
    assert.strictEqual(d.transmissionModes, 9);
    assert.strictEqual(d.layout.frameSplit, 1);
});

test('frame builders', () => {
    assert.deepStrictEqual([...P.cmd(P.CMD.READ_CONFIG)], [0x00, 0x40]);
    assert.deepStrictEqual([...P.buildStart(null).frame], [0x00, 0x70]);
    assert.deepStrictEqual([...P.buildEnd(0)], [0x00, 0x72, 0x00]);
    assert.deepStrictEqual([...P.buildData(Buffer.from([1, 2]))], [0x00, 0x71, 1, 2]);
    const comp = Buffer.alloc(300, 7);
    const s = P.buildStart(comp, 0x12345);
    assert.strictEqual(s.frame.length, P.MAX_START_PAYLOAD);
    assert.deepStrictEqual([...s.frame.subarray(0, 6)], [0x00, 0x70, 0x45, 0x23, 0x01, 0x00]);
    assert.strictEqual(s.rest.length, 300 - (P.MAX_START_PAYLOAD - 6));
});

test('replies', () => {
    assert.deepStrictEqual(P.parseReply(Buffer.from([0x00, 0x73])).ok, true);
    const e = P.parseReply(Buffer.from([0xff, 0x70, 0x09, 0x00]));
    assert.strictEqual(e.error, true);
    assert.match(P.describeError(e), /busy/);
});
