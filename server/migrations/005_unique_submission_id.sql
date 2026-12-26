-- One lead per form submission. The enquiry form already sends a
-- submission_id that stays the same across double-taps/retries; making it
-- unique lets the API safely ignore repeats instead of duplicating the
-- lead (and the thank-you email).
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
