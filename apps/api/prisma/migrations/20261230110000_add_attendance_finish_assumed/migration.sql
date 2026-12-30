-- AlterTable: Attendance — true when the day's finish was not recorded and its hours are counted to
-- the end of the work shift (W6; existing rows null = not known)
ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "finishAssumed" BOOLEAN;
