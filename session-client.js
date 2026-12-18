// Use this in the bot you deploy with SESSION_ID.
// Set KATA_SESSION_URL to your KATA Session Generator URL.
// The SESSION_ID is a private bearer secret. Never print it or commit it.
import fs from 'node:fs/promises';
import path from 'node:path';

export async function restoreKataSession(authDir = './auth') {
  const base = process.env.KATA_SESSION_URL?.replace(/\/+$/, '');
  const sessionId = process.env.SESSION_ID;
  if (!base || !sessionId) {
    throw new Error('Set KATA_SESSION_URL and SESSION_ID environment variables.');
  }

  const response = await fetch(`${base}/api/session/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId })
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `KATA session export failed (${response.status}).`);
  }

  const { files } = await response.json();
  await fs.mkdir(authDir, { recursive: true });
  for (const [name, contents] of Object.entries(files || {})) {
    if (!/^[a-zA-Z0-9_.-]+\.json$/.test(name)) continue;
    await fs.writeFile(path.join(authDir, name), contents, { mode: 0o600 });
  }
  return authDir;
}
