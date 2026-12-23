-- CreateTable: RoomVacancy — a patient room marked empty by a supervisor (vacant rooms feature; add-only)
CREATE TABLE IF NOT EXISTS "RoomVacancy" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "vacantAt" TIMESTAMP(3) NOT NULL,
    "vacantById" TEXT NOT NULL,
    "photoUrl" TEXT NOT NULL,
    "occupiedAt" TIMESTAMP(3),
    "occupiedById" TEXT,
    "endReason" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectedById" TEXT,
    "rejectReason" TEXT,
    "clientRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RoomVacancy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RoomVacancy_orgId_locationId_vacantAt_idx" ON "RoomVacancy"("orgId", "locationId", "vacantAt");
CREATE INDEX IF NOT EXISTS "RoomVacancy_orgId_occupiedAt_idx" ON "RoomVacancy"("orgId", "occupiedAt");
CREATE UNIQUE INDEX IF NOT EXISTS "RoomVacancy_orgId_clientRef_key" ON "RoomVacancy"("orgId", "clientRef");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "RoomVacancy" ADD CONSTRAINT "RoomVacancy_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "RoomVacancy" ADD CONSTRAINT "RoomVacancy_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
