-- CreateTable
CREATE TABLE "ExpiredLink" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "display" TEXT NOT NULL,
    "reportedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
