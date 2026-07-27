# catalog

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `courses`, `modules`, `course_modules`, `syllabus_modules`,
`syllabus_topics`, `syllabus_module_files`
From: `routes/syllabus.js` (611), `syllabus-data.js` (~700 of static seed content)

## Notes

One of the cleaner boundaries — 6 tables, mostly self-contained, only reaching
out to `batches` and `sessions` for coverage display.

`lib/ai.js` (Gemini topic generation) is called from here and only from here, so
it can live in `infrastructure/clients/` rather than in shared. Revisit if a
second module ever needs the model.

`syllabus-data.js` is required by `database.js` at L853 as `require('./syllabus-data')`
— extensionless, so filename greps miss it. It is seed data, so its destination
is `db/seeds/`, not `src/`.
