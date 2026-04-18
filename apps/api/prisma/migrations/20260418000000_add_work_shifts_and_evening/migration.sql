-- AlterEnum: Add EVENING to Shift enum
ALTER TYPE "Shift" ADD VALUE IF NOT EXISTS 'EVENING';

-- CreateTable: WorkShift (named/custom attendance shifts with breaks)
CREATE TABLE "WorkShift" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startHour" INTEGER NOT NULL,
    "startMin" INTEGER NOT NULL DEFAULT 0,
    "endHour" INTEGER NOT NULL,
    "endMin" INTEGER NOT NULL DEFAULT 0,
    "breaks" JSONB DEFAULT '[]',
    "graceMinutes" INTEGER NOT NULL DEFAULT 10,
    "autoDeductBreaks" BOOLEAN NOT NULL DEFAULT true,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkShift_pkey" PRIMARY KEY ("id")
);

-- AlterTable: Worker — add workShiftId
ALTER TABLE "Worker" ADD COLUMN IF NOT EXISTS "workShiftId" TEXT;

-- AlterTable: Attendance — add workShiftId
ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "workShiftId" TEXT;

-- AlterTable: TimePunch — add workShiftId
ALTER TABLE "TimePunch" ADD COLUMN IF NOT EXISTS "workShiftId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "WorkShift_orgId_name_key" ON "WorkShift"("orgId", "name");
CREATE INDEX "WorkShift_orgId_idx" ON "WorkShift"("orgId");
CREATE INDEX IF NOT EXISTS "Worker_workShiftId_idx" ON "Worker"("workShiftId");
CREATE INDEX IF NOT EXISTS "Attendance_workShiftId_idx" ON "Attendance"("workShiftId");

-- AddForeignKey
ALTER TABLE "WorkShift" ADD CONSTRAINT "WorkShift_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Worker" ADD CONSTRAINT "Worker_workShiftId_fkey" FOREIGN KEY ("workShiftId") REFERENCES "WorkShift"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_workShiftId_fkey" FOREIGN KEY ("workShiftId") REFERENCES "WorkShift"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TimePunch" ADD CONSTRAINT "TimePunch_workShiftId_fkey" FOREIGN KEY ("workShiftId") REFERENCES "WorkShift"("id") ON DELETE SET NULL ON UPDATE CASCADE;
