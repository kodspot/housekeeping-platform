-- Allow one supervisor to have multiple floor rosters in the same date/shift,
-- while still preventing duplicates for the same location.
DROP INDEX IF EXISTS "DutyRoster_orgId_date_shift_supervisorId_key";

CREATE UNIQUE INDEX "DutyRoster_orgId_date_shift_supervisorId_locationId_key"
ON "DutyRoster"("orgId", "date", "shift", "supervisorId", "locationId");
