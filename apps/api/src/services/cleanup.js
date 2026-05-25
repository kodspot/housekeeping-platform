'use strict';

const { prisma } = require('../lib/prisma');
const { deleteFromR2 } = require('../lib/r2');

const RETENTION_DAYS = 30;

/**
 * Deletes cleaning images older than RETENTION_DAYS from R2 storage AND
 * removes the CleaningImage row from the database. Cleaning records
 * (metadata) are kept forever — only photo bytes + their DB rows go.
 * This frees both R2 object-storage cost and Postgres row count.
 */
async function cleanupExpiredImages(logger) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);

  // Find images older than retention period that still have a valid URL
  const expiredImages = await prisma.cleaningImage.findMany({
    where: {
      createdAt: { lt: cutoff },
      imageUrl: { not: '', startsWith: '/images/' }
    },
    select: { id: true, imageUrl: true }
  });

  if (expiredImages.length === 0) {
    logger.info(`[cleanup] No expired images found (retention: ${RETENTION_DAYS} days)`);
    return 0;
  }

  logger.info(`[cleanup] Found ${expiredImages.length} expired images to clean up`);

  let deleted = 0;
  let failed = 0;

  for (const img of expiredImages) {
    try {
      // Delete from R2 storage first — if this fails, leave the DB row so the
      // next daily run will retry. Once R2 is purged, drop the DB row entirely
      // (older behaviour just nulled imageUrl; we now delete to reclaim space).
      await deleteFromR2(img.imageUrl);
      await prisma.cleaningImage.delete({ where: { id: img.id } });
      deleted++;
    } catch (err) {
      failed++;
      logger.error(`[cleanup] Failed to delete image ${img.id}: ${err.message}`);
    }
  }

  // Also sweep any orphan rows that previous runs nulled-out (imageUrl='') so
  // historical empties don't bloat the table forever.
  try {
    const orphanRes = await prisma.cleaningImage.deleteMany({
      where: { createdAt: { lt: cutoff }, imageUrl: '' }
    });
    if (orphanRes.count > 0) {
      logger.info(`[cleanup] Removed ${orphanRes.count} previously-nulled CleaningImage rows`);
    }
  } catch (err) {
    logger.error(`[cleanup] Orphan CleaningImage sweep failed: ${err.message}`);
  }

  logger.info(`[cleanup] Completed: ${deleted} deleted, ${failed} failed`);
  return deleted;
}

/**
 * Deletes ticket photos older than RETENTION_DAYS from R2 storage
 * and nulls out the image fields. Ticket metadata (title, status, notes)
 * is retained. Covers complaint photos (imageUrl, imageUrls), resolution
 * proof (resolvedImageUrl), and guest review photos (reviewImageUrl).
 *
 * A ticket is considered "expired" once its updatedAt is older than the
 * cutoff — i.e. it has had no activity for 30+ days. Open/active tickets
 * are never purged regardless of age (status check) so live workflows are
 * never disturbed.
 */
async function cleanupTicketImages(logger) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);

  const expired = await prisma.ticket.findMany({
    where: {
      updatedAt: { lt: cutoff },
      status: { in: ['RESOLVED', 'CLOSED'] },
      OR: [
        { imageUrl: { not: null } },
        { resolvedImageUrl: { not: null } },
        { reviewImageUrl: { not: null } },
        { imageUrls: { isEmpty: false } }
      ]
    },
    select: {
      id: true,
      imageUrl: true,
      imageUrls: true,
      resolvedImageUrl: true,
      reviewImageUrl: true
    }
  });

  if (expired.length === 0) {
    logger.info(`[cleanup] No expired ticket photos (retention: ${RETENTION_DAYS} days)`);
    return 0;
  }

  logger.info(`[cleanup] Found ${expired.length} tickets with expired photos`);

  let deletedObjects = 0;
  let failed = 0;

  for (const t of expired) {
    const urls = [];
    if (t.imageUrl) urls.push(t.imageUrl);
    if (t.resolvedImageUrl) urls.push(t.resolvedImageUrl);
    if (t.reviewImageUrl) urls.push(t.reviewImageUrl);
    if (Array.isArray(t.imageUrls)) urls.push(...t.imageUrls.filter(Boolean));

    let anyOk = false;
    for (const u of urls) {
      try {
        await deleteFromR2(u);
        deletedObjects++;
        anyOk = true;
      } catch (err) {
        failed++;
        logger.error(`[cleanup] Failed to delete ticket image (ticket ${t.id}): ${err.message}`);
      }
    }

    // Even if some R2 deletes failed we still null the DB fields so the
    // proxy stops trying to fetch (the deletion will eventually be retried
    // by R2 lifecycle / bulk-cleanup). If ALL R2 calls failed, leave DB
    // untouched so a future run can retry.
    if (anyOk || urls.length === 0) {
      try {
        await prisma.ticket.update({
          where: { id: t.id },
          data: { imageUrl: null, resolvedImageUrl: null, reviewImageUrl: null, imageUrls: [] }
        });
      } catch (err) {
        logger.error(`[cleanup] Failed to null ticket ${t.id} image fields: ${err.message}`);
      }
    }
  }

  logger.info(`[cleanup] Ticket photos: ${deletedObjects} R2 objects deleted, ${failed} failed`);
  return deletedObjects;
}

