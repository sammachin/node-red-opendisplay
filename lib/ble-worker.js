'use strict';
/**
 * The Bluetooth process, started by ble-client.js. On Linux noble blocks its whole process while it opens a
 * connection, and its native module cannot be loaded in a worker thread, so it lives here instead of in Node-RED.
 *
 * In:  { id, type: 'job', op, target, args, debug } | { id, type: 'scan', seconds } | { id, type: 'watch', targets }
 * Out: { id, type: 'result', value } | { id, type: 'error', message } | { id, type: 'progress', sent, total } |
 *      { id, type: 'log', message } | { type: 'advertisement', target, data } | { type: 'alive' }
 */

const ble = require('./ble');
const operations = require('./operations');
const { asError } = require('./errors');

const ALIVE_MS = 2000;
const send = (m) => { if (process.connected) process.send(m, () => {}); };

async function job({ id, op, target, args, debug }) {
    const log = debug ? (message) => send({ id, type: 'log', message }) : undefined;
    const session = await ble.connect(target, { log });
    let lastPct = -1;
    const onProgress = (sent, total) => {
        const pct = Math.floor((sent / total) * 100);
        if (pct !== lastPct) { lastPct = pct; send({ id, type: 'progress', sent, total }); }
    };
    try { return await operations[op](session, args, onProgress); } finally { await session.close(); }
}

const watches = new Map(); // target -> stop function
let watchChain = Promise.resolve();

/** Listen to exactly these displays. Only advertisements that differ from the one before are passed on. */
function watch({ targets }) {
    const next = watchChain.then(async () => {
        for (const [target, stop] of watches) {
            if (!targets.includes(target)) { watches.delete(target); await stop(); }
        }
        for (const target of targets) {
            if (watches.has(target)) continue;
            let last = null;
            watches.set(target, await ble.watch(target, (md) => {
                if (last && last.equals(md)) return;
                last = Buffer.from(md);
                send({ type: 'advertisement', target, data: last });
            }));
        }
    });
    watchChain = next.catch(() => {});
    return next;
}

const handlers = { job, watch, scan: ({ seconds }) => ble.scan(seconds) };

if (process.send) {
    process.on('message', async (m) => {
        try { send({ id: m.id, type: 'result', value: await handlers[m.type](m) }); } catch (e) {
            send({ id: m.id, type: 'error', message: asError(e).message });
        }
    });
    process.on('disconnect', () => process.exit()); // Node-RED stopped, or no longer needs us
    setInterval(() => send({ type: 'alive' }), ALIVE_MS);
}
