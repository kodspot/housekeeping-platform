-- AlterTable: Add multi-image support, rejection tracking, and review image fields
ALTER TABLE "Ticket" ADD COLUMN "imageUrls" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Ticket" ADD COLUMN "rejectionCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Ticket" ADD COLUMN "reviewImageUrl" TEXT;

-- Backfill: Copy existing single imageUrl into imageUrls array
UPDATE "Ticket" SET "imageUrls" = ARRAY["imageUrl"] WHERE "imageUrl" IS NOT NULL AND array_length("imageUrls", 1) IS NULL;
