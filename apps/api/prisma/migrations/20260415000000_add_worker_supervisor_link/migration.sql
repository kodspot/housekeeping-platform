-- AlterTable: Add type and linkedUserId to Worker
ALTER TABLE "Worker" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'WORKER';
ALTER TABLE "Worker" ADD COLUMN "linkedUserId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Worker_linkedUserId_key" ON "Worker"("linkedUserId");
CREATE INDEX "Worker_linkedUserId_idx" ON "Worker"("linkedUserId");

-- AddForeignKey
ALTER TABLE "Worker" ADD CONSTRAINT "Worker_linkedUserId_fkey" FOREIGN KEY ("linkedUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: Create Worker records for existing supervisors that don't have linked Workers
INSERT INTO "Worker" ("id", "orgId", "name", "phone", "email", "employeeId", "department", "designation", "gender", "bloodGroup", "dateOfBirth", "dateOfJoin", "address", "aadharNo", "notes", "isActive", "type", "linkedUserId", "createdAt", "updatedAt")
SELECT
  gen_random_uuid(),
  u."orgId",
  u."name",
  u."phone",
  u."email",
  u."employeeId",
  u."department",
  u."designation",
  u."gender",
  u."bloodGroup",
  u."dateOfBirth",
  u."dateOfJoin",
  u."address",
  u."aadharNo",
  u."notes",
  u."isActive",
  'SUPERVISOR',
  u."id",
  NOW(),
  NOW()
FROM "User" u
WHERE u."role" = 'SUPERVISOR'
  AND u."orgId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "Worker" w
    WHERE w."linkedUserId" = u."id"
  );
