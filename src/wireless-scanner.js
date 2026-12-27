'use strict';

const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const QRCode = require('qrcode');
const { WebSocketServer, WebSocket } = require('ws');
const { generate: generateSelfSigned } = require('selfsigned');

const DEFAULT_PORT = 3443;
const MAX_PORT_ATTEMPTS = 10;
const MAX_HISTORY = 500;
const MAX_ERRORS = 50;

const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;
const VK_TAB = 0x09;
const VK_RETURN = 0x0d;
const MAX_EVENTS_PER_CALL = 80;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const VIRTUAL_NAME_PATTERNS = [
  /vethernet/i,
  /wsl/i,
  /hyper-v/i,
  /virtualbox/i,
  /vmware/i,
  /docker/i,
  /vbox/i,
  /tailscale/i,
  /zerotier/i,
  /wireguard/i,
  /tun\d*/i,
  /tap\d*/i,
  /loopback/i,
  /bluetooth/i,
  /npcap/i,
];

function scoreInterface(name, address) {
  if (VIRTUAL_NAME_PATTERNS.some((rx) => rx.test(name))) return 10;
  if (/wi-?fi|wlan|wireless/i.test(name)) return 100;
  if (/apple|iphone|hotspot/i.test(name) || address.startsWith('172.20.10.')) return 95;
  if (/ethernet|lan|local area/i.test(name)) return 90;
  if (
    address.startsWith('192.168.') ||
    address.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address)
  ) {
    return 70;
  }
  return 40;
}

function getLocalNetworkInterfaces() {
  const nets = os.networkInterfaces();
  const list = [];

  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        const isVirtual = VIRTUAL_NAME_PATTERNS.some((rx) => rx.test(name));
        list.push({
          name,
          address: entry.address,
          isVirtual,
          score: scoreInterface(name, entry.address),
        });
      }
    }
  }

  list.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));

  return {
    primaryIp: list[0]?.address || '127.0.0.1',
    interfaces: list.map(({ name, address, isVirtual }) => ({ name, address, isVirtual })),
  };
}

let sendInputFn = null;
let getLastErrorFn = null;
let inputStructSize = 0;

function initWin32SendInput() {
  if (process.platform !== 'win32') {
    throw new Error(`Windows keyboard wedge requires win32 (current platform: ${process.platform})`);
  }
  if (sendInputFn) return;

  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');

  const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
    dx: 'long',
    dy: 'long',
    mouseData: 'uint32',
    dwFlags: 'uint32',
    time: 'uint32',
    dwExtraInfo: 'uintptr_t',
  });

  const KEYBDINPUT = koffi.struct('KEYBDINPUT', {
    wVk: 'uint16',
    wScan: 'uint16',
    dwFlags: 'uint32',
    time: 'uint32',
    dwExtraInfo: 'uintptr_t',
  });

  const INPUT_UNION = koffi.union('INPUT_UNION', {
    mi: MOUSEINPUT,
    ki: KEYBDINPUT,
  });

  const INPUT = koffi.struct('INPUT', {
    type: 'uint32',
    u: INPUT_UNION,
  });

  inputStructSize = koffi.sizeof(INPUT);
  sendInputFn = user32.func('uint32 __stdcall SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)');
  getLastErrorFn = kernel32.func('uint32 __stdcall GetLastError()');
}

function makeVirtualKeyPair(vk) {
  return [
    { type: INPUT_KEYBOARD, u: { ki: { wVk: vk, wScan: 0, dwFlags: 0, time: 0, dwExtraInfo: 0 } } },
    { type: INPUT_KEYBOARD, u: { ki: { wVk: vk, wScan: 0, dwFlags: KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 } } },
  ];
}

function makeUnicodeCharPair(codeUnit) {
  return [
    { type: INPUT_KEYBOARD, u: { ki: { wVk: 0, wScan: codeUnit, dwFlags: KEYEVENTF_UNICODE, time: 0, dwExtraInfo: 0 } } },
    {
      type: INPUT_KEYBOARD,
      u: { ki: { wVk: 0, wScan: codeUnit, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 } },
    },
  ];
}

