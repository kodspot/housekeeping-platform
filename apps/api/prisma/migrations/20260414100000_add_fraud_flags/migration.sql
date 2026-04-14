-- AlterTable
ALTER TABLE "Attendance" ADD COLUMN "fraudFlags" TEXT[] DEFAULT '{}';

-- CreateIndex
CREATE INDEX "Attendance_photoHash_idx" ON "Attendance"("photoHash");
