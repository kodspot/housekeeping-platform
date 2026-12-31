-- AlterTable: User — a password set by someone else must be changed at the next sign-in (M35; existing users false)
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;
