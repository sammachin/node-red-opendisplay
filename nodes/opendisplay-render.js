'use strict';

const { asError } = require('../lib/errors');
const renderer = require('../lib/renderer');
const encoder = require('../lib/encoder');

/**
 * Render a template for a display: Mustache -> HTML -> RGBA -> panel frame.
 * Shared by the node and the editor preview endpoint.
 */
async function renderForDisplay(template, view, display, opts) {
    const size = encoder.logicalSize(display);
    const img = await renderer.render(template, view, { ...opts, width: size.width, height: size.height });
    const enc = encoder.encode(img, display, { dither: opts.dither, palette: opts.palette });
    return { img, enc };
}

module.exports = function (RED) {
    function OpenDisplayRenderNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.device = RED.nodes.getNode(n.device);
        node.template = n.template || '';
        node.engine = n.engine || 'satori';
        node.dither = n.dither || 'none';
        node.palette = n.palette || 'ideal';
        node.antialias = n.antialias !== false;
        node.output = n.output || 'preview';
        node.chromiumPath = n.chromiumPath || '';
        let fonts = [];
        try { fonts = n.fonts ? JSON.parse(n.fonts) : []; } catch (e) { node.warn('Invalid fonts list'); }
        if (node.engine === 'chromium') renderer.acquireChromium();

        let busy = false;
        const pending = [];

        async function handle(msg, send, done) {
            if (!node.device) throw new Error('No display configured');
            const display = await node.device.getDisplay();
            const template = typeof msg.template === 'string' && msg.template ? msg.template : node.template;
            const opts = {
                engine: msg.engine || node.engine,
                dither: msg.dither || node.dither,
                palette: msg.palette || node.palette,
                antialias: node.antialias,
                fonts,
                executablePath: node.chromiumPath || undefined
            };
            node.status({ fill: 'blue', shape: 'dot', text: 'rendering' });
            const t0 = Date.now();
            const { img, enc } = await renderForDisplay(template, msg, display, opts);
            msg.payload = renderer.encodePng(node.output === 'raw' ? img : enc.preview);
            msg.opendisplay = {
                frame: enc.frame,
                device: node.device.id,
                width: enc.native.width,
                height: enc.native.height,
                colorScheme: display.colorScheme
            };
            node.status({ fill: 'green', shape: 'dot', text: `rendered ${img.width}x${img.height} in ${Date.now() - t0}ms` });
            send(msg);
            done();
        }

        // Render one message at a time; keep only the newest waiting one (e-paper only shows the latest).
        async function pump() {
            if (busy || !pending.length) return;
            busy = true;
            const { msg, send, done } = pending.shift();
            try { await handle(msg, send, done); } catch (e) {
                const err = asError(e);
                node.status({ fill: 'red', shape: 'ring', text: err.message.slice(0, 40) });
                done(err);
            }
            busy = false;
            pump();
        }

        node.on('input', (msg, send, done) => {
            while (pending.length) pending.shift().done();
            pending.push({ msg, send, done });
            pump();
        });

        node.on('close', async (removed, done) => {
            if (node.engine === 'chromium') await renderer.releaseChromium();
            done();
        });
    }
    RED.nodes.registerType('opendisplay-render', OpenDisplayRenderNode);

    // Editor preview: render a template with sample data against the chosen display settings.
    RED.httpAdmin.post('/opendisplay/preview', RED.auth.needsPermission('opendisplay.write'), async (req, res) => {
        const b = req.body || {};
        try {
            let display = b.display;
            if (!display || !display.width) {
                const dev = b.device && RED.nodes.getNode(b.device);
                if (!dev) throw new Error('Choose a display with saved settings (or deploy it) to preview');
                display = await dev.getDisplay();
            }
            let view = {};
            if (b.sample) view = typeof b.sample === 'string' ? JSON.parse(b.sample) : b.sample;
            if (b.engine === 'chromium') renderer.acquireChromium();
            let out;
            try {
                out = await renderForDisplay(b.template || '', view, display, {
                    engine: b.engine, dither: b.dither, palette: b.palette, antialias: b.antialias !== false,
                    fonts: b.fonts ? JSON.parse(b.fonts) : [], executablePath: b.chromiumPath || undefined
                });
            } finally {
                if (b.engine === 'chromium') await renderer.releaseChromium();
            }
            res.json({
                png: renderer.encodePng(out.enc.preview).toString('base64'),
                width: out.enc.preview.width,
                height: out.enc.preview.height,
                frameBytes: out.enc.frame.length
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};

module.exports.renderForDisplay = renderForDisplay;
