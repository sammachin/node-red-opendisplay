'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const lan = require('../lib/lan');
const ble = require('../lib/ble');
const P = require('../lib/protocol');

/** Config blob with one 600x448 7-colour display packet. */
function configBlob() {
    const disp = Buffer.alloc(46);
    disp.writeUInt16LE(600, 4); disp.writeUInt16LE(448, 6); disp[21] = 7; disp[22] = 8;
    const body = Buffer.concat([Buffer.from([0, 0x01]), Buffer.alloc(22), Buffer.from([0, 0x20]), disp]);
    const b = Buffer.alloc(3 + body.length + 2);
    b.writeUInt16LE(b.length); b[2] = 1; body.copy(b, 3);
    const c = Buffer.from(b.subarray(0, b.length - 2)); c[0] = 0; c[1] = 0;
    b.writeUInt16LE(P.crc16ccittFalse(c), b.length - 2);
    return b;
}

/** A fake display speaking the LAN framing. Records what it received. */
function fakeDisplay(expectedBytes, opts = {}) {
    const got = { data: 0, chunks: 0, ended: false };
    const server = net.createServer((sock) => {
        let buf = Buffer.alloc(0);
        const send = (payload) => { const h = Buffer.alloc(2); h.writeUInt16LE(payload.length); sock.write(Buffer.concat([h, payload])); };
        sock.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16LE(0)) {
                const f = buf.subarray(2, 2 + buf.readUInt16LE(0)); buf = buf.subarray(2 + f.length);
                const cmd = f.readUInt16BE(0);
                if (cmd === 0x0043) send(Buffer.from([0x00, 0x43, 2, 0]));
                else if (cmd === 0x0040) {
                    // 100-byte chunks like the real firmware
                    const blob = configBlob();
                    const first = Buffer.alloc(4); first.writeUInt16LE(blob.length, 2);
                    let off = Math.min(blob.length, 94);
                    send(Buffer.concat([Buffer.from([0, 0x40]), first, blob.subarray(0, off)]));
                    for (let n = 1; off < blob.length; n++) {
                        const part = blob.subarray(off, off + 96); off += part.length;
                        const h = Buffer.alloc(2); h.writeUInt16LE(n);
                        send(Buffer.concat([Buffer.from([0, 0x40]), h, part]));
                    }
                } else if (cmd === 0x0070) send(Buffer.from([0x00, 0x70]));
                else if (cmd === 0x0071 && opts.dropAfter && got.data >= opts.dropAfter) sock.destroy();
                else if (cmd === 0x0071) {
                    got.data += f.length - 2; got.chunks++;
                    assert.ok(f.length <= 4094);
                    send(Buffer.from([0x00, 0x71]));
                } else if (cmd === 0x0072) {
                    got.ended = got.data === expectedBytes;
                    send(Buffer.from([0x00, 0x72]));
                    if (opts.closeInsteadOfDone) setTimeout(() => sock.end(), 20);
                    else setTimeout(() => send(Buffer.from([0x00, 0x73])), 20);
                }
            }
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, got })));
}

test('LAN: read config and upload a full frame', async () => {
    const size = 134400;
    const { server, port, got } = await fakeDisplay(size);
    try {
        const s = await lan.connect('127.0.0.1', port);
        try {
            const fw = await ble.readFirmware(s);
            assert.strictEqual(fw.major, 2);
            const cfg = await ble.readConfig(s);
            assert.strictEqual(cfg.displays[0].width, 600);
            assert.strictEqual(cfg.displays[0].height, 448);
            assert.strictEqual(cfg.displays[0].colorScheme, 7);
            const r = await ble.upload(s, Buffer.alloc(size, 0x11));
            assert.strictEqual(r.sent, size);
        } finally { await s.close(); }
        assert.strictEqual(got.ended, true);
        assert.strictEqual(got.chunks, Math.ceil(size / 4092));
    } finally { server.close(); }
});

test('LAN: connection refused gives a clear error', async () => {
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    await new Promise((r) => srv.close(r));
    await assert.rejects(lan.connect('127.0.0.1', port, { timeout: 2000 }), /Could not connect/);
});

test('LAN: display closing after END counts as sent, refresh unconfirmed', async () => {
    const size = 134400;
    const { server, port, got } = await fakeDisplay(size, { closeInsteadOfDone: true });
    try {
        const s = await lan.connect('127.0.0.1', port);
        const r = await ble.upload(s, Buffer.alloc(size));
        await s.close();
        assert.strictEqual(got.ended, true);
        assert.strictEqual(r.refreshConfirmed, false);
    } finally { server.close(); }
});

test('LAN: display closing mid-upload is an error', async () => {
    const size = 134400;
    const { server, port } = await fakeDisplay(size, { dropAfter: 40000 });
    try {
        const s = await lan.connect('127.0.0.1', port);
        await assert.rejects(ble.upload(s, Buffer.alloc(size)), /closed|disconnected/i);
        await s.close();
    } finally { server.close(); }
});
