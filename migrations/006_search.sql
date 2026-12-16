-- Search reads concept vectors through a published view. The occupations
-- tables stay stage-owned; downstream code only sees published views.
CREATE VIEW occupation_concept_embeddings AS
SELECT concept_id, model, vector, created_at
FROM occupations_concept_embeddings;
