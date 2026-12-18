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
const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

const sessions = new Map();       // session token -> live session
const requests = new Map();       // short-lived browser request id -> session token/status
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
function rateLimit(ip) {
  const now = Date.now();
  const hits = (ipHits.get(ip) || []).filter(t => now - t < 60_000);
  if (hits.length >= 4) return false;
  hits.push(now);
  ipHits.set(ip, hits);
  return true;
}
function safeStatus(status) {
  return ['waiting_for_link', 'connected', 'connected_id_sent',
    'connected_id_send_failed', 'disconnected', 'logged_out', 'error']
    .includes(status) ? status : 'connecting';
}

async function connectSession(sessionId, phone, isNew = false) {
  const authDir = path.join(AUTH_ROOT, sessionId);
  await fs.mkdir(authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  await fs.writeFile(path.join(authDir, 'metadata.json'), JSON.stringify({ phone }));
  const entry = {
    sock: null, authDir, phone, status: 'connecting',
    sent: false, requestCode: isNew
  };
  sessions.set(sessionId, entry);

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['KATA Session Generator', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false
  });
  entry.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      entry.status = 'connected';
      if (!entry.sent) {
        entry.sent = true;
        try {
          const base = PUBLIC_BASE_URL || 'the KATA Session Generator server';
          await sock.sendMessage(`${phone}@s.whatsapp.net`, {
            text:
              `KATA: Your WhatsApp account is linked successfully.\n\n` +
              `Your Session ID:\n${sessionId}\n\n` +
              `Use this ID in your KATA deployment as SESSION_ID. ` +
              `Keep it private. Anyone who has it may be able to export your linked session.\n\n` +
              `Session service: ${base}`
          });
          entry.status = 'connected_id_sent';
        } catch (err) {
          logger.error({ err }, 'Could not send Session ID to linked number');
          entry.status = 'connected_id_send_failed';
        }
      }
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      entry.status = code === DisconnectReason.loggedOut ? 'logged_out' : 'disconnected';
      if (code !== DisconnectReason.loggedOut) {
        // Baileys can reconnect on its own for transient disconnects.
        logger.warn({ code, sessionId }, 'WhatsApp connection closed');
      }
    }
  });

  return entry;
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, app: 'KATA Session Generator' });
});

app.post('/api/pair', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!rateLimit(ip)) {
    return res.status(429).json({ error: 'Too many attempts. Wait one minute and try again.' });
  }

  const phone = cleanPhone(req.body?.phone);
  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with country code, digits only.' });
  }
  if (sessions.size >= 10) {
    return res.status(503).json({ error: 'KATA is at its current session limit. Try again later.' });
  }

  const sessionId = randomToken();
  const requestId = crypto.randomBytes(18).toString('hex');
  const authDir = path.join(AUTH_ROOT, sessionId);

  try {
    const entry = await connectSession(sessionId, phone, true);
    const code = await entry.sock.requestPairingCode(phone);
    entry.status = 'waiting_for_link';
    requests.set(requestId, { sessionId, createdAt: Date.now() });
    return res.json({
      requestId,
      pairingCode: code,
      instructions: 'WhatsApp → Linked Devices → Link a Device → Link with phone number instead.'
    });
  } catch (err) {
    logger.error({ err }, 'Pairing code request failed');
    sessions.delete(sessionId);
    await fs.rm(authDir, { recursive: true, force: true }).catch(() => {});
    return res.status(500).json({ error: 'Could not generate a pairing code. Check the number and try again.' });
  }
});

app.get('/api/status/:requestId', (req, res) => {
  const request = requests.get(req.params.requestId);
  if (!request || Date.now() - request.createdAt > 10 * 60_000) {
    return res.status(404).json({ error: 'Pairing request expired. Start again.' });
  }
  const entry = sessions.get(request.sessionId);
  if (!entry) return res.status(404).json({ error: 'Session is no longer available. Start again.' });
  res.json({ status: safeStatus(entry.status) });
});

// The Session ID is a bearer secret. This endpoint returns the linked account's
// Baileys auth files to the person presenting that secret over HTTPS.
app.post('/api/session/export', async (req, res) => {
  const sessionId = String(req.body?.sessionId || '');
  if (!/^KATA-[A-Za-z0-9_-]{40,60}$/.test(sessionId)) {
    return res.status(400).json({ error: 'Invalid Session ID.' });
  }
  const entry = sessions.get(sessionId);
  if (!entry || !['connected', 'connected_id_sent', 'connected_id_send_failed'].includes(entry.status)) {
    return res.status(409).json({ error: 'Session is not connected on this server.' });
  }
  try {
    const names = await fs.readdir(entry.authDir);
    const files = {};
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'metadata.json') continue;
      const full = path.join(entry.authDir, name);
      const stat = await fs.stat(full);
      if (stat.isFile() && stat.size <= 2_000_000) {
        files[name] = await fs.readFile(full, 'utf8');
      }
    }
    if (!Object.keys(files).length) {
      return res.status(503).json({ error: 'Session files are not ready yet. Try again shortly.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ files });
  } catch (err) {
    logger.error({ err }, 'Session export failed');
    return res.status(500).json({ error: 'Could not export this session.' });
  }
});

app.post('/api/session/revoke', async (req, res) => {
  const sessionId = String(req.body?.sessionId || '');
  const entry = sessions.get(sessionId);
  if (!entry) return res.status(404).json({ error: 'Session not found.' });
  try {
    await entry.sock.logout().catch(() => {});
    sessions.delete(sessionId);
    await fs.rm(entry.authDir, { recursive: true, force: true });
    for (const [id, request] of requests) {
      if (request.sessionId === sessionId) requests.delete(id);
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Could not revoke this session.' });
  }
});

// Restore saved sessions after a normal process restart (requires persistent disk).
async function restoreSessions() {
  await fs.mkdir(AUTH_ROOT, { recursive: true });
  const dirs = await fs.readdir(AUTH_ROOT, { withFileTypes: true });
  for (const dir of dirs) {
    if (!dir.isDirectory() || !dir.name.startsWith('KATA-')) continue;
    const authDir = path.join(AUTH_ROOT, dir.name);
    try {
      const credsPath = path.join(authDir, 'creds.json');
      await fs.access(credsPath);
      const metadataPath = path.join(authDir, 'metadata.json');
      let phone = '';
      try {
        phone = JSON.parse(await fs.readFile(metadataPath, 'utf8')).phone || '';
      } catch {}
      await connectSession(dir.name, phone, false);
    } catch (err) {
      logger.warn({ err, sessionId: dir.name }, 'Skipping incomplete saved session');
    }
  }
}

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`KATA Session Generator listening on ${PORT}`);
  await restoreSessions();
});
