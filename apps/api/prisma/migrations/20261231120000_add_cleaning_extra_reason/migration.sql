-- Extra cleaning: why a room was cleaned again within the same round (null: the round's own record). Add-only.
ALTER TABLE "CleaningRecord" ADD COLUMN "extraReason" TEXT;
