-- NABH Compliance Reports feature flag (default ON for all existing orgs)
ALTER TABLE "Organization" ADD COLUMN "nabhEnabled" BOOLEAN NOT NULL DEFAULT true;
