'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const QRCode = require('qrcode');
const { protect } = require('../middleware/auth');

function resolveCloudflaredBinary(existsSync = fs.existsSync) {
  if (process.env.CLOUDFLARED_PATH && existsSync(process.env.CLOUDFLARED_PATH)) {
    return process.env.CLOUDFLARED_PATH;
  }
  if (process.platform === 'win32') {
    const candidates = [
      path.win32.join(
        process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
        'cloudflared',
        'cloudflared.exe'
      ),
      path.win32.join(
        process.env.ProgramFiles || 'C:\\Program Files',
        'cloudflared',
        'cloudflared.exe'
      ),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'cloudflared';
}

const TUNNEL_URL_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const START_TIMEOUT_MS = 25000;

function extractTunnelUrl(text) {
  const match = String(text || '').match(TUNNEL_URL_REGEX);
  return match ? match[0] : null;
}

function isSuperAdmin(user) {
  return !!user && (user.usertype === 'super_admin' || user.role === 'super_admin');
}

function requireSuperAdmin(req, res, next) {
  if (isSuperAdmin(req.user)) return next();
  return res.status(403).json({
    type: 'error',
    status: false,
    message: 'Only a super admin can start or stop live access.',
    data: null,
  });
}

function createTunnelManager(options = {}) {
  const spawnFn = options.spawnFn || spawn;
  const qrFn = options.qrFn || ((url) => QRCode.toDataURL(url, { width: 260, margin: 2 }));
  const targetPortFn = options.targetPortFn || (() => Number(process.env.PORT) || 3000);
  const timeoutMs = Number(options.timeoutMs) || START_TIMEOUT_MS;

  let child = null;
  let currentUrl = null;
  let currentPort = null;
  let currentQr = null;
  let lastError = null;
  let startPromise = null;

  function killChild() {
    if (!child) return false;
    const proc = child;
    child = null;
    try {
      proc.kill();
    } catch {
      // Ignore already exited processes.
    }
    return true;
  }

  function resetState() {
    currentUrl = null;
    currentPort = null;
    currentQr = null;
  }

  function getStatus() {
    return {
      running: Boolean(child && currentUrl),
      starting: Boolean(startPromise),
      url: currentUrl,
      loginUrl: currentUrl ? `${currentUrl}/public/login.html` : null,
      port: currentPort,
      qrDataUrl: currentQr,
      error: lastError,
    };
  }

  async function start() {
    if (child && currentUrl) return getStatus();
    if (startPromise) return startPromise;

    const port = targetPortFn();
    const targetUrl = `http://localhost:${port}`;
    lastError = null;

    startPromise = new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let proc;

      const finishError = (err, statusCode = 500) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killChild();
        resetState();
        lastError = err.message;
        const wrapped = new Error(err.message);
        wrapped.statusCode = statusCode;
        reject(wrapped);
      };

      const finishSuccess = async (foundUrl) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        currentUrl = foundUrl;
        currentPort = port;
        try {
          currentQr = await qrFn(`${foundUrl}/public/login.html`);
        } catch {
          currentQr = null;
        }
        resolve(getStatus());
      };

      try {
        const binary = options.binary || resolveCloudflaredBinary();
        proc = spawnFn(binary, ['tunnel', '--url', targetUrl], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return finishError(
            new Error(
              'cloudflared is not installed. Install it with: winget install --id Cloudflare.cloudflared'
            ),
            503
          );
        }
        return finishError(err, 500);
      }

      child = proc;

      timer = setTimeout(() => {
        finishError(
          new Error('Timed out waiting for Cloudflare Tunnel URL. Check your internet connection.'),
          504
        );
      }, timeoutMs);

      const handleOutput = (chunk) => {
        const foundUrl = extractTunnelUrl(chunk.toString('utf8'));
        if (foundUrl) finishSuccess(foundUrl);
      };

      if (proc.stderr) proc.stderr.on('data', handleOutput);
      if (proc.stdout) proc.stdout.on('data', handleOutput);

      proc.on('error', (err) => {
        if (err && err.code === 'ENOENT') {
          return finishError(
            new Error(
              'cloudflared is not installed. Install it with: winget install --id Cloudflare.cloudflared'
            ),
            503
          );
        }
        finishError(err, 500);
      });

      proc.on('close', (code) => {
        if (child === proc) {
          child = null;
          resetState();
        }
        if (!settled) {
          finishError(
            new Error(`cloudflared exited before providing a URL (code ${code ?? 'unknown'}).`),
            500
          );
        }
      });
    }).finally(() => {
      startPromise = null;
    });

    return startPromise;
  }

  function stop() {
    startPromise = null;
    const stopped = killChild();
    resetState();
    lastError = null;
    return {
      ...getStatus(),
      stopped,
    };
  }

  return {
    getStatus,
    start,
    stop,
    extractTunnelUrl,
  };
}

function createTunnelRouter(manager = createTunnelManager()) {
  const router = express.Router();
  router.use(protect, requireSuperAdmin);

  router.get('/status', (_req, res) => {
    res.json({
      type: 'success',
      status: true,
      data: manager.getStatus(),
    });
  });

  router.post('/start', async (_req, res) => {
    try {
      const data = await manager.start();
      res.json({
        type: 'success',
        status: true,
        message: 'Live tunnel started',
        data,
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({
        type: 'error',
        status: false,
        message: err.message || 'Could not start Cloudflare Tunnel.',
        data: manager.getStatus(),
      });
    }
  });

  router.post('/stop', (_req, res) => {
    const data = manager.stop();
    res.json({
      type: 'success',
      status: true,
      message: 'Live tunnel stopped',
      data,
    });
  });

  return router;
}

const defaultManager = createTunnelManager();
process.once('exit', () => defaultManager.stop());
process.once('posnic:api-shutdown', () => defaultManager.stop());

const router = createTunnelRouter(defaultManager);
router.createTunnelManager = createTunnelManager;
router.createTunnelRouter = createTunnelRouter;
router.extractTunnelUrl = extractTunnelUrl;
router.resolveCloudflaredBinary = resolveCloudflaredBinary;

module.exports = router;
