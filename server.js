
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import pino from 'pino';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

const app = express();

const PORT = Number(process.env.PORT || 3000);
const AUTH_ROOT = path.resolve(process.env.AUTH_DIR || './auth');
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');

const logger = pino({
  level: process.env.LOG_LEVEL || 'silent'
});

const sessions = new Map();
const requests = new Map();
const ipHits = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.resolve('public')));

function randomToken() {
  return `KATA-${crypto.randomBytes(32).toString('base64url')}`;
}

function cleanPhone(value) {
  return String(value || '').replace(/\D/g, '');
}

function validSessionId(value) {
  return /^KATA-[A-Za-z0-9_-]{40,60}$/.test(value);
}

function rateLimit(ip) {
  const now = Date.now();

  const hits = (ipHits.get(ip) || [])
    .filter(time => now - time < 60_000);

  if (hits.length >= 4) return false;

  hits.push(now);
  ipHits.set(ip, hits);

  return true;
}

function safeStatus(status) {
  const allowed = [
    'connecting',
    'waiting_for_link',
    'connected',
    'connected_id_sent',
    'connected_id_send_failed',
    'disconnected',
    'logged_out',
    'error'
  ];

  return allowed.includes(status) ? status : 'connecting';
}

/*
 * Wait for Baileys to emit "connecting".
 * Only then request the pairing code.
 */
function getPairingCode(sock, state, phone, entry) {
  return new Promise((resolve, reject) => {
    let requested = false;
    let settled = false;

    const timeout = setTimeout(() => {
      finish(new Error('Pairing request timed out.'));
    }, 30_000);

    function cleanup() {
      clearTimeout(timeout);
      sock.ev.off('connection.update', onUpdate);
    }

    function finish(error, code) {
      if (settled) return;

      settled = true;
      cleanup();

      if (error) reject(error);
      else resolve(code);
    }

    async function onUpdate(update) {
      if (update.connection === 'close') {
        finish(new Error('WhatsApp connection closed before pairing.'));
        return;
      }

      if (update.connection !== 'connecting' || requested) {
        return;
      }

      requested = true;

      try {
        // Give the WhatsApp connection time to initialize.
        await sleep(2500);

        if (state.creds.registered) {
          throw new Error('This session is already registered.');
        }

        const code = await sock.requestPairingCode(phone);

        if (!code) {
          throw new Error('WhatsApp returned an empty pairing code.');
        }

        entry.status = 'waiting_for_link';

        finish(null, code);
      } catch (error) {
        finish(error);
      }
    }

    sock.ev.on('connection.update', onUpdate);
  });
}

async function connectSession(sessionId, phone, isNew = false) {
  const authDir = path.join(AUTH_ROOT, sessionId);

  await fs.mkdir(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  await fs.writeFile(
    path.join(authDir, 'metadata.json'),
    JSON.stringify({ phone })
  );

  const entry = {
    sock: null,
    authDir,
    phone,
    status: 'connecting',
    sent: false,
    isNew
  };

  sessions.set(sessionId, entry);

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['KATA Session Generator', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: 60_000,
    keepAliveIntervalMs: 30_000
  });

  entry.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  // Handle connection changes.
  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      entry.status = 'connected';

      // Only send the ID for a newly created session.
      if (entry.isNew && !entry.sent) {
        entry.sent = true;

        try {
          const base = PUBLIC_BASE_URL || 'KATA Session Generator';

          await sock.sendMessage(`${phone}@s.whatsapp.net`, {
            text:
              `KATA: Your WhatsApp account is linked successfully.\n\n` +
              `Your Session ID:\n${sessionId}\n\n` +
              `Use this ID as SESSION_ID in your KATA deployment.\n\n` +
              `Keep it private. Anyone who has it may be able to export your linked session.\n\n` +
              `Session service: ${base}`
          });

          entry.status = 'connected_id_sent';
        } catch (error) {
          logger.error({ err: error }, 'Could not send Session ID');

          entry.status = 'connected_id_send_failed';
        }
      }
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;

      entry.status =
        code === DisconnectReason.loggedOut
          ? 'logged_out'
          : 'disconnected';

      logger.warn(
        { code, sessionId },
        'WhatsApp connection closed'
      );
    }
  });

  // Create pairing promise only for new sessions.
  if (isNew) {
    entry.pairingCodePromise = getPairingCode(
      sock,
      state,
      phone,
      entry
    );
  }

  return entry;
}

// Health check.
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    app: 'KATA Session Generator'
  });
});

