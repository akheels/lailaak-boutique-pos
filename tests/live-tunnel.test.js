'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {
  createTunnelManager,
  extractTunnelUrl,
} = require('../api/src/routes/tunnel.routes');

const root = path.resolve(__dirname, '..');

function makeFakeChild() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    proc.emit('close', 0);
  };
  return proc;
}

test('extractTunnelUrl matches valid trycloudflare URLs', () => {
  assert.equal(
    extractTunnelUrl('INF |  https://fast-blue-fox-123.trycloudflare.com  |'),
    'https://fast-blue-fox-123.trycloudflare.com'
  );
  assert.equal(extractTunnelUrl('no url here'), null);
});

test('createTunnelManager starts cloudflared on target port, extracts URL, and kills on stop', async () => {
  let lastSpawn = null;
  let fakeProc = null;

  const manager = createTunnelManager({
    binary: 'cloudflared',
    targetPortFn: () => 5555,
    qrFn: async (url) => `data:image/png;base64,QR:${url}`,
    spawnFn: (cmd, args) => {
      lastSpawn = { cmd, args };
      fakeProc = makeFakeChild();
      setTimeout(() => {
        fakeProc.stderr.emit('data', Buffer.from('Visit https://shop-demo-99.trycloudflare.com\n'));
      }, 10);
      return fakeProc;
    },
  });

  const initial = manager.getStatus();
  assert.equal(initial.running, false);

  const started = await manager.start();
  assert.deepEqual(lastSpawn, {
    cmd: 'cloudflared',
    args: ['tunnel', '--url', 'http://localhost:5555'],
  });
  assert.equal(started.running, true);
  assert.equal(started.url, 'https://shop-demo-99.trycloudflare.com');
  assert.equal(started.loginUrl, 'https://shop-demo-99.trycloudflare.com/public/login.html');
  assert.equal(started.qrDataUrl, 'data:image/png;base64,QR:https://shop-demo-99.trycloudflare.com/public/login.html');

  // Idempotent start returns active tunnel without spawning another process.
  const again = await manager.start();
  assert.equal(again.url, started.url);

  const stopped = manager.stop();
  assert.equal(stopped.running, false);
  assert.equal(stopped.stopped, true);
  assert.equal(fakeProc.killed, true);
});

test('createTunnelManager returns 503 when cloudflared is not installed', async () => {
  const manager = createTunnelManager({
    spawnFn: () => {
      const err = new Error('spawn cloudflared ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });

  await assert.rejects(
    () => manager.start(),
    (err) => err.statusCode === 503 && /cloudflared is not installed/i.test(err.message)
  );
  assert.equal(manager.getStatus().running, false);
});

test('tunnel routes and dashboard Go Live button are wired up', () => {
  const routesIndex = fs.readFileSync(path.join(root, 'api', 'src', 'routes', 'index.js'), 'utf8');
  assert.match(routesIndex, /router\.use\(['"]\/tunnel['"],\s*tunnelRoutes\)/);

  const header = fs.readFileSync(path.join(root, 'frontend', 'layouts', 'header.html'), 'utf8');
  assert.match(header, /id="live_tunnel_btn"/);

  const map = JSON.parse(fs.readFileSync(path.join(root, 'frontend', 'pages_css_js_map.json'), 'utf8'));
  assert.ok(map.dashboard.js.includes('static/script/js/core/live-tunnel.js'));
});
