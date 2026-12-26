'use strict';
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const io = require('../lib/io');
const P = require('../lib/protocol');

// Packets of the Solum M3 (nRF52811) preset from opendisplay.org
const hex = (s) => Buffer.from(s, 'hex');
const M3 = [
    { type: 0x21, data: hex('0000101112ff07000000000000000000000000000000') },
    { type: 0x25, data: hex('0001011c1dffffffffffff03030300000000000000000000000000000000') },
    { type: 0x2a, data: hex('000000010b0201ffff0128000a00ffff00000000000000000000000000000000') }
];
const raw = (id, count, pressed) => id | (count << 3) | (pressed ? 0x80 : 0);
/** Manufacturer data with the given dynamic bytes. */
function md(bytes) {
    const b = Buffer.alloc(16);
    b[0] = 0x46; b[1] = 0x24;
    for (const [i, v] of Object.entries(bytes)) b[2 + Number(i)] = v;
    return b;
}
const run = (t, ...bytes) => bytes.map((b) => t.update(md(typeof b === 'number' ? { 0: b } : b)).map((e) => `${e.button} ${e.event}`));

test('Solum M3 preset: two buttons, NFC and one LED', () => {
    assert.deepStrictEqual(io.parseIo(M3), {
        buttons: [{ button: 1, byte: 0, id: 0 }, { button: 2, byte: 0, id: 1 }],
        nfc: { byte: 10 },
        leds: 1
    });
});

test('press and release; repeats and the first advertisement are silent', () => {
    const t = new io.ButtonTracker(io.parseIo(M3));
    assert.deepStrictEqual(run(t, raw(1, 3, false), raw(0, 1, true), raw(0, 1, true), raw(0, 1, false), raw(0, 1, false)),
        [[], ['1 press'], [], ['1 release'], []]);
});

test('missed advertisements are filled in', () => {
    const t = new io.ButtonTracker(io.parseIo(M3));
    assert.deepStrictEqual(run(t, 0, raw(0, 1, false)), [[], ['1 press', '1 release']], 'whole press missed');
    assert.deepStrictEqual(run(t, raw(0, 2, true), raw(0, 3, true)), [['1 press'], ['1 release', '1 press']], 'release missed');
    assert.deepStrictEqual(run(t, raw(0, 4, false)), [['1 release', '1 press', '1 release']]);
    assert.deepStrictEqual(run(t, raw(1, 1, false)), [['2 press', '2 release']], 'other button, same count');
});

test('two buttons held together release separately', () => {
    const t = new io.ButtonTracker(io.parseIo(M3));
    assert.deepStrictEqual(run(t, 0, raw(0, 1, true), raw(1, 1, true), raw(0, 0, false), raw(1, 1, false)).flat(),
        ['1 press', '2 press', '1 release', '2 release']);
});

test('a restart is not a press', () => {
    const t = new io.ButtonTracker(io.parseIo(M3));
    assert.deepStrictEqual(run(t, raw(1, 5, false), 0), [[], []]);
});

test('NFC taps, other dynamic bytes, and foreign or unconfigured advertisements', () => {
    const t = new io.ButtonTracker(io.parseIo(M3));
    assert.deepStrictEqual(run(t, {}, { 10: 0b11 }, { 10: 0b10 }, { 5: 0x99, 10: 0b10 }), [[], ['nfc tap'], [], []]);
    assert.deepStrictEqual(t.update(Buffer.concat([hex('4624'), Buffer.alloc(14, 0xff)])), []);
    assert.deepStrictEqual(t.update(hex('4c000215')), []);
    assert.deepStrictEqual(t.update(undefined), []);
});

test('LED colours', () => {
    assert.strictEqual(io.ledColor('red'), 0xe0);
    assert.strictEqual(io.ledColor('#00ff00'), 0x1c);
    assert.strictEqual(io.ledColor('#00F'), 0x03);
    assert.strictEqual(io.ledColor('#ffffff'), 0xff);
    assert.throws(() => io.ledColor('mauveish'), /Unknown LED colour/);
    assert.throws(() => io.ledColor('constructor'), /Unknown LED colour/);
});

test('LED pattern bytes', () => {
    assert.strictEqual(io.ledPattern({ color: 'red', flashes: 3, gap: 300 }).toString('hex'), 'f1e00f030000000000000200');
    assert.strictEqual(io.ledPattern({ colors: ['red', 'blue'], flashes: 1, gap: 0, brightness: 8, length: 1 }).toString('hex'),
        '71e001000301000000000000');
    assert.strictEqual(io.ledPattern({ off: true }).toString('hex'), '00'.repeat(12));
    assert.throws(() => io.ledPattern({ color: 'red', flashes: 255 }), /flashes must be 1 to 254/);
});

test('LED message payloads', () => {
    const d = { color: 'red', flashes: '3' };
    assert.strictEqual(io.ledOptions('green', d).color, 'green');
    for (const off of ['off', 'OFF', false, 0, { color: 'off' }]) assert.strictEqual(io.ledOptions(off, d).off, true);
    assert.deepStrictEqual(io.ledOptions(1700000000000, d), d);
    assert.deepStrictEqual(io.ledOptions({ flashes: 5 }, d), { color: 'red', flashes: 5 });
});