/**
 * DPDP Act compliance: Anonymize guest complaint PII after 180 days.
 * Nulls out guestName and guestPhone on public tickets older than cutoff.
 */
const GUEST_RETENTION_DAYS = 180;

async function anonymizeGuestData(logger) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - GUEST_RETENTION_DAYS);

  const result = await prisma.ticket.updateMany({
    where: {
      source: 'PUBLIC',
      createdAt: { lt: cutoff },
      OR: [
        { guestName: { not: null } },
        { guestPhone: { not: null } }
      ]
    },
    data: {
      guestName: null,
      guestPhone: null
    }
  });

  if (result.count > 0) {
    logger.info(`[cleanup] Anonymized PII on ${result.count} guest complaints older than ${GUEST_RETENTION_DAYS} days`);
  }
  return result.count;
}

/**
 * Deletes attendance selfie photos older than RETENTION_DAYS from R2 storage
 * and nulls out the photoUrl. Attendance records (metadata) are kept.
 */
async function cleanupAttendancePhotos(logger) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);

  const expired = await prisma.attendance.findMany({
    where: {
      createdAt: { lt: cutoff },
      photoUrl: { not: null, startsWith: '/images/' }
    },
    select: { id: true, photoUrl: true }
  });

  if (expired.length === 0) {
    logger.info(`[cleanup] No expired attendance photos (retention: ${RETENTION_DAYS} days)`);
    return 0;
  }

  logger.info(`[cleanup] Found ${expired.length} expired attendance photos to clean up`);

  let deleted = 0;
  let failed = 0;

  for (const att of expired) {
    try {
      await deleteFromR2(att.photoUrl);
      await prisma.attendance.update({
        where: { id: att.id },
        data: { photoUrl: null }
      });
      deleted++;
    } catch (err) {
      failed++;
      logger.error(`[cleanup] Failed to delete attendance photo ${att.id}: ${err.message}`);
    }
  }

  logger.info(`[cleanup] Attendance photos: ${deleted} deleted, ${failed} failed`);
  return deleted;
}

/**
 * Auto-close idle LoginSessions.
 * Sessions with no activity for 30+ minutes get closed with logoutType 'auto_idle'.
 */
const IDLE_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutes

async function autoCloseIdleSessions(logger) {
  const cutoff = new Date(Date.now() - IDLE_THRESHOLD_MS);

  const idleSessions = await prisma.loginSession.findMany({
    where: {
      logoutAt: null,
      lastSeenAt: { lt: cutoff }
    },
    select: { id: true, loginAt: true, lastSeenAt: true }
  });

  if (idleSessions.length === 0) {
    logger.info('[cleanup] No idle login sessions to close');
    return 0;
  }

  let closed = 0;
  for (const session of idleSessions) {
    try {
      const duration = Math.round((session.lastSeenAt.getTime() - session.loginAt.getTime()) / 60000);
      await prisma.loginSession.update({
        where: { id: session.id },
        data: { logoutAt: session.lastSeenAt, logoutType: 'auto_idle', duration }
      });
      closed++;
    } catch (err) {
      logger.error(`[cleanup] Failed to close session ${session.id}: ${err.message}`);
    }
  }

  logger.info(`[cleanup] Auto-closed ${closed} idle login sessions`);
  return closed;
}

/**
 * Monthly leave accrual: credits leave balances for all orgs with active policies.
 * Only runs once per month (checks if already accrued this month).
 */
