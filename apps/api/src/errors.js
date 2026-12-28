const path = require('path');
const { appendFile, mkdir, stat, rename, access } = require('fs/promises');
const { constants: fsConstants } = require('fs');
const { isProduction } = require('./config/env');
const { MAX_IMAGE_UPLOAD_MB } = require('./lib/upload-limits');
const {
  safeRequestTarget,
  safeErrorMessage,
  safeStackFrames,
  sanitizeText,
  redactSecrets,
  isClientAbort
} = require('./lib/redact');

// Lazy-loaded audit helper (avoids circular deps at module load time)
let _audit;
function getAudit() {
  if (!_audit) {
    try { _audit = require('./lib/audit'); } catch { _audit = { audit() {}, auditCtx() { return {}; } }; }
  }
  return _audit;
}

// Error log rotates to error.log.1 above this size (one previous file kept,
// so disk use stays under ~2x this), instead of truncating everything.
const MAX_LOG_SIZE = parseInt(process.env.ERROR_LOG_MAX_BYTES, 10) || 25 * 1024 * 1024;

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

/** Strip credentials and potential PII (emails, phone numbers) from error messages */
function sanitizeMessage(msg) {
  return sanitizeText(String(msg));
}

function errorLogDir() {
  return process.env.ERROR_LOG_DIR || path.join(__dirname, '../../../data/logs');
}

// A broken log destination (e.g. a root-owned volume) used to print a full
// stack trace for every error. Report the first failure, then at most once
// per window with a count, so the problem stays visible without the noise.
const LOG_FAILURE_REPORT_MS = 10 * 60 * 1000;
let _logFailure = { lastReportAt: 0, suppressed: 0 };

function reportLogFailure(e, logPath) {
  const now = Date.now();
  if (now - _logFailure.lastReportAt < LOG_FAILURE_REPORT_MS) {
    _logFailure.suppressed++;
    return;
  }
  const suppressed = _logFailure.suppressed;
  _logFailure = { lastReportAt: now, suppressed: 0 };
  console.error(`Failed to write to error log ${logPath}: ${e.code || e.message}` +
    (suppressed ? ` (${suppressed} more failures in the last 10 minutes)` : '') +
    '. Errors are still written to stdout.');
}

async function logError(err) {
  const logPath = path.join(errorLogDir(), 'error.log');
  try {
    await mkdir(path.dirname(logPath), { recursive: true });
    const text = err && typeof err.stack === 'string' ? err.stack : String(err && err.message !== undefined ? err.message : err);
    await appendFile(logPath, `[${new Date().toISOString()}] ${redactSecrets(text)}\n\n`);

    try {
      const s = await stat(logPath);
      if (s.size > MAX_LOG_SIZE) await rename(logPath, `${logPath}.1`);
    } catch { /* rotation failure is non-critical; retried on the next write */ }
  } catch (e) {
    reportLogFailure(e, logPath);
  }
}

/** Log once at startup whether the error log can be written. */
async function checkErrorLog(logger) {
  const dir = errorLogDir();
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, fsConstants.W_OK);
    logger.info(`error log: writing to ${path.join(dir, 'error.log')}`);
    return true;
  } catch (e) {
    logger.warn(`error log: ${dir} is not writable (${e.code || e.message}); errors are written to stdout only`);
    return false;
  }
}

