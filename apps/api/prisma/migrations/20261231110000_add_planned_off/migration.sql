-- Offs noted in advance for people who take their offs on any day. A new table only; nothing existing changes.
CREATE TABLE "PlannedOff" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "notedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlannedOff_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PlannedOff_workerId_date_key" ON "PlannedOff"("workerId", "date");
CREATE INDEX "PlannedOff_orgId_date_idx" ON "PlannedOff"("orgId", "date");

ALTER TABLE "PlannedOff" ADD CONSTRAINT "PlannedOff_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlannedOff" ADD CONSTRAINT "PlannedOff_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "Worker"("id") ON DELETE CASCADE ON UPDATE CASCADE;
