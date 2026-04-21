const path = require('path');
const { appendFile, mkdir, stat, truncate } = require('fs/promises');
const { isProduction } = require('./config/env');
const { MAX_IMAGE_UPLOAD_MB } = require('./lib/upload-limits');

// Lazy-loaded audit helper (avoids circular deps at module load time)
let _audit;
function getAudit() {
  if (!_audit) {
    try { _audit = require('./lib/audit'); } catch { _audit = { audit() {}, auditCtx() { return {}; } }; }
  }
  return _audit;
}

// Maximum error log size in bytes (50 MB) — auto-truncated to prevent disk fill
const MAX_LOG_SIZE = 50 * 1024 * 1024;

// ═══════════════════════════════════════════════════════════════════
// SLACK WEBHOOK — shared helper with throttle + 1 retry
// ═══════════════════════════════════════════════════════════════════

let _slackLastSentAt = 0;
const SLACK_MIN_INTERVAL_MS = 1000; // max 1 Slack request per second (global throttle)
const SLACK_TIMEOUT_MS = 3000;
const SLACK_RETRY_DELAY_MS = 3000;

/**
 * Post a payload to Slack. Fire-and-forget with 1 async retry.
 * Global throttle: max 1 request/sec to prevent burst-hammering Slack.
 * @param {object} payload — Slack message payload ({ text } or { blocks })
 */
function postToSlack(payload) {
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) return;

  const now = Date.now();
  if (now - _slackLastSentAt < SLACK_MIN_INTERVAL_MS) return; // throttle
  _slackLastSentAt = now;

  const body = JSON.stringify(payload);
  const opts = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(SLACK_TIMEOUT_MS)
  };

  fetch(url, opts).then(res => {
    if (!res.ok) throw new Error(`Slack ${res.status}`);
  }).catch(() => {
    // 1 retry after 3s
    setTimeout(() => {
      fetch(url, { ...opts, signal: AbortSignal.timeout(SLACK_TIMEOUT_MS) }).catch(() => {});
    }, SLACK_RETRY_DELAY_MS);
  });
}

/** Strip potential PII (emails, phone numbers) from error messages */
function sanitizeMessage(msg) {
  return msg
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[email]')
    .replace(/(\+?\d[\d\s\-()]{7,}\d)/g, '[phone]');
}

async function logError(err) {
  try {
    const logDir = path.join(__dirname, '../../../data/logs');
    await mkdir(logDir, { recursive: true });
    const logPath = path.join(logDir, 'error.log');
    await appendFile(logPath, `[${new Date().toISOString()}] ${err.stack}\n\n`);

    // Auto-rotate: if log exceeds MAX_LOG_SIZE, truncate to keep recent entries
    try {
      const s = await stat(logPath);
      if (s.size > MAX_LOG_SIZE) {
        await truncate(logPath, 0);
        await appendFile(logPath, `[${new Date().toISOString()}] Log rotated — previous entries cleared (exceeded ${MAX_LOG_SIZE / 1024 / 1024}MB)\n\n`);
      }
    } catch { /* stat/truncate failure is non-critical */ }
  } catch (e) {
    console.error('Failed to write to error log:', e);
  }
}

/**
 * Send a lightweight alert for server errors (5xx).
 * Channels: Slack (Block Kit), Telegram, generic webhook — all best-effort.
 *
 * Env vars (all optional — alerting is best-effort, never blocks responses):
 *   SLACK_WEBHOOK_URL       — Slack incoming webhook (primary)
 *   ALERT_TELEGRAM_BOT_TOKEN — Telegram bot token
 *   ALERT_TELEGRAM_CHAT_ID  — Telegram chat/group ID
 *   ALERT_WEBHOOK_URL       — Generic POST webhook (Discord, PagerDuty, etc.)
 */
const _alertCooldown = new Map(); // route → lastAlertTs (debounce per route)
const ALERT_COOLDOWN_MS = 60_000; // max 1 alert per route per 60 seconds