/** HTTP status the error handler responds with (mirrors the branches below). */
function responseStatus(error) {
  if (error.code === 'FST_REQ_FILE_TOO_LARGE' || error.code === 'FST_FILES_LIMIT' || error.code === 'FST_PARTS_LIMIT') return 413;
  if (error.statusCode === 429) return 429;
  if (error.name === 'ZodError') return 400;
  if (error.code === 'P2002') return 409;
  if (error.code === 'P2028') return 503;
  if (typeof error.code === 'string' && error.code.startsWith('P')) return 500;
  return error.statusCode || 500;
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

    // Route template / path only: request.url can carry credentials (?token=).
    const target = safeRequestTarget(request);

    // Debounce: don't spam alerts for the same route
    const routeKey = `${request.method}:${target}`;
    const lastAlert = _alertCooldown.get(routeKey) || 0;
    if (Date.now() - lastAlert < ALERT_COOLDOWN_MS) return;
    _alertCooldown.set(routeKey, Date.now());

    const timestamp = new Date().toISOString();
    const statusCode = responseStatus(error);
    const env = process.env.NODE_ENV || 'unknown';
    const rawMsg = safeErrorMessage(error).slice(0, 200);
    const errMsg = sanitizeMessage(rawMsg).replace(/[_*`\[\]]/g, '\\$&');
    const orgId = request.user?.orgId || 'N/A';

    // Telegram / generic webhook message (Markdown)
    const message = [
      `🚨 *Server Error ${statusCode}*`,
      `Env: \`${env}\``,
      `Route: \`${request.method} ${target}\``,
      `Error: ${errMsg}`,
      `Request ID: \`${request.id}\``,
      `Time: ${timestamp}`,
      `Org: ${orgId}`
    ].join('\n');

    // Slack — Block Kit format
    if (slackUrl) {
      postToSlack({
        text: `🚨 Server Error ${statusCode} — ${request.method} ${target}`,
        blocks: [
          {
            type: 'header',
            text: { type: 'plain_text', text: `🚨 Server Error ${statusCode}`, emoji: true }
          },
          {
            type: 'section',
            fields: [
              { type: 'mrkdwn', text: `*Route:*\n\`${request.method} ${target}\`` },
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
        body: JSON.stringify({ text: message, error: sanitizeMessage(rawMsg), route: target, requestId: request.id, timestamp }),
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
  checkErrorLog(fastify.log).catch(() => {});

  fastify.setErrorHandler(async (error, request, reply) => {
    // Never store or send request.url (image URLs carry ?token=<JWT>) or raw
    // error messages (they can quote request bodies or query arguments).
    const target = safeRequestTarget(request);

    // Client went away (cancelled image download, dropped upload): not a
    // server failure, so no audit row, error-log entry or alert.
    if (isClientAbort(error, request, reply)) {
      request.log.warn({ route: target, method: request.method, code: error.code }, 'client closed the request before the response completed');
      return reply.code(499).send({ error: 'Client closed request' });
    }

    const status = responseStatus(error);
    const message = safeErrorMessage(error);
    const frames = safeStackFrames(error);
    const logPayload = {
      err: { type: (error && error.name) || typeof error, code: error && error.code, message, stack: frames },
      route: target,
      method: request.method,
      statusCode: status
    };
    if (status >= 500) fastify.log.error(logPayload, 'request failed');
    else fastify.log.warn(logPayload, 'request rejected');

    if (status >= 500) {
      const name = (error && error.name) || 'Error';
      await logError({ stack: `${name}: ${message} [${request.method} ${target}]${frames ? '\n' + frames : ''}` });
    }

    // Fire-and-forget audit log for every API error
    const { audit, auditCtx } = getAudit();
    audit({ ...auditCtx(request), action: 'api_error', newValue: { url: target, method: request.method, error: message, code: error.code || error.statusCode, statusCode: status } });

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

    // A transaction found no database connection free in time (or ran out of time): busy, not
    // broken, and rolled back. Pages and the phone outbox retry a 503; same answer as auth.js.
    if (error.code === 'P2028') {
      sendErrorAlert(error, request); // non-blocking alert: a full pool is still worth knowing
      reply.header('Retry-After', '5');
      return reply.status(503).send({ error: 'Service temporarily unavailable', message: 'Please try again in a moment.' });
    }

    if (error.code?.startsWith('P')) {
      sendErrorAlert(error, request); // non-blocking alert
      return reply.status(500).send({
        error: 'Database error',
        message: isProduction ? 'Internal server error' : error.message
      });
    }

    const statusCode = error.statusCode || 500;
    // An error written for the person (expose, as http-errors marks them): its own words, 4xx only.
    if (error.expose === true && statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({ error: error.message });
    }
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

module.exports = { logError, checkErrorLog, postToSlack, validateImageBuffer, registerErrorHandlers };
