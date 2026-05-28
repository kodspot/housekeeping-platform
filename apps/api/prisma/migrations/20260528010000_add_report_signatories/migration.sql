-- Add admin-managed report signatories JSON settings on organization
ALTER TABLE "Organization"
ADD COLUMN "reportSignatories" JSONB DEFAULT '[]';
