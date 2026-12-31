-- A person's own weekly off (null: the hospital's rule). Add-only; existing rows keep working.
ALTER TABLE "Worker" ADD COLUMN "weeklyOff" JSONB;
