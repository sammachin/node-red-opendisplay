'use strict';
/**
 * WiFi / LAN transport for OpenDisplay (protocol section 9): one TCP connection,
 * each frame is [length u16 LE][payload], payload = the same command/reply bytes as BLE.
 * Plaintext only (TLS-PSK on server_port + 1 is not supported yet).
 */

const net = require('net');
const { Session } = require('./ble');

const DEFAULT_PORT = 2446;
const MAX_PAYLOAD = 4094; // OD_LAN_MAX_PAYLOAD: 2-byte length + payload fits a 4096-byte frame

class LanSession {
    constructor(socket, log) {
        this.socket = socket;
        this.log = log || (() => {});
        this.queue = [];
        this.waiter = null;
        this.closed = false;
        this.chunkSize = MAX_PAYLOAD - 2; // minus the opcode
        let buf = Buffer.alloc(0);
        socket.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16LE(0)) {
                const len = buf.readUInt16LE(0);
                const frame = Buffer.from(buf.subarray(2, 2 + len));
                buf = buf.subarray(2 + len);
                this.log(`<- ${frame.toString('hex')}`);
                if (this.waiter) { const w = this.waiter; this.waiter = null; w.resolve(frame); } else this.queue.push(frame);
            }
        });
        const gone = (err) => {
            this.closed = true;
            if (this.waiter) {
                const w = this.waiter; this.waiter = null;
                w.reject(new Error(err ? `Display connection error: ${err.message}` : 'Display closed the connection'));
            }
        };
        socket.on('close', () => gone());
        socket.on('error', gone);
    }

    async write(buf) {
        if (this.closed) throw new Error('Display connection closed');
        if (buf.length > MAX_PAYLOAD) throw new Error(`Frame too large for LAN (${buf.length} bytes)`);
        this.log(`-> ${buf.length > 24 ? buf.subarray(0, 24).toString('hex') + `... (${buf.length} B)` : buf.toString('hex')}`);
        const head = Buffer.alloc(2);
        head.writeUInt16LE(buf.length);
        await new Promise((resolve, reject) => this.socket.write(Buffer.concat([head, buf]), (e) => (e ? reject(e) : resolve())));
    }

    async close() {
        this.closed = true;
        this.socket.end();
        setTimeout(() => this.socket.destroy(), 500).unref();
    }
}
// Same queue semantics as the BLE session.
LanSession.prototype.read = Session.prototype.read;
LanSession.prototype.readFor = Session.prototype.readFor;

function connect(host, port = DEFAULT_PORT, { log, timeout = 10000 } = {}) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port: Number(port) || DEFAULT_PORT });
        socket.setNoDelay(true);
        const t = setTimeout(() => { socket.destroy(); reject(new Error(`Timed out connecting to ${host}:${port}`)); }, timeout);
        socket.once('error', (e) => { clearTimeout(t); reject(new Error(`Could not connect to ${host}:${port}: ${e.message}`)); });
        socket.once('connect', () => { clearTimeout(t); resolve(new LanSession(socket, log)); });
    });
}

/**
 * Find displays advertising `_opendisplay._tcp` over mDNS.
 * TXT keys (protocol 2.2): mac, tls, fw, cm (comm modes), pv (protocol version), plus optional msd/id.
 */
async function discover(seconds = 4) {
    const { Bonjour } = require('bonjour-service');
    const bonjour = new Bonjour();
    const found = new Map();
    try {
        await new Promise((resolve) => {
            const browser = bonjour.find({ type: 'opendisplay' }, (svc) => {
                const txt = svc.txt || {};
                const ipv4 = (svc.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
                found.set(svc.name, {
                    name: svc.name,
                    host: ipv4 || svc.host,
                    hostname: svc.host,
                    port: svc.port,
                    mac: txt.mac || '',
                    tls: String(txt.tls) === '1',
                    fw: txt.fw || '',
                    protocol: txt.pv || ''
                });
            });
            setTimeout(() => { browser.stop(); resolve(); }, seconds * 1000);
        });
    } finally {
        bonjour.destroy();
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { connect, discover, LanSession, DEFAULT_PORT };
