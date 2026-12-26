'use strict';

const { asError } = require('../lib/errors');
const { ledOptions, ledPattern } = require('../lib/io');

module.exports = function (RED) {
    function OpenDisplayLedNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.device = RED.nodes.getNode(n.device);
        const defaults = { color: n.color || 'red', flashes: n.flashes, gap: n.gap, brightness: n.brightness, led: n.led };

        node.on('input', async (msg, send, done) => {
            try {
                if (!node.device) throw new Error('No display configured');
                const o = ledOptions(msg.payload, defaults);
                const led = Number(o.led || 1);
                if (!Number.isInteger(led) || led < 1 || led > 4) throw new Error('LED number must be 1 to 4');
                const pattern = ledPattern(o);
                node.status({ fill: 'blue', shape: 'dot', text: 'sending' });
                const result = await node.device.flashLed(led - 1, pattern);
                if (result && result.superseded) { done(); return; } // a newer message took its place
                node.status({ fill: 'green', shape: 'dot', text: o.off ? 'off' : `sent ${[].concat(o.colors || o.color).join(', ')}` });
                send(msg);
                done();
            } catch (e) {
                const err = asError(e);
                node.status({ fill: 'red', shape: 'ring', text: err.message.slice(0, 40) });
                done(err);
            }
        });
    }
    RED.nodes.registerType('opendisplay-led', OpenDisplayLedNode);
};
