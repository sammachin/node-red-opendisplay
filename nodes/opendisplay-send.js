'use strict';

const { asError } = require('../lib/errors');
const renderer = require('../lib/renderer');
const encoder = require('../lib/encoder');

module.exports = function (RED) {
    function OpenDisplaySendNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.device = RED.nodes.getNode(n.device);
        node.refresh = Number(n.refresh) || 0;
        node.dither = n.dither || 'floyd-steinberg';
        node.palette = n.palette || 'ideal';
        node.compress = n.compress !== false;

        let busy = false;
        let latest = null; // e-paper: if uploads queue up, only the newest matters

        async function frameFor(msg, display) {
            const od = msg.opendisplay;
            if (od && Buffer.isBuffer(od.frame)) {
                if (od.device && od.device !== node.device.id) {
                    node.warn('Frame was rendered for a different display configuration');
                }
                return od.frame;
            }
            if (Buffer.isBuffer(msg.payload)) {
                // A PNG image: fit to the panel and encode here.
                const img = renderer.decodePng(msg.payload);
                return encoder.encode(img, display, { dither: msg.dither || node.dither, palette: msg.palette || node.palette }).frame;
            }
            throw new Error('Expected msg.opendisplay.frame from a render node, or a PNG buffer in msg.payload');
        }

        async function handle({ msg, send, done }) {
            const t0 = Date.now();
            try {
                if (!node.device) throw new Error('No display configured');
                const display = await node.device.getDisplay();
                const frame = await frameFor(msg, display);
                const expected = encoder.frameSize(display);
                if (frame.length !== expected) throw new Error(`Frame is ${frame.length} bytes, display expects ${expected}`);
                node.status({ fill: 'blue', shape: 'dot', text: 'connecting' });
                let lastPct = -1;
                const result = await node.device.upload(frame, {
                    refreshMode: msg.refresh !== undefined ? Number(msg.refresh) : node.refresh,
                    compress: node.compress,
                    onProgress: (sent, total) => {
                        const pct = Math.floor((sent / total) * 100);
                        if (pct !== lastPct && (pct % 5 === 0 || pct === 100)) {
                            lastPct = pct;
                            node.status({ fill: 'blue', shape: 'dot', text: pct < 100 ? `sending ${pct}%` : 'refreshing' });
                        }
                    }
                });
                if (result.superseded) {
                    node.status({ fill: 'grey', shape: 'ring', text: 'replaced by a newer image' });
                    done();
                    return;
                }
                const secs = ((Date.now() - t0) / 1000).toFixed(1);
                node.status(result.refreshConfirmed === false
                    ? { fill: 'green', shape: 'ring', text: `sent in ${secs}s (refresh not confirmed)` }
                    : { fill: 'green', shape: 'dot', text: `done in ${secs}s` });
                msg.payload = { ...result, seconds: Number(secs) };
                delete msg.opendisplay;
                send(msg);
                done();
            } catch (e) {
                const err = asError(e);
                node.status({ fill: 'red', shape: 'ring', text: err.message.slice(0, 40) });
                done(err);
            }
        }

        async function pump() {
            if (busy || !latest) return;
            busy = true;
            const job = latest;
            latest = null;
            await handle(job);
            busy = false;
            pump();
        }

        node.on('input', (msg, send, done) => {
            if (latest) latest.done(); // superseded before it started
            latest = { msg, send, done };
            if (busy) node.status({ fill: 'yellow', shape: 'ring', text: 'queued' });
            pump();
        });
    }
    RED.nodes.registerType('opendisplay-send', OpenDisplaySendNode);
};