async function runMonthlyLeaveAccrual(logger) {
  const now = new Date();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();
  const reason = `Auto accrual — ${['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month]} ${year}`;

  // Get all active policies that need monthly accrual
  const policies = await prisma.leavePolicy.findMany({
    where: { isActive: true, accrualMode: 'monthly', accrualAmount: { gt: 0 } },
    include: { org: { select: { id: true, status: true } } }
  });

  let totalCredited = 0;

  for (const policy of policies) {
    if (policy.org.status !== 'ACTIVE') continue;
    const orgId = policy.orgId;

    // Check if already accrued this month (look for a CREDIT transaction in this month)
    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0, 23, 59, 59);
    const alreadyAccrued = await prisma.leaveTransaction.findFirst({
      where: { orgId, policyId: policy.id, type: 'CREDIT', createdAt: { gte: monthStart, lte: monthEnd } }
    });
    if (alreadyAccrued) continue;

    // Get applicable workers
    const workerWhere = { orgId, isActive: true };
    if (policy.applicableTo === 'WORKERS') workerWhere.type = 'WORKER';
    if (policy.applicableTo === 'SUPERVISORS') workerWhere.type = 'SUPERVISOR';

    const workers = await prisma.worker.findMany({
      where: workerWhere,
      select: { id: true }
    });

    for (const worker of workers) {
      try {
        let balance = await prisma.leaveBalance.findUnique({
          where: { workerId_policyId_year: { workerId: worker.id, policyId: policy.id, year } }
        });

        if (!balance) {
          balance = await prisma.leaveBalance.create({
            data: { orgId, workerId: worker.id, policyId: policy.id, year, balance: 0 }
          });
        }

        let creditAmount = policy.accrualAmount;
        if (policy.maxBalance != null) {
          creditAmount = Math.min(creditAmount, Math.max(0, policy.maxBalance - balance.balance));
        }
        if (creditAmount <= 0) continue;

        const newBalance = balance.balance + creditAmount;

        await prisma.$transaction([
          prisma.leaveBalance.update({
            where: { id: balance.id },
            data: { balance: newBalance, totalCredited: balance.totalCredited + creditAmount }
          }),
          prisma.leaveTransaction.create({
            data: { orgId, workerId: worker.id, policyId: policy.id, type: 'CREDIT', amount: creditAmount, balanceAfter: newBalance, reason }
          })
        ]);

        totalCredited++;
      } catch (err) {
        logger.error(`[cleanup] Leave accrual failed for worker ${worker.id}, policy ${policy.id}: ${err.message}`);
      }
    }
  }

  if (totalCredited > 0) {
    logger.info(`[cleanup] Monthly leave accrual: credited ${totalCredited} worker-policy balances`);
  }
  return totalCredited;
}

const INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

function startCleanupScheduler(logger) {
  // Run once on startup (with a short delay to not block boot)
  setTimeout(() => {
    cleanupExpiredImages(logger).catch(err => {
      logger.error('[cleanup] Startup cleanup failed:', err.message);
    });
    cleanupAttendancePhotos(logger).catch(err => {
      logger.error('[cleanup] Startup attendance photo cleanup failed:', err.message);
    });
    cleanupTicketImages(logger).catch(err => {
      logger.error('[cleanup] Startup ticket photo cleanup failed:', err.message);
    });
    anonymizeGuestData(logger).catch(err => {
      logger.error('[cleanup] Startup guest anonymization failed:', err.message);
    });
    autoCloseIdleSessions(logger).catch(err => {
      logger.error('[cleanup] Startup idle session cleanup failed:', err.message);
    });
    runMonthlyLeaveAccrual(logger).catch(err => {
      logger.error('[cleanup] Startup leave accrual failed:', err.message);
    });
  }, 30000); // 30 seconds after boot

  // Auto-close idle sessions every 5 minutes
  setInterval(() => {
    autoCloseIdleSessions(logger).catch(err => {
      logger.error('[cleanup] Idle session cleanup failed:', err.message);
    });
  }, 5 * 60 * 1000);

  // Then run daily jobs every 24 hours
  const interval = setInterval(() => {
    cleanupExpiredImages(logger).catch(err => {
      logger.error('[cleanup] Scheduled cleanup failed:', err.message);
    });
    cleanupAttendancePhotos(logger).catch(err => {
      logger.error('[cleanup] Scheduled attendance photo cleanup failed:', err.message);
    });
    cleanupTicketImages(logger).catch(err => {
      logger.error('[cleanup] Scheduled ticket photo cleanup failed:', err.message);
    });
    anonymizeGuestData(logger).catch(err => {
      logger.error('[cleanup] Scheduled guest anonymization failed:', err.message);
    });
    runMonthlyLeaveAccrual(logger).catch(err => {
      logger.error('[cleanup] Scheduled leave accrual failed:', err.message);
    });
  }, INTERVAL_MS);

  // Allow graceful shutdown to clear the interval
  return interval;
}

module.exports = { cleanupExpiredImages, cleanupTicketImages, cleanupAttendancePhotos, startCleanupScheduler };