// ---- BLE with a fake adapter ----------------------------------------------
function fakeNoble() {
    const n = new EventEmitter();
    n._state = n.state = 'poweredOn';
    n.scanning = false;
    n.startScanningAsync = async () => { n.scanning = true; };
    n.stopScanningAsync = async () => { n.scanning = false; n.emit('scanStop'); };
    const char = new EventEmitter();
    Object.assign(char, {
        uuid: '2446', properties: ['write', 'notify'], written: [],
        subscribeAsync: async () => {}, unsubscribeAsync: async () => {},
        writeAsync: async (b) => {
            char.written.push(b.toString('hex'));
            if (n.scanning) return new Promise(() => {}); // a busy scan starves the connection
            setImmediate(() => char.emit('data', b[2] === 0 ? hex('00730000') : hex('ff730200')));
        }
    });
    const p = new EventEmitter();
    Object.assign(p, {
        id: 'abc', address: 'aa:bb', rssi: -50, mtu: 247, advertisement: { localName: 'OD123456', manufacturerData: md({}) },
        connectAsync: () => {
            p.scanningAtConnect = n.scanning;
            return p.stall ? new Promise((_, reject) => { p.cancelConnect = () => { p.cancelled = true; reject(new Error('connection canceled!')); }; }) : Promise.resolve();
        },
        disconnectAsync: async () => {},
        discoverSomeServicesAndCharacteristicsAsync: () => {
            p.discoveries = (p.discoveries || 0) + 1;
            const fault = (p.faults || []).shift();
            if (fault === 'empty') return Promise.reject('Could not find all requested services'); // noble rejects with a string
            if (fault === 'drop') { setImmediate(() => p.emit('disconnect')); return new Promise(() => {}); }
            return Promise.resolve({ characteristics: [char] });
        }
    });
    n.advertise = (bytes) => { if (n.scanning) { p.advertisement.manufacturerData = md(bytes); n.emit('discover', p); } };
    return { n, p, char };
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test('button watch and LED share the adapter', async () => {
    const { n, p, char } = fakeNoble();
    const id = require.resolve('@abandonware/noble');
    const bleId = require.resolve('../lib/ble');
    const saved = require.cache[id], savedBle = require.cache[bleId];
    require.cache[id] = { id, filename: id, loaded: true, exports: n };
    delete require.cache[bleId];
    try {
        const ble = require('../lib/ble');
        const heard = [];
        const stop = await ble.watch('od123456', (m) => heard.push(m[2]));
        n.advertise({ 0: 0x88 });
        assert.deepStrictEqual(heard, [0x88]);

        p.stall = true;
        await assert.rejects(ble.connect('OD123456', { timeout: 50 }), /Timed out connecting/);
        assert.strictEqual(p.cancelled, true, 'the stalled attempt is cancelled');
        await tick();
        assert.strictEqual(n.scanning, true, 'scan resumes after a failed connection');
        p.stall = false;

        const s = await ble.connect('OD123456');
        await tick();
        assert.strictEqual(n.scanning, false, 'scan stays off while connected');
        assert.strictEqual(p.scanningAtConnect, false, 'scan is held while connecting');
        await ble.flashLed(s, 0, io.ledPattern({ color: 'red', flashes: 3, gap: 300 }));
        assert.strictEqual(char.written[0], '007300f1e00f030000000000000200');
        await assert.rejects(ble.flashLed(s, 1, io.ledPattern({ off: true })), /no LED 2/);
        await s.close();
        await tick();
        assert.strictEqual(n.scanning, true, 'scan resumes');
        n.advertise({ 0: 0x08 });
        assert.deepStrictEqual(heard, [0x88, 0x08]);

        n.scanning = false; n.emit('scanStop'); // something else stopped the scan
        await tick(1100);
        assert.strictEqual(n.scanning, true, 'scan restarts after being lost');

        // The link opens but is unusable at first
        p.discoveries = 0;
        p.faults = ['empty', 'drop'];
        const again = await ble.connect('OD123456');
        assert.strictEqual(p.discoveries, 3, 'retried');
        await again.close();
        p.faults = ['empty', 'empty', 'empty'];
        await assert.rejects(ble.connect('OD123456'), (e) => e instanceof Error && /Could not find all requested services/.test(e.message));
        await tick();
        assert.strictEqual(n.scanning, true, 'scan resumes after giving up');
        assert.strictEqual(p.listenerCount('disconnect'), 0);
        assert.strictEqual(char.listenerCount('data'), 0);

        await stop();
        assert.strictEqual(n.scanning, false);
        assert.strictEqual(n.listenerCount('discover'), 0);
    } finally {
        if (saved) require.cache[id] = saved; else delete require.cache[id];
        if (savedBle) require.cache[bleId] = savedBle; else delete require.cache[bleId];
    }
});

test('LED node reports a failure that is not an Error instead of crashing Node-RED', async () => {
    for (const [thrown, text] of [['Could not find all requested services', /Could not find/], [undefined, /Unknown error/]]) {
        let Node;
        const RED = { nodes: {
            createNode: (node) => { EventEmitter.call(node); Object.setPrototypeOf(Object.getPrototypeOf(node), EventEmitter.prototype); node.status = (s) => { node.last = s; }; },
            getNode: () => ({ flashLed: () => Promise.reject(thrown) }),
            registerType: (_, c) => { Node = c; }
        } };
        require('../nodes/opendisplay-led')(RED);
        const node = new Node({ device: 'd' });
        const err = await new Promise((done) => node.emit('input', { payload: 'red' }, () => {}, done));
        assert.ok(err instanceof Error);
        assert.match(err.message, text);
        assert.match(node.last.text, text);
    }
});
