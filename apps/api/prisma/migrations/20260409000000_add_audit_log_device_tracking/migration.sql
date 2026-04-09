-- AlterTable: Add device/session tracking fields to AuditLog
ALTER TABLE "AuditLog" ADD COLUMN "ipAddress" TEXT;
ALTER TABLE "AuditLog" ADD COLUMN "userAgent" TEXT;
ALTER TABLE "AuditLog" ADD COLUMN "deviceType" TEXT;
ALTER TABLE "AuditLog" ADD COLUMN "sessionId" TEXT;

-- CreateIndex
CREATE INDEX "AuditLog_actorId_action_idx" ON "AuditLog"("actorId", "action");
