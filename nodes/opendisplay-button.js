'use strict';

const { asError } = require('../lib/errors');
const { ButtonTracker } = require('../lib/io');

const RETRY_MS = 30000;

module.exports = function (RED) {
    function OpenDisplayButtonNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.device = RED.nodes.getNode(n.device);
        node.button = String(n.button || 'all'); // 'all', '1'..., or 'nfc'
        node.events = n.events || 'press'; // 'press', 'release' or 'both'

        let stop = null, closed = false, retry = null;

        const wanted = (e) => (node.button === 'all' || node.button === String(e.button)) &&
            (e.event === 'tap' || node.events === 'both' || node.events === e.event);

        async function start() {
            retry = null;
            try {
                if (!node.device) throw new Error('No display configured');
                node.status({ fill: 'yellow', shape: 'ring', text: 'starting' });
                // Checked before getIo so a WiFi display fails without being contacted.
                if (node.device.conn.transport !== 'ble') {
                    node.status({ fill: 'red', shape: 'ring', text: 'needs a Bluetooth display' });
                    node.error('Button events need a display connected by Bluetooth');
                    return;
                }
                const io = await node.device.getIo();
                if (closed) return;
                if (!io.buttons.length && !io.nfc) {
                    node.status({ fill: 'red', shape: 'ring', text: 'display has no buttons' });
                    node.error('This display\'s configuration has no buttons');
                    return;
                }
                const tracker = new ButtonTracker(io);
                let heard = false;
                const s = await node.device.watch((md) => {
                    if (closed) return;
                    if (!heard) { heard = true; node.status({ fill: 'green', shape: 'dot', text: 'listening' }); }
                    for (const e of tracker.update(md)) {
                        if (!wanted(e)) continue;
                        node.status({ fill: 'green', shape: 'dot', text: `${e.button === 'nfc' ? 'NFC' : 'button ' + e.button} ${e.event}` });
                        node.send({ topic: `button/${e.button}`, payload: e });
                    }
                }, (message) => { // it carries on by itself, and presses are counted, so keep the tracker
                    if (closed) return;
                    heard = false;
                    node.status({ fill: 'yellow', shape: 'ring', text: 'restarting Bluetooth' });
                    node.warn(message);
                });
                if (closed) { await s(); return; }
                stop = s;
                if (!heard) node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for display' });
            } catch (e) {
                const err = asError(e);
                if (closed) return;
                node.status({ fill: 'red', shape: 'ring', text: err.message.slice(0, 40) });
                node.error(err.message);
                if (node.device) retry = setTimeout(start, RETRY_MS);
            }
        }

        node.on('close', (done) => {
            closed = true;
            clearTimeout(retry);
            Promise.resolve(stop && stop()).catch(() => {}).then(() => done());
        });
        start();
    }
    RED.nodes.registerType('opendisplay-button', OpenDisplayButtonNode);
};
