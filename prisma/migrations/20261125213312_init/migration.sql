-- CreateTable
CREATE TABLE "ProcessedLink" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "chatId" BIGINT NOT NULL,
    "link" TEXT NOT NULL,
    "display" TEXT NOT NULL,
    "username" TEXT,
    "userId" BIGINT,
    "messageId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "CollectedLink" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "key" TEXT NOT NULL,
    "display" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "username" TEXT,
    "status" TEXT NOT NULL,
    "chatTitle" TEXT,
    "chatType" TEXT,
    "firstSenderId" BIGINT,
    "firstSenderFirstName" TEXT,
    "firstSenderLastName" TEXT,
    "firstSenderUsername" TEXT,
    "firstSenderPremium" BOOLEAN,
    "sendCount" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkedAt" DATETIME,
    "checkAttempts" INTEGER NOT NULL DEFAULT 0,
    "checkError" TEXT,
    "nextCheckAt" DATETIME
);

-- CreateTable
CREATE TABLE "CollectedLinkSender" (
    "linkId" INTEGER NOT NULL,
    "userId" BIGINT NOT NULL,

    PRIMARY KEY ("linkId", "userId"),
    CONSTRAINT "CollectedLinkSender_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "CollectedLink" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BotState" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "value" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "ProcessedLink_messageId_idx" ON "ProcessedLink"("messageId");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessedLink_chatId_link_key" ON "ProcessedLink"("chatId", "link");

-- CreateIndex
CREATE UNIQUE INDEX "CollectedLink_key_key" ON "CollectedLink"("key");

-- CreateIndex
CREATE INDEX "CollectedLink_status_firstSeenAt_idx" ON "CollectedLink"("status", "firstSeenAt");

-- CreateIndex
CREATE INDEX "CollectedLink_checkedAt_idx" ON "CollectedLink"("checkedAt");
