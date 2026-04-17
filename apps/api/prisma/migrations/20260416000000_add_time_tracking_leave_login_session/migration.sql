-- CreateEnum
CREATE TYPE "PunchType" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "LeaveType" AS ENUM ('PAID', 'UNPAID', 'SICK', 'COMPENSATORY');

-- CreateEnum
CREATE TYPE "LeaveRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable: Organization — add attendance thresholds and weekly off
ALTER TABLE "Organization" ADD COLUMN "weeklyOffDays" INTEGER[] DEFAULT ARRAY[0]::INTEGER[];
ALTER TABLE "Organization" ADD COLUMN "presentThreshold" DOUBLE PRECISION NOT NULL DEFAULT 0.75;
ALTER TABLE "Organization" ADD COLUMN "halfDayThreshold" DOUBLE PRECISION NOT NULL DEFAULT 0.40;

-- AlterTable: Worker — add default shift
ALTER TABLE "Worker" ADD COLUMN "defaultShift" "Shift";

-- AlterTable: ShiftConfig — add breaks, grace, auto-deduct
ALTER TABLE "ShiftConfig" ADD COLUMN "breaks" JSONB;
ALTER TABLE "ShiftConfig" ADD COLUMN "graceMinutes" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "ShiftConfig" ADD COLUMN "autoDeductBreaks" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable: Attendance — add time-tracking summary fields
ALTER TABLE "Attendance" ADD COLUMN "firstIn" TIMESTAMP(3);
ALTER TABLE "Attendance" ADD COLUMN "lastOut" TIMESTAMP(3);
ALTER TABLE "Attendance" ADD COLUMN "totalWorkMins" INTEGER;
ALTER TABLE "Attendance" ADD COLUMN "totalBreakMins" INTEGER;
ALTER TABLE "Attendance" ADD COLUMN "expectedWorkMins" INTEGER;
ALTER TABLE "Attendance" ADD COLUMN "overtimeMins" INTEGER;
ALTER TABLE "Attendance" ADD COLUMN "shortfallMins" INTEGER;
ALTER TABLE "Attendance" ADD COLUMN "lateByMins" INTEGER;
ALTER TABLE "Attendance" ADD COLUMN "earlyByMins" INTEGER;
ALTER TABLE "Attendance" ADD COLUMN "punchCount" INTEGER;

-- CreateTable: TimePunch
CREATE TABLE "TimePunch" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "punchTime" TIMESTAMP(3) NOT NULL,
    "punchType" "PunchType" NOT NULL,
    "date" DATE NOT NULL,
    "shift" "Shift" NOT NULL,
    "source" TEXT,
    "markedById" TEXT,
    "locationId" TEXT,
    "photoUrl" TEXT,
    "photoHash" TEXT,
    "note" TEXT,
    "isAutoBreak" BOOLEAN NOT NULL DEFAULT false,
    "isLate" BOOLEAN NOT NULL DEFAULT false,
    "lateByMins" INTEGER NOT NULL DEFAULT 0,
    "fraudFlags" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TimePunch_pkey" PRIMARY KEY ("id")
);

-- CreateTable: LeavePolicy
CREATE TABLE "LeavePolicy" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "type" "LeaveType" NOT NULL,
    "accrualMode" TEXT NOT NULL DEFAULT 'monthly',
    "accrualAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "accrualDay" INTEGER NOT NULL DEFAULT 1,
    "maxBalance" DOUBLE PRECISION,
    "maxConsecutive" INTEGER,
    "carryForward" BOOLEAN NOT NULL DEFAULT false,
    "maxCarryForward" DOUBLE PRECISION,
    "carryForwardExpiryDays" INTEGER,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "allowHalfDay" BOOLEAN NOT NULL DEFAULT true,
    "allowBackdated" BOOLEAN NOT NULL DEFAULT false,
    "minNoticeDays" INTEGER NOT NULL DEFAULT 0,
    "applicableTo" TEXT NOT NULL DEFAULT 'ALL',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeavePolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable: LeaveBalance
CREATE TABLE "LeaveBalance" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "totalCredited" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "totalUsed" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "totalExpired" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "balance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "carriedOver" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeaveBalance_pkey" PRIMARY KEY ("id")
);

