-- CreateTable: FloorCheckIn — a supervisor's check-in on a floor (floor check-in feature; add-only)
CREATE TABLE IF NOT EXISTS "FloorCheckIn" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "supervisorId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "method" TEXT NOT NULL,
    "byUserId" TEXT NOT NULL,
    "reason" TEXT,
    "photoUrl" TEXT,
    "clientRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FloorCheckIn_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FloorCheckIn_orgId_supervisorId_endsAt_idx" ON "FloorCheckIn"("orgId", "supervisorId", "endsAt");
CREATE INDEX IF NOT EXISTS "FloorCheckIn_orgId_date_idx" ON "FloorCheckIn"("orgId", "date");
CREATE UNIQUE INDEX IF NOT EXISTS "FloorCheckIn_orgId_clientRef_key" ON "FloorCheckIn"("orgId", "clientRef");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "FloorCheckIn" ADD CONSTRAINT "FloorCheckIn_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "FloorCheckIn" ADD CONSTRAINT "FloorCheckIn_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