function buildWedgePayload(rawText, settings = {}) {
  const prefix = typeof settings.prefix === 'string' ? settings.prefix : '';
  const suffix = typeof settings.suffix === 'string' ? settings.suffix : '';
  const stripNewlines = settings.stripNewlines !== false;

  let body = String(rawText ?? '');
  body = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (stripNewlines) body = body.replace(/\n/g, '');

  return `${prefix}${body}${suffix}`.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function buildInputEvents(payload, keystrokeSuffix = 'enter') {
  const events = [];
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload[i];
    if (ch === '\n') events.push(...makeVirtualKeyPair(VK_RETURN));
    else if (ch === '\t') events.push(...makeVirtualKeyPair(VK_TAB));
    else events.push(...makeUnicodeCharPair(payload.charCodeAt(i)));
  }

  if (keystrokeSuffix === 'enter') events.push(...makeVirtualKeyPair(VK_RETURN));
  else if (keystrokeSuffix === 'tab') events.push(...makeVirtualKeyPair(VK_TAB));

  return events;
}

let writeQueue = Promise.resolve();

function typeToActiveWindow(rawText, settings = {}) {
  const run = async () => {
    initWin32SendInput();
    const payload = buildWedgePayload(rawText, settings);
    const keystrokeSuffix = settings.keystrokeSuffix ?? 'enter';
    const events = buildInputEvents(payload, keystrokeSuffix);

    if (events.length === 0) return { charsTyped: 0, eventsSent: 0, payload };

    let totalSent = 0;
    for (let offset = 0; offset < events.length; offset += MAX_EVENTS_PER_CALL) {
      const chunk = events.slice(offset, offset + MAX_EVENTS_PER_CALL);
      const sent = sendInputFn(chunk.length, chunk, inputStructSize);
      if (sent !== chunk.length) {
        const errCode = getLastErrorFn ? getLastErrorFn() : 0;
        const hint =
          sent === 0
            ? 'Windows blocked SendInput (target app may be running as Administrator/elevated or screen is locked).'
            : `Partial SendInput (${sent}/${chunk.length} events).`;
        throw new Error(`Keyboard wedge failed (Win32 error ${errCode}): ${hint}`);
      }
      totalSent += sent;
      if (offset + MAX_EVENTS_PER_CALL < events.length) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
    return { charsTyped: payload.length, eventsSent: totalSent, payload };
  };

  const next = writeQueue.then(run, run);
  writeQueue = next.catch(() => {});
  return next;
}

async function getOrCreateSslCredentials(certsDir) {
  const keyPath = path.join(certsDir, 'key.pem');
  const certPath = path.join(certsDir, 'cert.pem');

  try {
    const [key, cert] = await Promise.all([
      fsp.readFile(keyPath, 'utf8'),
      fsp.readFile(certPath, 'utf8'),
    ]);
    if (key.includes('PRIVATE KEY') && cert.includes('BEGIN CERTIFICATE')) {
      return { key, cert, keyPath, certPath, created: false };
    }
  } catch {
    // Generate below when absent or unreadable.
  }

  await fsp.mkdir(certsDir, { recursive: true });

  const { interfaces } = getLocalNetworkInterfaces();
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: os.hostname() },
    { type: 7, ip: '127.0.0.1' },
    { type: 7, ip: '::1' },
  ];

  const seenIps = new Set(['127.0.0.1', '::1']);
  for (const iface of interfaces) {
    if (!seenIps.has(iface.address)) {
      seenIps.add(iface.address);
      altNames.push({ type: 7, ip: iface.address });
    }
  }

  const now = new Date();
  const notAfterDate = new Date(now.getTime() + 800 * 24 * 60 * 60 * 1000);

  const pems = await generateSelfSigned(
    [
      { name: 'commonName', value: 'Posnic Wireless Scanner' },
      { name: 'organizationName', value: 'Posnic POS' },
    ],
    {
      keySize: 2048,
      algorithm: 'sha256',
      notBeforeDate: now,
      notAfterDate,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    }
  );

  await Promise.all([
    fsp.writeFile(keyPath, pems.private, 'utf8'),
    fsp.writeFile(certPath, pems.cert, 'utf8'),
  ]);

  return { key: pems.private, cert: pems.cert, keyPath, certPath, created: true };
}

