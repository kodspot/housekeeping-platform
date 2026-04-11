-- AlterTable: Add attendanceMode to Organization
ALTER TABLE "Organization" ADD COLUMN "attendanceMode" TEXT NOT NULL DEFAULT 'basic';

-- AlterTable: Add advanced attendance fields to Attendance
ALTER TABLE "Attendance" ADD COLUMN "photoUrl" TEXT;
ALTER TABLE "Attendance" ADD COLUMN "photoHash" TEXT;
ALTER TABLE "Attendance" ADD COLUMN "source" TEXT;
ALTER TABLE "Attendance" ADD COLUMN "locationId" TEXT;

-- AlterTable: Add lunch break config to ShiftConfig
ALTER TABLE "ShiftConfig" ADD COLUMN "lunchStartHour" INTEGER;
ALTER TABLE "ShiftConfig" ADD COLUMN "lunchStartMin" INTEGER DEFAULT 0;
ALTER TABLE "ShiftConfig" ADD COLUMN "lunchDurationMins" INTEGER DEFAULT 30;

-- CreateTable: Holiday
CREATE TABLE "Holiday" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'full',
    "isRecurring" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Holiday_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Holiday_orgId_date_key" ON "Holiday"("orgId", "date");
CREATE INDEX "Holiday_orgId_idx" ON "Holiday"("orgId");

-- AddForeignKey
ALTER TABLE "Holiday" ADD CONSTRAINT "Holiday_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
