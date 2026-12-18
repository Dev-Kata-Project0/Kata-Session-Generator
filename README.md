# KATA Session Generator

A minimal Node.js + Baileys website that generates WhatsApp pairing codes, detects when the account is linked, and sends a private KATA Session ID to that WhatsApp number.

## What it does

1. A user opens the website and enters their WhatsApp number with country code.
2. KATA requests a WhatsApp pairing code.
3. The user links their own account in WhatsApp → Linked Devices → Link with phone number instead.
4. KATA detects the connected account and sends the Session ID to that number's own WhatsApp DM.
5. The Session ID can be used by a deployment app to retrieve that account's Baileys auth files from KATA.

The Session ID is a bearer secret. Anyone who obtains it can export the linked session. Keep it private. The export endpoint uses HTTPS when deployed behind Render.

## Run locally

Requires Node.js 20 or newer.

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Deploy on Render

Create a **Web Service** from the GitHub repository.

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/health`

Environment variables:
- `PUBLIC_BASE_URL` = your deployed Render URL, e.g. `https://your-service.onrender.com`
- `AUTH_DIR` = `./auth` by default; use `/var/data/auth` only if your service has a persistent disk mounted at `/var/data`.

Do not add your WhatsApp auth folder to GitHub.

## Use the Session ID in a deployment

The deployment app must include `session-client.js`. In the deployment service's environment variables, set:

- `KATA_SESSION_URL` = the KATA Session Generator URL
- `SESSION_ID` = the Session ID received in your WhatsApp DM

Then call the helper before starting Baileys:

```js
import { restoreKataSession } from './session-client.js';
import { useMultiFileAuthState } from '@whiskeysockets/baileys';

await restoreKataSession('./auth');
const { state, saveCreds } = await useMultiFileAuthState('./auth');
// Pass state to makeWASocket(...) and register saveCreds on creds.update.
```

The helper downloads the auth files over HTTPS and writes them to the local auth folder. Do not log `SESSION_ID`, expose it in frontend code, or commit it to GitHub. If a Session ID is exposed, revoke the linked device in WhatsApp and remove the corresponding session directory from the KATA server.

## API

- `GET /health` — health check.
- `POST /api/pair` with `{ "phone": "27821234567" }` — returns a short-lived browser `requestId` and pairing code. It does not return the Session ID to the browser.
- `GET /api/status/:requestId` — reports pairing progress.
- `POST /api/session/export` with `{ "sessionId": "KATA-..." }` — returns the Baileys auth files for the deployment helper.
- `POST /api/session/revoke` with `{ "sessionId": "KATA-..." }` — logs out and deletes that saved session.

## Hosting limitations

Render Free services can sleep and have no persistent disk. That means this service may disconnect, and locally stored session files may be lost after a restart or spin-down. The project does not add a database or pretend that Free hosting is reliable 24/7. Persistent session storage requires a host/disk that retains files.

## Important

Baileys is an unofficial WhatsApp Web integration, not an official WhatsApp API. Review WhatsApp's terms and risks before using it. Only link accounts you own or have explicit permission to manage. Never collect someone else's pairing code or Session ID.
