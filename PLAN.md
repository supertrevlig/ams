# Stage 5: requirements and skills extraction

Implemented and shipped.

The durable content now lives in:

- `README.md` — usage, extraction rules, data contracts, search and show
  filters, status and update behavior, gold metrics and limits.
- `AGENTS.md` — stage semantics, revision and version rules, catalog policy,
  extraction invariants and known limits.

The implementation is in `src/stages/requirements/`, migrations
`009_requirements.sql` and `010_requirements_skill_state.sql`, and
`evaluation/`. Git history retains the original plan.
