CREATE TABLE "BookingPCDay" (
 "day" TEXT NOT NULL REFERENCES "BookingDay"("day") ON DELETE CASCADE,
 "pcId" TEXT NOT NULL REFERENCES "PC"("id") ON DELETE CASCADE,
 "blockedMask" INTEGER NOT NULL CHECK ("blockedMask" BETWEEN 0 AND 255),
 PRIMARY KEY ("day","pcId")
);
CREATE TABLE "BookingPenalty" (
 "reservationId" TEXT PRIMARY KEY REFERENCES "PCBorrowRequest"("id") ON DELETE CASCADE,
 "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
 "endsAt" TIMESTAMP(3) NOT NULL,
 "releasedAt" TIMESTAMP(3)
);
CREATE INDEX "BookingPenalty_userId_endsAt_idx" ON "BookingPenalty"("userId","endsAt");
