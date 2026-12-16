-- Keep enrichment changes independent of the requirements text revision.
-- Existing rows start NULL so the next requirements run re-extracts their skills.
ALTER TABLE requirements_skill_state ADD COLUMN enrichment_hash VARCHAR;