class WirelessScannerService extends EventEmitter {
  constructor(options = {}) {
    super();
    this.uiDir = path.resolve(options.uiDir || path.join(__dirname, 'wireless-scanner-ui'));
    this.dataDir = path.resolve(options.dataDir || path.join(__dirname, '..', '.wireless-scanner'));
    this.certsDir = path.join(this.dataDir, 'certs');
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.preferredPort = Number(options.port || process.env.POSNIC_SCANNER_PORT) || DEFAULT_PORT;
    this.onScan = typeof options.onScan === 'function' ? options.onScan : null;
    this.typeFn = typeof options.typeFn === 'function' ? options.typeFn : typeToActiveWindow;
    this.verifyWedgeFn = typeof options.verifyWedgeFn === 'function'
      ? options.verifyWedgeFn
      : () => {
          initWin32SendInput();
          return true;
        };

    this.server = null;
    this.wss = null;
    this.heartbeatInterval = null;
    this.clients = new Set();
    this.port = null;
    this.running = false;
    this.starting = null;
    this.wedgeStatus = { ready: false, error: null };
    this.certInfo = null;
    this.state = {
      settings: {
        enabled: true,
        keystrokeSuffix: 'enter',
        stripNewlines: true,
        paused: false,
        prefix: '',
        suffix: '',
      },
      history: [],
      errorLogs: [],
    };
    this._loadSettings();
  }

  _loadSettings() {
    try {
      if (!fs.existsSync(this.settingsFile)) return;
      const saved = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      if (!saved || typeof saved !== 'object') return;
      this.applySettingsPatch(saved, false);
    } catch {
      // Corrupt or missing config uses safe defaults.
    }
  }

