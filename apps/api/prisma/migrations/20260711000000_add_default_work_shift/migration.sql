-- AlterTable: Organization — add default work shift pointer
ALTER TABLE "Organization" ADD COLUMN IF NOT EXISTS "defaultWorkShiftId" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Organization_defaultWorkShiftId_idx" ON "Organization"("defaultWorkShiftId");
