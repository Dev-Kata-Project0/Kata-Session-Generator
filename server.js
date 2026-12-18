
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

const logger = pino({ level: 'silent' });

const sessions = new Map();
const requests = new Map();
const ipHits = new Map();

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
  const hits = (ipHits.get(ip) || []).filter(t => now - t < 60000);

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
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000
  });

  entry.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      entry.status = 'connected';

      if (entry.isNew && !entry.sent) {
        entry.sent = true;

        try {
          await sock.sendMessage(`${phone}@s.whatsapp.net`, {
            text:
              `KATA: Your WhatsApp account is linked successfully.\n\n` +
              `Your Session ID:\n${sessionId}\n\n` +
              `Keep this ID private.`
          });

          entry.status = 'connected_id_sent';
        } catch (error) {
          console.error('SESSION MESSAGE ERROR:', error);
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

      console.error('WHATSAPP CONNECTION CLOSED:', {
        code,
        error: lastDisconnect?.error?.message
      });
    }
  });

  return entry;
}

// Health check
app.get('/health', (_req, res) => {
  res.json({ ok: true, app: 'KATA Session Generator' });
});

// Pairing code
app.post('/api/pair', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';

  if (!rateLimit(ip)) {
    return res.status(429).json({
      error: 'Too many attempts. Wait one minute.'
    });
  }

  const phone = cleanPhone(req.body?.phone);

  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({
      error: 'Enter a valid number with country code.'
    });
  }

  if (sessions.size >= 10) {
    return res.status(503).json({
      error: 'KATA session limit reached.'
    });
  }

  const sessionId = randomToken();
  const requestId = crypto.randomBytes(18).toString('hex');
  const authDir = path.join(AUTH_ROOT, sessionId);

  let entry;

  try {
    entry = await connectSession(sessionId, phone, true);

    const pairingCode = await new Promise((resolve, reject) => {
      let requested = false;
      let settled = false;

      const timeout = setTimeout(() => {
        finish(new Error('Pairing code timed out after 45 seconds.'));
      }, 45000);

      function finish(error, code) {
        if (settled) return;

        settled = true;
        clearTimeout(timeout);
        sock.ev.off('connection.update', onUpdate);

        if (error) reject(error);
        else resolve(code);
      }

      const sock = entry.sock;

      async function onUpdate(update) {
        if (update.connection === 'close') {
          finish(new Error('WhatsApp disconnected before pairing code generation.'));
          return;
        }

        if (update.connection === 'open') {
          finish(new Error('WhatsApp connected without requiring a new pairing code.'));
          return;
        }

        if (update.connection !== 'connecting' || requested) return;

        requested = true;

        try {
          await new Promise(r => setTimeout(r, 3000));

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
    console.error('\n========== KATA PAIRING ERROR ==========');
    console.error(error);
    console.error(error?.stack);
    console.error('========================================\n');

    sessions.delete(sessionId);

    if (entry?.sock) {
      try {
        entry.sock.end(new Error('Pairing failed.'));
      } catch {}
    }

    await fs.rm(authDir, {
      recursive: true,
      force: true
    }).catch(() => {});

    return res.status(500).json({
      error: error?.message || 'Pairing code generation failed.'
    });
  }
});

// Pairing status
app.get('/api/status/:requestId', (req, res) => {
  const request = requests.get(req.params.requestId);

  if (!request || Date.now() - request.createdAt > 600000) {
    return res.status(404).json({
      error: 'Pairing request expired.'
    });
  }

  const entry = sessions.get(request.sessionId);

  if (!entry) {
    return res.status(404).json({
      error: 'Session unavailable.'
    });
  }

  return res.json({
    status: safeStatus(entry.status)
  });
});

// Export session
app.post('/api/session/export', async (req, res) => {
  const sessionId = String(req.body?.sessionId || '');

  if (!validSessionId(sessionId)) {
    return res.status(400).json({ error: 'Invalid Session ID.' });
  }

  const entry = sessions.get(sessionId);

  if (
    !entry ||
    !['connected', 'connected_id_sent', 'connected_id_send_failed']
      .includes(entry.status)
  ) {
    return res.status(409).json({
      error: 'Session is not connected.'
    });
  }

  try {
    const names = await fs.readdir(entry.authDir);
    const files = {};

    for (const name of names) {
      if (!name.endsWith('.json') || name === 'metadata.json') continue;

      const fullPath = path.join(entry.authDir, name);
      const stat = await fs.stat(fullPath);

      if (stat.isFile() && stat.size <= 2000000) {
        files[name] = await fs.readFile(fullPath, 'utf8');
      }
    }

    if (!Object.keys(files).length) {
      return res.status(503).json({
        error: 'Session files are not ready.'
      });
    }

    res.setHeader('Cache-Control', 'no-store');

    return res.json({ files });

  } catch (error) {
    console.error('EXPORT ERROR:', error);

    return res.status(500).json({
      error: 'Session export failed.'
    });
  }
});

// Revoke session
app.post('/api/session/revoke', async (req, res) => {
  const sessionId = String(req.body?.sessionId || '');

  if (!validSessionId(sessionId)) {
    return res.status(400).json({ error: 'Invalid Session ID.' });
  }

  const entry = sessions.get(sessionId);

  if (!entry) {
    return res.status(404).json({ error: 'Session not found.' });
  }

  try {
    await entry.sock.logout().catch(() => {});

    sessions.delete(sessionId);

    await fs.rm(entry.authDir, {
      recursive: true,
      force: true
    });

    for (const [id, request] of requests) {
      if (request.sessionId === sessionId) requests.delete(id);
    }

    return res.json({ ok: true });

  } catch (error) {
    console.error('REVOKE ERROR:', error);

    return res.status(500).json({
      error: 'Could not revoke session.'
    });
  }
});

// Restore sessions
async function restoreSessions() {
  await fs.mkdir(AUTH_ROOT, { recursive: true });

  const dirs = await fs.readdir(AUTH_ROOT, {
    withFileTypes: true
  });

  for (const dir of dirs) {
    if (!dir.isDirectory() || !dir.name.startsWith('KATA-')) continue;

    const authDir = path.join(AUTH_ROOT, dir.name);

    try {
      await fs.access(path.join(authDir, 'creds.json'));

      let phone = '';

      try {
        const metadata = JSON.parse(
          await fs.readFile(path.join(authDir, 'metadata.json'), 'utf8')
        );

        phone = metadata.phone || '';
      } catch {}

      await connectSession(dir.name, phone, false);

    } catch (error) {
      console.error('RESTORE ERROR:', error);
    }
  }
}

// Start server
app.listen(PORT, '0.0.0.0', async () => {
  console.log(`KATA Session Generator running on port ${PORT}`);

  try {
    await restoreSessions();
  } catch (error) {
    console.error('STARTUP ERROR:', error);
  }
});
