const express = require('express');
const crypto = require('crypto');
const { execFile, exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');

// ── env ──────────────────────────────────────────────────────────────────────
const PORT            = process.env.PORT            || 9091;
const WEBHOOK_SECRET  = process.env.WEBHOOK_SECRET  || '';
const TELEGRAM_BOT    = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT   = process.env.TELEGRAM_CHAT_ID   || '';
const DEPLOY_SCRIPTS  = process.env.DEPLOY_SCRIPTS_DIR || '/home/jlucivero/forge-agent/deploy';

// ── repo → deploy script map ──────────────────────────────────────────────────
// Keys are "owner/repo" (case-insensitive). Values are script basenames inside
// DEPLOY_SCRIPTS_DIR, or absolute paths.
const REPO_DEPLOY_MAP = loadRepoMap();

function loadRepoMap() {
  const map = {};
  const envMap = process.env.REPO_DEPLOY_MAP || '';  // e.g. "cornbluth/forge-agent:deploy-forge.sh,cornbluth/sitesnap:deploy-sitesnap.sh"
  if (envMap) {
    for (const pair of envMap.split(',')) {
      const [repo, script] = pair.split(':');
      map[repo.trim().toLowerCase()] = script.trim();
    }
  }
  // Also auto-discover scripts in DEPLOY_SCRIPTS_DIR:  deploy-<repo-slug>.sh
  if (fs.existsSync(DEPLOY_SCRIPTS_DIR)) {
    for (const f of fs.readdirSync(DEPLOY_SCRIPTS_DIR)) {
      if (!f.endsWith('.sh')) continue;
      const repoSlug = f.replace(/^deploy-/, '').replace(/-/g, '/').replace(/\.sh$/, '');
      if (!map[repoSlug.toLowerCase()]) {
        map[repoSlug.toLowerCase()] = path.join(DEPLOY_SCRIPTS_DIR, f);
      }
    }
  }
  return map;
}

// ── helpers ───────────────────────────────────────────────────────────────────

function verifySignature(req) {
  const sig = req.headers['x-hub-signature-256'] || '';
  if (!sig) return false;
  const hmac = crypto.createHmac('sha256', WEBHOOK_SECRET);
  // Express raw body is available because we use verify callback
  const digest = 'sha256=' + hmac.update(req.rawBody).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(digest));
}

function telegramSend(text) {
  if (!TELEGRAM_BOT || !TELEGRAM_CHAT) {
    console.log('[telegram] not configured, skipping:', text.substring(0, 80));
    return Promise.resolve();
  }
  const body = JSON.stringify({ chat_id: TELEGRAM_CHAT, text, parse_mode: 'HTML' });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_BOT}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function runDeploy(scriptPath, repoFullName) {
  return new Promise((resolve) => {
    const resolved = path.resolve(scriptPath);
    if (!fs.existsSync(resolved)) {
      console.error('[deploy] script not found:', resolved);
      resolve({ ok: false, stderr: 'script not found: ' + resolved });
      return;
    }
    console.log('[deploy] running:', resolved);
    exec(`bash "${resolved}"`, { timeout: 300_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout, stderr, code: err && err.code });
    });
  });
}

// ── express ──────────────────────────────────────────────────────────────────

const app = express();

// Capture raw body for signature verification
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); },
}));

// Health
app.get('/', (_req, res) => res.status(200).json({ status: 'ok', service: 'forge-agent' }));

// Webhook endpoint
app.post('/webhook', async (req, res) => {
  // 1. Verify signature
  if (!WEBHOOK_SECRET) {
    console.warn('[webhook] WEBHOOK_SECRET not set — rejecting');
    return res.status(500).json({ error: 'webhook secret not configured' });
  }
  if (!verifySignature(req)) {
    console.warn('[webhook] invalid signature');
    return res.status(401).json({ error: 'invalid signature' });
  }

  // 2. Only handle push events
  const event = req.headers['x-github-event'];
  if (event !== 'push') {
    return res.status(200).json({ ok: true, ignored: event });
  }

  const payload = req.body;
  const repoFull = (payload.repository && payload.repository.full_name || '').toLowerCase();
  const branch = (payload.ref || '').replace('refs/heads/', '');
  const pusher = payload.pusher && payload.pusher.name || 'unknown';
  const headCommit = payload.head_commit;
  const commitMsg = headCommit && headCommit.message ? headCommit.message.split('\n')[0] : '(no message)';
  const commitSha = headCommit && headCommit.id ? headCommit.id.substring(0, 7) : '???????';

  console.log(`[webhook] push to ${repoFull}@${branch} by ${pusher} (${commitSha}: ${commitMsg})`);

  // 3. Find deploy script
  const script = REPO_DEPLOY_MAP[repoFull];
  if (!script) {
    console.log(`[webhook] no deploy script mapped for ${repoFull}`);
    return res.status(200).json({ ok: true, skipped: 'no deploy map for ' + repoFull });
  }

  // 4. Run deploy asynchronously (respond immediately to GitHub)
  res.status(202).json({ ok: true, deploying: repoFull, branch });

  const result = await runDeploy(script, repoFull);

  // 5. Telegram notification
  const icon = result.ok ? '✅' : '❌';
  const msg = `<b>${icon} Deploy ${result.ok ? 'OK' : 'FAILED'}</b>\n` +
    `<code>${repoFull}</code>@<code>${branch}</code>\n` +
    `Commit: <code>${commitSha}</code> ${commitMsg}\n` +
    `By: ${pusher}\n` +
    (result.ok
      ? `Exit: 0`
      : `Exit: ${result.code}\n<pre>${(result.stderr || '').substring(0, 500)}</pre>`);

  try {
    await telegramSend(msg);
  } catch (e) {
    console.error('[telegram] send failed:', e.message);
  }

  console.log(`[deploy] ${repoFull}: ${result.ok ? 'success' : 'failed'}`);
});

// ── start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Forge webhook server running on port ${PORT}`);
  console.log(`Deploy scripts dir: ${DEPLOY_SCRIPTS_DIR}`);
  console.log(`Mapped repos: ${Object.keys(REPO_DEPLOY_MAP).join(', ') || '(none)'}`);
});
