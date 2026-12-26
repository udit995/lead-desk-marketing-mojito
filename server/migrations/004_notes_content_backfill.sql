-- Fix the backfill in 003, which copied body -> content only
-- "WHERE content IS NOT NULL" (the rows that needed it have content NULL,
-- so nothing was copied and every existing note showed up empty).
-- 003 has already run in production, so it must not be edited; this new
-- migration does the copy correctly.
UPDATE notes SET content = body WHERE content IS NULL;