  _saveSettings() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.settingsFile, JSON.stringify(this.state.settings, null, 2), 'utf8');
    } catch {
      // Best-effort persistence.
    }
  }

  applySettingsPatch(patch = {}, persist = true) {
    if (typeof patch.enabled === 'boolean') this.state.settings.enabled = patch.enabled;
    if (['enter', 'tab', 'none'].includes(patch.keystrokeSuffix)) {
      this.state.settings.keystrokeSuffix = patch.keystrokeSuffix;
    }
    if (typeof patch.stripNewlines === 'boolean') {
      this.state.settings.stripNewlines = patch.stripNewlines;
    }
    if (typeof patch.paused === 'boolean') this.state.settings.paused = patch.paused;
    if (typeof patch.prefix === 'string') this.state.settings.prefix = patch.prefix.slice(0, 64);
    if (typeof patch.suffix === 'string') this.state.settings.suffix = patch.suffix.slice(0, 64);
    if (persist) this._saveSettings();
  }

  _pushHistory(entry) {
    this.state.history.unshift(entry);
    if (this.state.history.length > MAX_HISTORY) this.state.history.length = MAX_HISTORY;
  }

  _pushError(message, text = '', format = '') {
    const entry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      message,
      text,
      format,
    };
    this.state.errorLogs.unshift(entry);
    if (this.state.errorLogs.length > MAX_ERRORS) this.state.errorLogs.length = MAX_ERRORS;
    return entry;
  }

  getConnectedCounts() {
    let scanners = 0;
    let desktops = 0;
    for (const client of this.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (client.role === 'scanner') scanners += 1;
      else desktops += 1;
    }
    return { scanners, desktops };
  }

  buildStatePayload() {
    return {
      type: 'state',
      running: this.running,
      port: this.port || this.preferredPort,
      settings: { ...this.state.settings },
      history: this.state.history,
      errorLogs: this.state.errorLogs,
      connections: this.getConnectedCounts(),
      wedgeReady: this.wedgeStatus.ready,
      wedgeError: this.wedgeStatus.error,
    };
  }

  async getStatus(selectedIp = null) {
    const net = getLocalNetworkInterfaces();
    const activePort = this.port || this.preferredPort;
    const ip =
      selectedIp && net.interfaces.some((i) => i.address === selectedIp)
        ? selectedIp
        : net.primaryIp;
    const scannerUrl = `https://${ip}:${activePort}/scan`;
    const panelUrl = `https://localhost:${activePort}/`;
    let qrDataUrl = null;
    try {
      qrDataUrl = await QRCode.toDataURL(scannerUrl, {
        width: 280,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#09090b', light: '#ffffff' },
      });
    } catch {
      qrDataUrl = null;
    }
    return {
      ...this.buildStatePayload(),
      primaryIp: net.primaryIp,
      selectedIp: ip,
      interfaces: net.interfaces,
      scannerUrl,
      panelUrl,
      qrDataUrl,
      certPath: this.certInfo ? this.certInfo.certPath : null,
    };
  }

  broadcastState() {
    const statePayload = this.buildStatePayload();
    this.emit('state', statePayload);
    const json = JSON.stringify(statePayload);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(json);
      }
    }
  }

  sendTo(ws, message) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  async processTypeRequest({ text, format = 'Unknown', rawFormat = format, source = 'scanner', scanId, originWs = null }) {
    const timestamp = new Date().toISOString();

    if ((source === 'scanner' || source === 'manual') && this.state.settings.paused) {
      const entry = { id: crypto.randomUUID(), text, format, rawFormat, timestamp, status: 'paused', source };
      this._pushHistory(entry);
      this.sendTo(originWs, { type: 'scan_ack', scanId, status: 'paused', entry });
      this.broadcastState();
      return entry;
    }

    try {
      let typed = null;
      if (this.wedgeStatus.ready) {
        typed = await this.typeFn(text, this.state.settings);
      } else if (this.onScan) {
        await this.onScan({ text, format, rawFormat, source, settings: { ...this.state.settings } });
        typed = { charsTyped: text.length, eventsSent: 0, payload: buildWedgePayload(text, this.state.settings) };
      } else {
        throw new Error(this.wedgeStatus.error || 'Keyboard wedge is unavailable on this platform');
      }

      const entry = {
        id: crypto.randomUUID(),
        text,
        typedPayload: typed.payload,
        format,
        rawFormat,
        timestamp,
        status: 'typed',
        source,
        charsTyped: typed.charsTyped,
      };
      this._pushHistory(entry);
      this.sendTo(originWs, { type: 'scan_ack', scanId, status: 'typed', entry });
      this.broadcastState();
      return entry;
    } catch (err) {
      const errEntry = this._pushError(err.message, text, format);
      const entry = {
        id: crypto.randomUUID(),
        text,
        format,
        rawFormat,
        timestamp,
        status: 'error',
        error: err.message,
        source,
      };
      this._pushHistory(entry);
      this.sendTo(originWs, { type: 'scan_ack', scanId, status: 'error', error: err.message, entry });
      this.broadcastState();
      return { ...entry, errEntry };
    }
  }

  async _serveStaticFile(reqPath, res) {
    let cleanPath = '/';
    try {
      cleanPath = decodeURIComponent(reqPath);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    const safeRelative = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, '');
    let targetPath = path.join(this.uiDir, safeRelative === '/' || safeRelative === path.sep ? 'index.html' : safeRelative);

    try {
      const stat = await fsp.stat(targetPath);
      if (stat.isDirectory()) targetPath = path.join(targetPath, 'index.html');
    } catch {
      if (!path.extname(safeRelative)) {
        targetPath = path.join(this.uiDir, 'index.html');
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
    }

    const resolvedTarget = path.resolve(targetPath);
    if (resolvedTarget !== this.uiDir && !resolvedTarget.startsWith(this.uiDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    try {
      const data = await fsp.readFile(resolvedTarget);
      const ext = path.extname(resolvedTarget).toLowerCase();
      const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control':
          ext === '.wasm' || resolvedTarget.includes(`${path.sep}assets${path.sep}`)
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
      };
      res.writeHead(200, headers);
      res.end(data);
    } catch (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Scanner UI Unavailable</h1>');
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  }

  async _handleHttpRequest(req, res) {
    const urlObj = new URL(req.url || '/', `https://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    const sendJson = (statusCode, data) => {
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(data));
    };

    if (pathname === '/api/health') {
      return sendJson(200, { ok: true, uptime: process.uptime(), wedgeReady: this.wedgeStatus.ready });
    }

    if (pathname === '/api/info') {
      const net = getLocalNetworkInterfaces();
      return sendJson(200, {
        port: this.port || this.preferredPort,
        primaryIp: net.primaryIp,
        interfaces: net.interfaces,
        scannerPath: '/scan',
        wedgeReady: this.wedgeStatus.ready,
        wedgeError: this.wedgeStatus.error ?? null,
      });
    }

    if (pathname === '/api/qr') {
      const targetUrl = urlObj.searchParams.get('url');
      if (!targetUrl) return sendJson(400, { error: 'Missing url query parameter' });
      try {
        const qrDataUrl = await QRCode.toDataURL(targetUrl, {
          width: 320,
          margin: 2,
          errorCorrectionLevel: 'M',
          color: { dark: '#09090b', light: '#ffffff' },
        });
        return sendJson(200, { qrDataUrl, url: targetUrl });
      } catch (err) {
        return sendJson(500, { error: `QR generation failed: ${err.message}` });
      }
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    await this._serveStaticFile(pathname, res);
  }

  _listenWithRetry(server, startPort) {
    return new Promise((resolve, reject) => {
      let current = startPort;
      const tryListen = () => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          if (err.code === 'EADDRINUSE' && current < startPort + MAX_PORT_ATTEMPTS) {
            current += 1;
            tryListen();
            return;
          }
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve(current);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(current, '0.0.0.0');
      };
      tryListen();
    });
  }

  async start({ force = false } = {}) {
    if (this.running) return this.getStatus();
    if (!force && !this.state.settings.enabled) return this.getStatus();
    if (this.starting) return this.starting;

    this.starting = (async () => {
      try {
        try {
          this.verifyWedgeFn();
          this.wedgeStatus = { ready: true, error: null };
        } catch (err) {
          this.wedgeStatus = { ready: false, error: err.message };
          this._pushError(err.message);
        }

        const ssl = await getOrCreateSslCredentials(this.certsDir);
        this.certInfo = ssl;

        const server = https.createServer({ key: ssl.key, cert: ssl.cert }, (req, res) => {
          this._handleHttpRequest(req, res).catch((err) => {
            console.error('[WirelessScanner HTTP Error]', err.message);
            if (!res.headersSent) {
              res.writeHead(500);
              res.end('Internal Server Error');
            }
          });
        });

        const boundPort = await this._listenWithRetry(server, this.preferredPort);
        server.on('error', (err) => {
          this._pushError(`Wireless scanner server error: ${err.message}`);
        });

        const wss = new WebSocketServer({ server, path: '/ws' });
        wss.on('error', (err) => {
          this._pushError(`Wireless scanner WebSocket error: ${err.message}`);
        });
        wss.on('connection', (ws, req) => {
          const url = new URL(req.url || '/ws', 'https://localhost');
          const roleParam = url.searchParams.get('role');
          ws.role = roleParam === 'scanner' ? 'scanner' : 'desktop';
          ws.isAlive = true;
          this.clients.add(ws);

          ws.on('pong', () => {
            ws.isAlive = true;
          });

          this.sendTo(ws, this.buildStatePayload());
          this.broadcastState();

          ws.on('message', async (raw) => {
            let msg;
            try {
              msg = JSON.parse(raw.toString());
            } catch {
              return;
            }
            if (!msg || typeof msg.type !== 'string') return;

            switch (msg.type) {
              case 'ping':
                this.sendTo(ws, { type: 'pong', ts: Date.now() });
                break;
              case 'update_settings':
                this.applySettingsPatch(msg.settings || {}, true);
                this.broadcastState();
                break;
              case 'scan': {
                const text = typeof msg.text === 'string' ? msg.text : '';
                if (!text) return;
                const format = typeof msg.format === 'string' && msg.format ? msg.format : 'Unknown';
                const rawFormat = typeof msg.rawFormat === 'string' && msg.rawFormat ? msg.rawFormat : format;
                const source = msg.source === 'manual' ? 'manual' : 'scanner';
                await this.processTypeRequest({ text, format, rawFormat, source, scanId: msg.scanId, originWs: ws });
                break;
              }
              case 'test_type': {
                const text = typeof msg.text === 'string' && msg.text.length > 0 ? msg.text : 'TEST-BARCODE-12345';
                await this.processTypeRequest({ text, format: 'Test Type', rawFormat: 'Test', source: 'test', scanId: msg.scanId });
                break;
              }
              case 'retype': {
                const text = typeof msg.text === 'string' ? msg.text : '';
                if (!text) return;
                const format = typeof msg.format === 'string' && msg.format ? msg.format : 'Re-type';
                await this.processTypeRequest({ text, format, rawFormat: format, source: 'retype', scanId: msg.scanId });
                break;
              }
              case 'clear_history':
                this.state.history = [];
                this.broadcastState();
                break;
              case 'clear_errors':
                this.state.errorLogs = [];
                this.broadcastState();
                break;
              default:
                break;
            }
          });

          ws.on('close', () => {
            this.clients.delete(ws);
            this.broadcastState();
          });

          ws.on('error', () => {
            this.clients.delete(ws);
            this.broadcastState();
          });
        });

        this.heartbeatInterval = setInterval(() => {
          let changed = false;
          for (const ws of this.clients) {
            if (ws.isAlive === false) {
              this.clients.delete(ws);
              ws.terminate();
              changed = true;
              continue;
            }
            ws.isAlive = false;
            if (ws.readyState === WebSocket.OPEN) ws.ping();
          }
          if (changed) this.broadcastState();
        }, 15000);

        this.server = server;
        this.wss = wss;
        this.port = boundPort;
        this.running = true;

        const net = getLocalNetworkInterfaces();
        console.log(`[WirelessScanner] HTTPS + WSS ready on https://${net.primaryIp}:${boundPort}/scan`);
        this.broadcastState();
        return this.getStatus();
      } finally {
        this.starting = null;
      }
    })();

    return this.starting;
  }

  async stop() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    for (const ws of this.clients) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    this.clients.clear();

    if (this.wss) {
      await new Promise((resolve) => this.wss.close(() => resolve()));
      this.wss = null;
    }
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
    this.running = false;
    this.port = null;
    this.broadcastState();
  }

  async setEnabled(enabled) {
    this.applySettingsPatch({ enabled: !!enabled }, true);
    if (enabled) {
      return this.start({ force: true });
    }
    await this.stop();
    return this.getStatus();
  }

  updateSettings(patch) {
    this.applySettingsPatch(patch, true);
    this.broadcastState();
    return this.buildStatePayload();
  }

  clearHistory() {
    this.state.history = [];
    this.broadcastState();
    return this.buildStatePayload();
  }

  clearErrors() {
    this.state.errorLogs = [];
    this.broadcastState();
    return this.buildStatePayload();
  }
}

module.exports = {
  WirelessScannerService,
  buildWedgePayload,
  buildInputEvents,
  getLocalNetworkInterfaces,
  getOrCreateSslCredentials,
  typeToActiveWindow,
  DEFAULT_PORT,
};