// Generate pairing code.
app.post('/api/pair', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';

  if (!rateLimit(ip)) {
    return res.status(429).json({
      error: 'Too many attempts. Wait one minute and try again.'
    });
  }

  const phone = cleanPhone(req.body?.phone);

  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({
      error: 'Enter a valid WhatsApp number with country code.'
    });
  }

  if (sessions.size >= 10) {
    return res.status(503).json({
      error: 'KATA has reached its current session limit.'
    });
  }

  const sessionId = randomToken();
  const requestId = crypto.randomBytes(18).toString('hex');
  const authDir = path.join(AUTH_ROOT, sessionId);

  let entry;

  try {
    entry = await connectSession(sessionId, phone, true);

    // Wait for the connection event and pairing-code request.
    const pairingCode = await entry.pairingCodePromise;

    requests.set(requestId, {
      sessionId,
      createdAt: Date.now()
    });

    return res.json({
      requestId,
      pairingCode,
      instructions:
        'WhatsApp → Linked Devices → Link a Device → Link with phone number instead.'
    });

  } catch (error) {
    logger.error({ err: error }, 'Pairing code request failed');

    sessions.delete(sessionId);

    if (entry?.sock) {
      try {
        entry.sock.end(new Error('Pairing request failed.'));
      } catch {}
    }

    await fs.rm(authDir, {
      recursive: true,
      force: true
    }).catch(() => {});

    return res.status(500).json({
      error: 'Could not generate a pairing code. Please try again.'
    });
  }
});

// Check pairing status.
app.get('/api/status/:requestId', (req, res) => {
  const request = requests.get(req.params.requestId);

  if (!request || Date.now() - request.createdAt > 10 * 60_000) {
    return res.status(404).json({
      error: 'Pairing request expired. Start again.'
    });
  }

  const entry = sessions.get(request.sessionId);

  if (!entry) {
    return res.status(404).json({
      error: 'Session is no longer available. Start again.'
    });
  }

  return res.json({
    status: safeStatus(entry.status)
  });
});

// Export session files.
// Treat Session IDs like passwords.
app.post('/api/session/export', async (req, res) => {
  const sessionId = String(req.body?.sessionId || '');

  if (!validSessionId(sessionId)) {
    return res.status(400).json({
      error: 'Invalid Session ID.'
    });
  }

  const entry = sessions.get(sessionId);

  if (
    !entry ||
    ![
      'connected',
      'connected_id_sent',
      'connected_id_send_failed'
    ].includes(entry.status)
  ) {
    return res.status(409).json({
      error: 'Session is not connected on this server.'
    });
  }

  try {
    const names = await fs.readdir(entry.authDir);
    const files = {};

    for (const name of names) {
      if (!name.endsWith('.json') || name === 'metadata.json') {
        continue;
      }

      const fullPath = path.join(entry.authDir, name);
      const stat = await fs.stat(fullPath);

      if (stat.isFile() && stat.size <= 2_000_000) {
        files[name] = await fs.readFile(fullPath, 'utf8');
      }
    }

    if (!Object.keys(files).length) {
      return res.status(503).json({
        error: 'Session files are not ready yet.'
      });
    }

    res.setHeader('Cache-Control', 'no-store');

    return res.json({ files });

  } catch (error) {
    logger.error({ err: error }, 'Session export failed');

    return res.status(500).json({
      error: 'Could not export this session.'
    });
  }
});

// Revoke a session.
app.post('/api/session/revoke', async (req, res) => {
  const sessionId = String(req.body?.sessionId || '');

  if (!validSessionId(sessionId)) {
    return res.status(400).json({
      error: 'Invalid Session ID.'
    });
  }

  const entry = sessions.get(sessionId);

  if (!entry) {
    return res.status(404).json({
      error: 'Session not found.'
    });
  }

  try {
    await entry.sock.logout().catch(() => {});

    sessions.delete(sessionId);

    await fs.rm(entry.authDir, {
      recursive: true,
      force: true
    });

    for (const [id, request] of requests) {
      if (request.sessionId === sessionId) {
        requests.delete(id);
      }
    }

    return res.json({ ok: true });

  } catch (error) {
    logger.error({ err: error }, 'Session revocation failed');

    return res.status(500).json({
      error: 'Could not revoke this session.'
    });
  }
});

// Restore sessions after restart.
// Requires persistent storage.
async function restoreSessions() {
  await fs.mkdir(AUTH_ROOT, { recursive: true });

  const dirs = await fs.readdir(AUTH_ROOT, {
    withFileTypes: true
  });

  for (const dir of dirs) {
    if (!dir.isDirectory() || !dir.name.startsWith('KATA-')) {
      continue;
    }

    const authDir = path.join(AUTH_ROOT, dir.name);

    try {
      await fs.access(path.join(authDir, 'creds.json'));

      let phone = '';

      try {
        const metadata = JSON.parse(
          await fs.readFile(
            path.join(authDir, 'metadata.json'),
            'utf8'
          )
        );

        phone = metadata.phone || '';
      } catch {}

      await connectSession(dir.name, phone, false);

    } catch (error) {
      logger.warn(
        { err: error, sessionId: dir.name },
        'Skipping incomplete saved session'
      );
    }
  }
}

// Start server.
app.listen(PORT, '0.0.0.0', async () => {
  console.log(`KATA Session Generator listening on port ${PORT}`);

  try {
    await restoreSessions();
  } catch (error) {
    logger.error({ err: error }, 'Could not restore saved sessions');
  }
});
