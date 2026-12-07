-- AlterTable: CleaningRecord — number the phone gives each record (outbox, sent once)
ALTER TABLE "CleaningRecord" ADD COLUMN IF NOT EXISTS "clientRef" TEXT;

-- CreateIndex: one record per number per hospital (NULLs from older pages do not clash)
CREATE UNIQUE INDEX IF NOT EXISTS "CleaningRecord_orgId_clientRef_key" ON "CleaningRecord"("orgId", "clientRef");
