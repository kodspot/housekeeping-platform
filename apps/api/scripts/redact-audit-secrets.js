#!/usr/bin/env node
'use strict';

/**
 * One-off maintenance: remove credentials from historical `api_error` audit
 * rows. Before the error-handler fix, these rows stored the full request URL,
 * and image URLs carry the user's JWT as ?token=.
 *
 * - Dry run by default: prints COUNTS ONLY (never URLs or tokens).
 * - Modifies records only with:  --apply --confirm=REDACT-AUDIT-SECRETS
 * - Only rows with action = 'api_error' are touched. newValue.url loses its
 *   query string; JWT-shaped strings in newValue.error are replaced. All
 *   other fields are left as they are. Batches of 500, safe to re-run.
 *
 * Irreversible by design (it removes secrets): take a database backup first
 * and keep it access-restricted until the result has been verified.
 *
 * Run inside the API container (it uses DATABASE_URL):
 *   node scripts/redact-audit-secrets.js
 *   node scripts/redact-audit-secrets.js --apply --confirm=REDACT-AUDIT-SECRETS
 */

const { PrismaClient, Prisma } = require('@prisma/client');

const CONFIRM_FLAG = '--confirm=REDACT-AUDIT-SECRETS';
const JWT_PATTERN = 'eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}';

async function countAffected(prisma) {
  const [row] = await prisma.$queryRaw`
    SELECT COUNT(*)::int AS "apiErrorRows",
           (COUNT(*) FILTER (WHERE "newValue"->>'url' LIKE '%?%'))::int AS "urlWithQuery",
           (COUNT(*) FILTER (WHERE "newValue"->>'url' ~* '[?&]token='))::int AS "urlWithToken",
           (COUNT(*) FILTER (WHERE "newValue"->>'error' ~ ${JWT_PATTERN}))::int AS "errorWithJwt",
           (COUNT(*) FILTER (WHERE "newValue"->>'url' LIKE '%?%' AND "createdAt" > now() - interval '24 hours'))::int AS "urlWithQueryLast24h"
    FROM "AuditLog"
    WHERE action = 'api_error'`;
  return row;
}

/** Redact one batch; returns the number of rows updated (0 when done). */
async function redactBatch(prisma, batchSize = 500) {
  const limit = Prisma.raw(String(Math.max(1, Math.min(5000, Math.floor(batchSize)))));
  return prisma.$executeRaw`
    WITH target AS (
      SELECT id FROM "AuditLog"
      WHERE action = 'api_error'
        AND ("newValue"->>'url' LIKE '%?%' OR "newValue"->>'error' ~ ${JWT_PATTERN})
      ORDER BY "createdAt"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "AuditLog" a
    SET "newValue" = CASE
      WHEN (a."newValue"->>'error') IS NOT NULL THEN jsonb_set(
        CASE WHEN (a."newValue"->>'url') IS NOT NULL
          THEN jsonb_set(a."newValue", '{url}', to_jsonb(split_part(a."newValue"->>'url', '?', 1)))
          ELSE a."newValue" END,
        '{error}', to_jsonb(regexp_replace(a."newValue"->>'error', ${JWT_PATTERN}, '[REDACTED]', 'g')))
      ELSE
        CASE WHEN (a."newValue"->>'url') IS NOT NULL
          THEN jsonb_set(a."newValue", '{url}', to_jsonb(split_part(a."newValue"->>'url', '?', 1)))
          ELSE a."newValue" END
    END
    FROM target
    WHERE a.id = target.id`;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const prisma = new PrismaClient();
  try {
    const before = await countAffected(prisma);
    console.log('before:', JSON.stringify(before));
    if (!apply) {
      console.log(`Dry run: nothing changed. To redact, take a backup first, then re-run with --apply ${CONFIRM_FLAG}`);
      return;
    }
    if (!args.includes(CONFIRM_FLAG)) {
      console.error(`Refusing to modify records without ${CONFIRM_FLAG}`);
      process.exitCode = 2;
      return;
    }
    let total = 0;
    for (;;) {
      const n = await redactBatch(prisma, 500);
      if (n === 0) break;
      total += n;
      console.log(`redacted ${total} rows so far`);
    }
    const after = await countAffected(prisma);
    console.log('after:', JSON.stringify(after));
    console.log(`done: ${total} rows redacted`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(`failed: ${e.message}`); process.exit(1); });
}

module.exports = { countAffected, redactBatch, JWT_PATTERN, CONFIRM_FLAG };
