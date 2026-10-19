'use strict';

// Redaction helpers for anything that leaves the request: audit rows, alerts,
// the error log and stdout. Image URLs carry the user's JWT as ?token=, and
// error messages can echo request bodies or query arguments, so nothing in
// those places may contain a raw URL query string or a raw error message.

const REDACTED = '[REDACTED]';

const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const SECRET_PARAM_RE = /((?:^|[?&;\s])(?:token|access_token|refresh_token|id_token|jwt|key|api_key|apikey|signature|sig|password|pass|secret|auth|code)=)[^&\s#"'<>]*/gi;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(\+?\d[\d\s\-()]{7,}\d)/g;

const CLIENT_ABORT_CODES = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_DESTROYED']);
const MAX_MESSAGE = 500;

/** URL without query string or fragment. */
function urlPath(url) {
  if (typeof url !== 'string') return '';
  const i = url.search(/[?#]/);
  return i === -1 ? url : url.slice(0, i);
}

/** URL safe for request logs: path only, with a marker if a query was present. */
function redactUrl(url) {
  if (typeof url !== 'string') return url;
  const path = urlPath(url);
  return path.length < url.length ? `${path}?${REDACTED}` : path;
}

/**
 * Where a request went, safe to store or send: the matched route template
 * (e.g. "/api/images/*", "/api/public/review/:token") so path parameters
 * that are themselves secrets are not kept; otherwise the path without query.
 */
function safeRequestTarget(request) {
  const route = request && request.routeOptions && request.routeOptions.url;
  return route || urlPath(request && request.url);
}

/** Remove credentials (JWTs, secret query parameters, bearer tokens). */
function redactSecrets(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(JWT_RE, REDACTED)
    .replace(SECRET_PARAM_RE, `$1${REDACTED}`)
    .replace(BEARER_RE, `$1${REDACTED}`);
}

/** Credentials plus emails and phone numbers (for free-text messages). */
function sanitizeText(text) {
  if (typeof text !== 'string') return text;
  return redactSecrets(text).replace(EMAIL_RE, '[email]').replace(PHONE_RE, '[phone]');
}

function isBodyParseError(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return code.startsWith('FST_ERR_CTP_') || (error instanceof SyntaxError && error.statusCode === 400);
}

/**
 * Human-readable error summary that never echoes request input:
 * body-parse errors (whose messages quote the body) and validation errors
 * (whose messages can quote submitted values) are summarised structurally;
 * Prisma errors keep their code and failure line but not the invocation
 * (which can contain query arguments).
 */
function safeErrorMessage(error) {
  if (!error) return 'Unknown error';
  if (isBodyParseError(error)) {
    return error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ? 'Empty JSON request body' : 'Invalid request body';
  }
  if (error.name === 'ZodError' && Array.isArray(error.errors)) {
    return 'Validation failed: ' + error.errors.slice(0, 10)
      .map((i) => `${(i.path || []).join('.') || '(root)'} ${i.code || 'invalid'}`).join('; ');
  }
  const name = typeof error.name === 'string' ? error.name : '';
  if (name === 'PrismaClientValidationError') return 'Prisma validation error (details redacted)';
  if (name.startsWith('PrismaClient')) {
    const lines = String(error.message || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const last = lines.length ? lines[lines.length - 1] : '';
    return sanitizeText(`${error.code ? error.code + ': ' : ''}${last}`).slice(0, MAX_MESSAGE);
  }
  const raw = error.message !== undefined ? String(error.message) : (error.error ? String(error.error) : String(error));
  return sanitizeText(raw).slice(0, MAX_MESSAGE);
}

/** Stack frames only (no message line), with any credentials removed. */
function safeStackFrames(error) {
  if (!error || typeof error.stack !== 'string') return '';
  return redactSecrets(error.stack.split('\n').filter((l) => /^\s+at /.test(l)).join('\n'));
}

/**
 * True when the client went away before the response completed (cancelled
 * image download, closed tab, dropped mobile upload). These are not server
 * failures. A reset from an upstream service while the client is still
 * connected is NOT treated as a client abort.
 */
function isClientAbort(error, request, reply) {
  const code = error && error.code;
  const msg = error && typeof error.message === 'string' ? error.message : '';
  if (!CLIENT_ABORT_CODES.has(code) && msg !== 'premature close' && msg !== 'aborted') return false;
  const req = request && request.raw;
  const res = reply && reply.raw;
  return Boolean(
    (req && (req.aborted || req.destroyed)) ||
    (req && req.socket && req.socket.destroyed) ||
    (res && res.destroyed)
  );
}

/** Deep copy of an audit value with credentials removed and URL queries dropped. */
function redactAuditValue(value, key) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (key === 'url' || key === 'route' || key === 'path') return redactSecrets(redactUrl(value));
    return redactSecrets(value);
  }
  if (Array.isArray(value)) return value.map((v) => redactAuditValue(v));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactAuditValue(v, k);
    return out;
  }
  return value;
}

// Route templates whose path parameters are secrets (e.g. /public/review/:token).
const SECRET_PATH_PARAM_RE = /:[A-Za-z]*token\b/i;

/**
 * Fastify/pino request serializer without query strings. For routes whose
 * path parameters are secrets, the route template is logged instead.
 */
function requestLogSerializer(req) {
  const route = req.routeOptions && req.routeOptions.url;
  return {
    method: req.method,
    url: route && SECRET_PATH_PARAM_RE.test(route) ? route : redactUrl(req.url),
    hostname: req.hostname,
    remoteAddress: req.ip,
    remotePort: req.socket ? req.socket.remotePort : undefined
  };
}

module.exports = {
  REDACTED,
  urlPath,
  redactUrl,
  safeRequestTarget,
  redactSecrets,
  sanitizeText,
  safeErrorMessage,
  safeStackFrames,
  isBodyParseError,
  isClientAbort,
  redactAuditValue,
  requestLogSerializer
};
