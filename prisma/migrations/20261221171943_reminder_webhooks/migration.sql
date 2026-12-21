-- CreateTable
CREATE TABLE "reminder_webhooks" (
    "id" TEXT NOT NULL,
    "reminderId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "reminder_webhooks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reminder_webhooks_reminderId_key" ON "reminder_webhooks"("reminderId");

-- CreateIndex
CREATE UNIQUE INDEX "reminder_webhooks_tokenHash_key" ON "reminder_webhooks"("tokenHash");

-- CreateIndex
CREATE INDEX "reminder_webhooks_createdById_idx" ON "reminder_webhooks"("createdById");

-- AddForeignKey
ALTER TABLE "reminder_webhooks" ADD CONSTRAINT "reminder_webhooks_reminderId_fkey" FOREIGN KEY ("reminderId") REFERENCES "reminders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reminder_webhooks" ADD CONSTRAINT "reminder_webhooks_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
