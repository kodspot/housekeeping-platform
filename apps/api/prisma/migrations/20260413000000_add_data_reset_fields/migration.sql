-- AlterTable: Add tenant data reset fields to Organization
ALTER TABLE "Organization" ADD COLUMN "dataResetInProgress" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Organization" ADD COLUMN "dataResetStartedAt" TIMESTAMP(3);
