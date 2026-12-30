-- AlterTable: Attendance — a copy of the work shift's rule the day was judged by, so a later edit
-- of the work shift never re-judges an old day (W19; existing rows null = judged as before)
ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "shiftRule" JSONB;