-- CreateTable: LeaveTransaction
CREATE TABLE "LeaveTransaction" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "balanceAfter" DOUBLE PRECISION NOT NULL,
    "date" DATE,
    "reason" TEXT,
    "requestId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaveTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable: LeaveRequest
CREATE TABLE "LeaveRequest" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "days" DOUBLE PRECISION NOT NULL,
    "halfDayType" TEXT,
    "reason" TEXT,
    "status" "LeaveRequestStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeaveRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable: LoginSession
CREATE TABLE "LoginSession" (
    "id" TEXT NOT NULL,
    "orgId" TEXT,
    "userId" TEXT NOT NULL,
    "loginAt" TIMESTAMP(3) NOT NULL,
    "logoutAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "duration" INTEGER,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "device" TEXT,
    "logoutType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LoginSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: TimePunch
CREATE INDEX "TimePunch_orgId_date_idx" ON "TimePunch"("orgId", "date");
CREATE INDEX "TimePunch_workerId_date_idx" ON "TimePunch"("workerId", "date");
CREATE INDEX "TimePunch_orgId_workerId_date_shift_idx" ON "TimePunch"("orgId", "workerId", "date", "shift");
CREATE INDEX "TimePunch_photoHash_idx" ON "TimePunch"("photoHash");

-- CreateIndex: LeavePolicy
CREATE UNIQUE INDEX "LeavePolicy_orgId_code_key" ON "LeavePolicy"("orgId", "code");
CREATE INDEX "LeavePolicy_orgId_isActive_idx" ON "LeavePolicy"("orgId", "isActive");

-- CreateIndex: LeaveBalance
CREATE UNIQUE INDEX "LeaveBalance_workerId_policyId_year_key" ON "LeaveBalance"("workerId", "policyId", "year");
CREATE INDEX "LeaveBalance_orgId_policyId_idx" ON "LeaveBalance"("orgId", "policyId");
CREATE INDEX "LeaveBalance_workerId_idx" ON "LeaveBalance"("workerId");

-- CreateIndex: LeaveTransaction
CREATE INDEX "LeaveTransaction_orgId_workerId_policyId_idx" ON "LeaveTransaction"("orgId", "workerId", "policyId");
CREATE INDEX "LeaveTransaction_orgId_createdAt_idx" ON "LeaveTransaction"("orgId", "createdAt");

-- CreateIndex: LeaveRequest
CREATE INDEX "LeaveRequest_orgId_status_idx" ON "LeaveRequest"("orgId", "status");
CREATE INDEX "LeaveRequest_workerId_status_idx" ON "LeaveRequest"("workerId", "status");
CREATE INDEX "LeaveRequest_orgId_fromDate_toDate_idx" ON "LeaveRequest"("orgId", "fromDate", "toDate");

-- CreateIndex: LoginSession
CREATE INDEX "LoginSession_orgId_userId_loginAt_idx" ON "LoginSession"("orgId", "userId", "loginAt");
CREATE INDEX "LoginSession_userId_loginAt_idx" ON "LoginSession"("userId", "loginAt");

-- AddForeignKey: TimePunch
ALTER TABLE "TimePunch" ADD CONSTRAINT "TimePunch_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TimePunch" ADD CONSTRAINT "TimePunch_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "Worker"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TimePunch" ADD CONSTRAINT "TimePunch_markedById_fkey" FOREIGN KEY ("markedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey: LeavePolicy
ALTER TABLE "LeavePolicy" ADD CONSTRAINT "LeavePolicy_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: LeaveBalance
ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "Worker"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "LeavePolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: LeaveTransaction
ALTER TABLE "LeaveTransaction" ADD CONSTRAINT "LeaveTransaction_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "Worker"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveTransaction" ADD CONSTRAINT "LeaveTransaction_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "LeavePolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: LeaveRequest
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "Worker"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "LeavePolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey: LoginSession
ALTER TABLE "LoginSession" ADD CONSTRAINT "LoginSession_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LoginSession" ADD CONSTRAINT "LoginSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
