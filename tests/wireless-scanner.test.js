'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const {
  WirelessScannerService,
  buildWedgePayload,
  buildInputEvents,
  getLocalNetworkInterfaces,
} = require('../src/wireless-scanner');

const root = path.resolve(__dirname, '..');

function httpsRequest(port, reqPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('buildWedgePayload applies prefix, suffix, newline stripping, and control char removal', () => {
  assert.equal(
    buildWedgePayload('2001234567893\r\n', {
      prefix: 'P-',
      suffix: '-S',
      stripNewlines: true,
    }),
    'P-2001234567893-S'
  );

  assert.equal(
    buildWedgePayload('LINE1\r\nLINE2\x00\x07', {
      stripNewlines: false,
    }),
    'LINE1\nLINE2'
  );
});

test('buildInputEvents generates down/up pairs plus suffix virtual keys', () => {
  const enterEvents = buildInputEvents('AB', 'enter');
  assert.equal(enterEvents.length, 6);
  assert.equal(enterEvents[4].u.ki.wVk, 0x0d);
  assert.equal(enterEvents[5].u.ki.wVk, 0x0d);

  const tabEvents = buildInputEvents('A', 'tab');
  assert.equal(tabEvents.length, 4);
  assert.equal(tabEvents[2].u.ki.wVk, 0x09);

  const noneEvents = buildInputEvents('XYZ', 'none');
  assert.equal(noneEvents.length, 6);
});

test('getLocalNetworkInterfaces returns primaryIp and interface list', () => {
  const net = getLocalNetworkInterfaces();
  assert.ok(typeof net.primaryIp === 'string' && net.primaryIp.length > 0);
  assert.ok(Array.isArray(net.interfaces));
});

test('packaging allowlist and wireless scanner UI assets are present', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.build.files.includes('src/wireless-scanner.js'));
  assert.ok(pkg.build.files.includes('src/wireless-scanner-ui/**'));
  assert.ok(fs.existsSync(path.join(root, 'src', 'wireless-scanner-ui', 'index.html')));
  assert.ok(fs.existsSync(path.join(root, 'src', 'wireless-scanner-ui', 'zxing_reader.wasm')));
});

test('WirelessScannerService serves HTTP/WSS endpoints, handles scans, pause, and settings persistence', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'posnic-ws-test-'));
  const typedCalls = [];

  const service = new WirelessScannerService({
    dataDir: tempDir,
    port: 39443,
    verifyWedgeFn: () => true,
    typeFn: async (text, settings) => {
      typedCalls.push({ text, settings: { ...settings } });
      const payload = buildWedgePayload(text, settings);
      return { charsTyped: payload.length, eventsSent: payload.length * 2, payload };
    },
  });

  try {
    const startStatus = await service.start();
    assert.equal(startStatus.running, true);
    assert.ok(startStatus.port >= 39443);
    assert.match(startStatus.scannerUrl, /^https:\/\/.+:\d+\/scan$/);
    assert.match(startStatus.qrDataUrl, /^data:image\/png;base64,/);

    const health = await httpsRequest(startStatus.port, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);

    const info = await httpsRequest(startStatus.port, '/api/info');
    assert.equal(info.status, 200);
    assert.equal(JSON.parse(info.body).scannerPath, '/scan');

    const qr = await httpsRequest(startStatus.port, `/api/qr?url=${encodeURIComponent(startStatus.scannerUrl)}`);
    assert.equal(qr.status, 200);
    assert.match(JSON.parse(qr.body).qrDataUrl, /^data:image\/png;base64,/);

    const spa = await httpsRequest(startStatus.port, '/scan');
    assert.equal(spa.status, 200);
    assert.match(spa.body, /<!doctype html>|<html/i);

    const methodCheck = await httpsRequest(startStatus.port, '/index.html', 'POST');
    assert.equal(methodCheck.status, 405);

    const traversal = await httpsRequest(startStatus.port, '/..%2f..%2fpackage.json');
    assert.ok(traversal.status === 403 || traversal.status === 404);

    // Connect WebSocket client as iPhone scanner
    const ws = new WebSocket(`wss://127.0.0.1:${startStatus.port}/ws?role=scanner`, {
      rejectUnauthorized: false,
    });

    const messages = [];
    await new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (buf) => {
        messages.push(JSON.parse(buf.toString()));
        if (messages.length === 1) resolve();
      });
    });
    assert.equal(messages[0].type, 'state');

    // Send scan over WebSocket
    ws.send(JSON.stringify({
      type: 'scan',
      scanId: 'scan-1',
      text: '2001000000017',
      format: 'EAN_13',
    }));

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for scan_ack')), 3000);
      const onMsg = (buf) => {
        const parsed = JSON.parse(buf.toString());
        if (parsed.type === 'scan_ack' && parsed.scanId === 'scan-1') {
          clearTimeout(timeout);
          ws.off('message', onMsg);
          resolve(parsed);
        }
      };
      ws.on('message', onMsg);
    });

    assert.equal(typedCalls.length, 1);
    assert.equal(typedCalls[0].text, '2001000000017');

    // Pause via desktop updateSettings and confirm scanner does not type while paused
    service.updateSettings({ paused: true, prefix: 'P-' });
    ws.send(JSON.stringify({
      type: 'scan',
      scanId: 'scan-2',
      text: '2001000000024',
      format: 'EAN_13',
    }));

    const pausedAck = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for paused scan_ack')), 3000);
      const onMsg = (buf) => {
        const parsed = JSON.parse(buf.toString());
        if (parsed.type === 'scan_ack' && parsed.scanId === 'scan-2') {
          clearTimeout(timeout);
          ws.off('message', onMsg);
          resolve(parsed);
        }
      };
      ws.on('message', onMsg);
    });

    assert.equal(pausedAck.status, 'paused');
    assert.equal(typedCalls.length, 1);

    ws.close();

    // Disable & confirm persistence in settings.json
    const disabledStatus = await service.setEnabled(false);
    assert.equal(disabledStatus.running, false);

    const saved = JSON.parse(await fsp.readFile(path.join(tempDir, 'settings.json'), 'utf8'));
    assert.equal(saved.enabled, false);
    assert.equal(saved.paused, true);
    assert.equal(saved.prefix, 'P-');
  } finally {
    await service.stop();
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('WirelessScannerService retries cleanly onto next port on EADDRINUSE without crashing', async () => {
  const net = require('node:net');
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'posnic-ws-port-'));
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(39543, '0.0.0.0', resolve));

  const service = new WirelessScannerService({
    dataDir: tempDir,
    port: 39543,
    verifyWedgeFn: () => true,
  });

  try {
    const status = await service.start();
    assert.equal(status.running, true);
    assert.equal(status.port, 39544);
  } finally {
    await service.stop();
    await new Promise((resolve) => blocker.close(resolve));
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});
