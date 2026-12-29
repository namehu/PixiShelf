-- The home shelf needs six unfinished rows; the general recent index forces it to read every visited row first.
CREATE INDEX "artwork_reading_progress_user_continue_idx"
  ON "artwork_reading_progress" ("userId", "lastViewedAt" DESC, "artworkId" DESC)
  WHERE "completed" = false AND "viewCount" > 0 AND "lastViewedAt" IS NOT NULL;