async function sendErrorAlert(error, request) {
  try {
    const slackUrl = process.env.SLACK_WEBHOOK_URL;
    const telegramToken = process.env.ALERT_TELEGRAM_BOT_TOKEN;
    const telegramChatId = process.env.ALERT_TELEGRAM_CHAT_ID;
    const webhookUrl = process.env.ALERT_WEBHOOK_URL;

    if (!slackUrl && !telegramToken && !webhookUrl) return; // alerting not configured

    // Debounce: don't spam alerts for the same route
    const routeKey = `${request.method}:${request.routeOptions?.url || request.url}`;
    const lastAlert = _alertCooldown.get(routeKey) || 0;
    if (Date.now() - lastAlert < ALERT_COOLDOWN_MS) return;
    _alertCooldown.set(routeKey, Date.now());

    const timestamp = new Date().toISOString();
    const statusCode = error.statusCode || 500;
    const env = process.env.NODE_ENV || 'unknown';
    const rawMsg = (error.message || 'Unknown error').slice(0, 200);
    const errMsg = sanitizeMessage(rawMsg).replace(/[_*`\[\]]/g, '\\$&');
    const orgId = request.user?.orgId || 'N/A';

    // Telegram / generic webhook message (Markdown)
    const message = [
      `🚨 *Server Error ${statusCode}*`,
      `Env: \`${env}\``,
      `Route: \`${request.method} ${request.url}\``,
      `Error: ${errMsg}`,
      `Request ID: \`${request.id}\``,
      `Time: ${timestamp}`,
      `Org: ${orgId}`
    ].join('\n');

    // Slack — Block Kit format
    if (slackUrl) {
      postToSlack({
        text: `🚨 Server Error ${statusCode} — ${request.method} ${request.url}`,
        blocks: [
          {
            type: 'header',
            text: { type: 'plain_text', text: `🚨 Server Error ${statusCode}`, emoji: true }
          },
          {
            type: 'section',
            fields: [
              { type: 'mrkdwn', text: `*Route:*\n\`${request.method} ${request.url}\`` },
              { type: 'mrkdwn', text: `*Env:*\n\`${env}\`` },
              { type: 'mrkdwn', text: `*Request ID:*\n\`${request.id}\`` },
              { type: 'mrkdwn', text: `*Org:*\n${orgId}` }
            ]
          },
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `*Error:*\n${sanitizeMessage(rawMsg)}` }
          },
          {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: `${timestamp}` }]
          }
        ]
      });
    }

    // Telegram notification
    if (telegramToken && telegramChatId) {
      const telegramUrl = `https://api.telegram.org/bot${telegramToken}/sendMessage`;
      fetch(telegramUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: telegramChatId, text: message, parse_mode: 'Markdown' }),
        signal: AbortSignal.timeout(5000)
      }).catch(() => {}); // fire-and-forget
    }

    // Generic webhook (Discord, PagerDuty, etc.)
    if (webhookUrl) {
      fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: message, error: sanitizeMessage(rawMsg), route: request.url, requestId: request.id, timestamp }),
        signal: AbortSignal.timeout(5000)
      }).catch(() => {}); // fire-and-forget
    }
  } catch { /* alerting must never break the app */ }
}

function validateImageBuffer(buffer, mimetype) {
  const signatures = {
    'image/jpeg': [0xFF, 0xD8, 0xFF],
    'image/png': [0x89, 0x50, 0x4E, 0x47],
    'image/webp': [0x52, 0x49, 0x46, 0x46]
  };

  const sig = signatures[mimetype];
  if (!sig) return false;
  return sig.every((byte, i) => buffer[i] === byte);
}

function registerErrorHandlers(fastify) {
  fastify.setErrorHandler(async (error, request, reply) => {
    fastify.log.error(error);
    await logError(error);

    // Fire-and-forget audit log for every API error
    const { audit, auditCtx } = getAudit();
    audit({ ...auditCtx(request), action: 'api_error', newValue: { url: request.url, method: request.method, error: error.message || String(error), code: error.code || error.statusCode, statusCode: reply.statusCode } });

    if (error.code === 'FST_REQ_FILE_TOO_LARGE' || error.code === 'FST_FILES_LIMIT' || error.code === 'FST_PARTS_LIMIT') {
      return reply.status(413).send({
        error: 'Uploaded file is too large',
        message: 'Please upload an image up to ' + MAX_IMAGE_UPLOAD_MB + 'MB'
      });
    }

    if (error.statusCode === 429) {
      const raw = reply.getHeader('retry-after') || error.retryAfter || '60';
      const retryAfter = parseInt(String(raw)) || 60;
      return reply.status(429).send({
        error: 'Too many requests',
        retryAfter,
        message: `Rate limit exceeded. Retry after ${retryAfter} seconds`
      });
    }

    if (error.name === 'ZodError') {
      return reply.status(400).send({
        error: 'Validation failed',
        details: error.errors.map(e => `${e.path.join('.')}: ${e.message}`)
      });
    }

    if (error.code === 'P2002') {
      return reply.status(409).send({
        error: 'Duplicate entry',
        message: 'A record with this value already exists'
      });
    }

    if (error.code?.startsWith('P')) {
      sendErrorAlert(error, request); // non-blocking alert
      return reply.status(500).send({
        error: 'Database error',
        message: isProduction ? 'Internal server error' : error.message
      });
    }

    const statusCode = error.statusCode || 500;
    if (statusCode >= 500) {
      sendErrorAlert(error, request); // non-blocking alert
    }

    reply.status(statusCode).send({
      error: 'Internal server error',
      message: isProduction ? 'Something went wrong' : error.message
    });
  });

  const fsp = require('fs').promises;
  const path = require('path');
  const publicDir = path.join(__dirname, '..', 'public');

  fastify.setNotFoundHandler(async (request, reply) => {
    // Clean URL support: /admin-login → /admin-login.html
    if (request.method === 'GET') {
      const cleanPath = request.url.split('?')[0].replace(/^\//, '');

      // /scan/CODE → serve scan.html (smart QR landing page)
      if (cleanPath.startsWith('scan/')) {
        return reply.sendFile('scan.html');
      }

      try {
        if (cleanPath && !cleanPath.includes('.')) {
          await fsp.access(path.join(publicDir, cleanPath + '.html'));
          return reply.sendFile(cleanPath + '.html');
        }
      } catch (_) { /* file doesn't exist, fall through to 404 */ }
    }
    reply.status(404).send({ error: 'Not found', message: `Route ${request.method} ${request.url} not found` });
  });
}

module.exports = { logError, postToSlack, validateImageBuffer, registerErrorHandlers };
