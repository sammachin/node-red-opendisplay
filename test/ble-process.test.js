'use strict';
const EventEmitter = require('events');

const hex = (s) => Buffer.from(s, 'hex');
const LED = { instance: 0, pattern: Buffer.alloc(12) };

if (process.argv[2] === 'worker') runWorker(); else runTests();

/** The real worker on a fake noble. The display's name says how it misbehaves. */
function runWorker() {
    const n = new EventEmitter();
    n._state = n.state = 'poweredOn';
    n.startScanningAsync = async () => { n.scanning = true; };
    n.stopScanningAsync = async () => { n.scanning = false; };
    let count = 0;
    const tag = (name) => {
        const char = new EventEmitter();
        const p = new EventEmitter();
        const md = Buffer.alloc(16); md[0] = 0x46; md[1] = 0x24;
        Object.assign(char, {
            uuid: '2446', properties: ['write', 'notify'], subscribeAsync: async () => {},
            writeAsync: async () => { count++; setTimeout(() => char.emit('data', hex('00730000')), 50); }
        });
        Object.assign(p, {
            id: name, address: name, advertisement: { localName: name, manufacturerData: md },
            connectAsync: async () => {
                if (name === 'ODBAD001') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); // blocked for good
                if (name === 'ODBAD002') process.exit(7);
                if (name === 'ODBAD004') { p.cancelConnect = () => {}; return new Promise(() => {}); }
                if (name === 'ODBAD003') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
            },
            disconnectAsync: async () => {},
            discoverSomeServicesAndCharacteristicsAsync: async () => ({ characteristics: [char] })
        });
        // Every advertisement carries the number of commands received
        setInterval(() => { if (n.scanning) { md[2] = count; n.emit('discover', p); } }, 10);
    };
    ['OD000001', 'ODBAD001', 'ODBAD002', 'ODBAD003', 'ODBAD004'].forEach(tag);
    const id = require.resolve('@stoprocent/noble');
    require.cache[id] = { id, filename: id, loaded: true, exports: n };
    const ble = require('../lib/ble'), connect = ble.connect;
    ble.connect = (target, o) => connect(target, { ...o, timeout: 1000 });
    require('../lib/ble-worker');
}

function runTests() {
    const test = require('node:test');
    const assert = require('node:assert');
    const { BleClient } = require('../lib/ble-client');
    const make = (opts) => new BleClient({ worker: __filename, args: ['worker'], checkMs: 50, retryMs: 20, stallMs: 5000, ...opts });
    const until = async (check, what) => {
        for (let i = 0; i < 500; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
        assert.fail(`timed out waiting until ${what}`);
    };
    const using = (opts, fn) => async () => {
        const c = make(opts);
        const alive = setInterval(() => {}, 1000); // the client itself never keeps Node running
        try { await fn(c); } finally { clearInterval(alive); c.watchers.clear(); c.stop(); }
    };

    test('listens, runs a job, and listens again', using({}, async (c) => {
        const heard = [], second = [];
        const stop = await c.watch('od000001', (md) => { assert.ok(Buffer.isBuffer(md)); heard.push(md[2]); });
        await until(() => heard.length, 'heard');
        const log = [];
        assert.deepStrictEqual(await c.job('led', 'OD000001', LED, { log: (m) => log.push(m) }), {});
        assert.ok(log.some((l) => l.startsWith('-> 0073')), 'log is passed on');
        await until(() => heard.length > 1, 'heard after the job');
        assert.deepStrictEqual(heard, [0, 1], 'repeats are not passed on');
        const stop2 = await c.watch('OD000001', (md) => second.push(md[2]));
        assert.deepStrictEqual(second, [1], 'a second listener gets the current state');
        assert.deepStrictEqual((await c.scan(0.2)).length, 5);
        await stop2(); await stop();
        assert.strictEqual(c.last.size, 0);
    }));

    test('Node-RED keeps running while a connection blocks', using({}, async (c) => {
        await c.scan(0.2);
        let ticks = 0;
        const t = setInterval(() => ticks++, 10);
        await c.job('led', 'ODBAD003', LED);
        clearInterval(t);
        assert.ok(ticks > 20, `${ticks} ticks`);
    }));

    test('a hung or crashed process is replaced and listening resumes', using({}, async (c) => {
        const heard = [], down = [];
        await c.watch('OD000001', (md) => heard.push(md[2]), (m) => down.push(m));
        await until(() => heard.length, 'heard');
        c.opts.stallMs = 1000;
        const first = c.child;
        const hung = c.job('led', 'ODBAD001', LED);
        const waiting = c.job('led', 'OD000001', LED);
        await assert.rejects(hung, /stopped responding/);
        c.opts.stallMs = 5000;
        await until(() => first.signalCode, 'the old process has gone');
        assert.deepStrictEqual(await waiting, {}, 'the next job still runs');
        const n = heard.length;
        await until(() => heard.length > n || heard.includes(1), 'heard again');
        await assert.rejects(c.job('led', 'ODBAD002', LED), /stopped unexpectedly \(code 7\)/);
        const m = heard.length;
        await until(() => heard.length > m, 'heard after the crash');
        assert.strictEqual(down.length, 2);
    }));

    test('a connection that times out gets a new process', { timeout: 60000 }, using({}, async (c) => {
        await c.scan(0.1);
        const first = c.child;
        await assert.rejects(c.job('led', 'ODBAD004', LED), /Timed out connecting/);
        assert.notStrictEqual(c.child, first);
        assert.deepStrictEqual(await c.job('led', 'OD000001', LED), {});
    }));

    test('LED jobs go first and newer jobs replace waiting ones', using({}, async (c) => {
        const order = [];
        c.request = async (m) => { order.push(`${m.op} ${m.target} ${m.args.n}`); await new Promise((r) => setTimeout(r, 5)); return {}; };
        const j = (op, target, n, replaces) => c.job(op, target, { n }, { replaces });
        const results = await Promise.all([
            j('upload', 'A', 1, ''), j('upload', 'A', 2, ''), j('upload', 'B', 3, ''), j('upload', 'a', 4, ''),
            j('led', 'A', 5, 0), j('led', 'A', 6, 1), j('led', 'A', 7, 0)
        ]);
        assert.deepStrictEqual(order, ['upload A 1', 'led A 6', 'led A 7', 'upload B 3', 'upload a 4']);
        assert.deepStrictEqual(results.map((r) => !!r.superseded), [false, true, false, false, true, false, false]);
    }));

    test('the process stops when nothing needs it', using({ idleMs: 50 }, async (c) => {
        const p = c.scan(0.1);
        const child = c.child;
        await p;
        await until(() => child.exitCode === 0, 'it exited');
        assert.strictEqual(c.child, null);
        await c.scan(0.1); // and starts again
    }));
}
