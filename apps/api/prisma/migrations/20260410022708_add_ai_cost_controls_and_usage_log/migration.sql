-- AlterTable: Add AI cost control fields to Organization
ALTER TABLE "Organization" ADD COLUMN "aiMonthlyTokenLimit" INTEGER NOT NULL DEFAULT 500000;
ALTER TABLE "Organization" ADD COLUMN "aiTokensUsedThisMonth" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Organization" ADD COLUMN "aiTokensResetAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Organization" ADD COLUMN "aiDailyUserQueryLimit" INTEGER NOT NULL DEFAULT 100;

-- CreateTable: AI Usage Log
CREATE TABLE "AiUsageLog" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "handler" TEXT,
    "provider" TEXT,
    "model" TEXT,
    "query" TEXT,
    "promptTokens" INTEGER NOT NULL DEFAULT 0,
    "completionTokens" INTEGER NOT NULL DEFAULT 0,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiUsageLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiUsageLog_orgId_createdAt_idx" ON "AiUsageLog"("orgId", "createdAt");
CREATE INDEX "AiUsageLog_userId_createdAt_idx" ON "AiUsageLog"("userId", "createdAt");
CREATE INDEX "AiUsageLog_orgId_source_idx" ON "AiUsageLog"("orgId", "source");

-- AddForeignKey
ALTER TABLE "AiUsageLog" ADD CONSTRAINT "AiUsageLog_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
