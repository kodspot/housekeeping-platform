-- AlterTable: Ticket — number the phone gives each complaint or nursing report (a resend is saved once)
ALTER TABLE "Ticket" ADD COLUMN IF NOT EXISTS "clientRef" TEXT;

-- CreateIndex: one ticket per number per hospital (NULLs from older pages do not clash)
CREATE UNIQUE INDEX IF NOT EXISTS "Ticket_orgId_clientRef_key" ON "Ticket"("orgId", "clientRef");
