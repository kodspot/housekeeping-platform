'use strict';

const fs = require('fs');
const path = require('path');

// Container memory-pressure monitor.
//
// The API runs under a hard container memory limit and the kernel OOM-kills
// it when the limit is reached (two kills on 2026-10-19). This samples the
// container's cgroup v2 counters and, when usage crosses a threshold, logs
// the usage together with the requests in flight (route templates only, so
// no query strings, tokens or IDs) — enough to see which operation drove it.

const MiB = 1024 * 1024;

function readCgroupNumber(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw || raw === 'max') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function toMiB(bytes) {
  return Math.round(bytes / MiB);
}

/**
 * @param {import('fastify').FastifyInstance} fastify  root instance (call before routes are registered)
 * @param {object} [opts]
 * @param {number} [opts.intervalMs=5000]
 * @param {number} [opts.warnRatio=0.8]         fraction of the limit that triggers a warning
 * @param {number} [opts.logEveryMs=60000]      minimum gap between warnings
 * @param {number} [opts.alertEveryMs=900000]   minimum gap between external alerts
 * @param {string} [opts.cgroupDir='/sys/fs/cgroup']
 * @param {(payload: object) => void} [opts.alert]  optional alert sink (e.g. Slack)
 * @returns {{ check: () => object|null, stop: () => void } | null}
 */
function startMemoryWatch(fastify, opts = {}) {
  const {
    intervalMs = 5000,
    warnRatio = 0.8,
    logEveryMs = 60000,
    alertEveryMs = 15 * 60000,
    cgroupDir = '/sys/fs/cgroup',
    alert
  } = opts;

  const limit = readCgroupNumber(path.join(cgroupDir, 'memory.max'));
  if (!limit) {
    fastify.log.info('memory watch: no cgroup memory limit found, monitor disabled');
    return null;
  }

  const inflight = new Map();
  let seq = 0;
  fastify.addHook('onRequest', async (request) => {
    request.memWatchId = ++seq;
    inflight.set(request.memWatchId, {
      method: request.method,
      route: request.routeOptions?.url || '(unmatched)',
      startedAt: Date.now()
    });
  });
  const forget = async (request) => { inflight.delete(request.memWatchId); };
  fastify.addHook('onResponse', forget);
  fastify.addHook('onRequestAbort', forget);

  let lastLogAt = 0;
  let lastAlertAt = 0;

  function check() {
    const current = readCgroupNumber(path.join(cgroupDir, 'memory.current'));
    if (current === null) return null;
    const ratio = current / limit;
    if (ratio < warnRatio) return { current, limit, ratio, warned: false };

    const now = Date.now();
    if (now - lastLogAt < logEveryMs) return { current, limit, ratio, warned: false };
    lastLogAt = now;

    const mu = process.memoryUsage();
    const requests = [...inflight.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(0, 15)
      .map((r) => `${r.method} ${r.route} (${now - r.startedAt} ms)`);
    const memory = {
      containerMiB: toMiB(current),
      limitMiB: toMiB(limit),
      percent: Math.round(ratio * 100),
      rssMiB: toMiB(mu.rss),
      heapUsedMiB: toMiB(mu.heapUsed),
      externalMiB: toMiB(mu.external),
      arrayBuffersMiB: toMiB(mu.arrayBuffers)
    };
    fastify.log.warn({ memory, inflightCount: inflight.size, inflight: requests }, 'memory pressure: container memory above threshold');

    if (alert && now - lastAlertAt >= alertEveryMs) {
      lastAlertAt = now;
      try {
        alert({
          text: `⚠️ API memory at ${memory.percent}% of limit (${memory.containerMiB}/${memory.limitMiB} MiB). ` +
            `In flight: ${requests.slice(0, 5).join(', ') || 'none'}`
        });
      } catch { /* alerting must never affect the API */ }
    }
    return { current, limit, ratio, warned: true, requests };
  }

  const timer = setInterval(check, intervalMs);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}

module.exports = { startMemoryWatch, readCgroupNumber };
