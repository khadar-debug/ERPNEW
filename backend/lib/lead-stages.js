// Lead stages, defined once for every route that reads or writes leads.stage.
//
// 'enquiry' is a NEW, untriaged lead: it is what the website form, QR forms, Excel import
// and the New Lead form's default all create. Until migration 0010 the Leads screen
// labelled that same value "Not Interested", so a lead nobody had called yet and a lead
// somebody had ruled out were indistinguishable — and hiding "Not Interested" from
// Follow-up Due would have hidden every fresh enquiry with it. Not Interested is now a
// stage of its own.
//
// CLOSED stages are finished: they never appear in Follow-up Due, never count as active,
// and never carry a next follow-up date (every write path clears next_contact on close).

const LEAD_STAGES = ['enquiry', 'lead', 'hot-lead', 'converted', 'not-interested'];
const CLOSED_STAGES = ['converted', 'not-interested'];
const OPEN_STAGES = LEAD_STAGES.filter(s => !CLOSED_STAGES.includes(s));

// For inlining into SQL. Built only from the constants above, never from input.
const CLOSED_STAGES_SQL = CLOSED_STAGES.map(s => `'${s}'`).join(',');

function isClosedStage(stage) {
  return CLOSED_STAGES.includes(stage);
}

// Accepts a stage value or what a person would type for one ("Not Interested",
// "hot_lead", " Hot Lead ") and returns the stored value, or null if it is not a stage.
// Excel imports used to lowercase whatever the sheet said and store it verbatim.
const STAGE_ALIASES = {
  'enquiry': 'enquiry',
  'new': 'enquiry',
  'lead': 'lead',
  'hot lead': 'hot-lead',
  'converted': 'converted',
  'not interested': 'not-interested',
};
function normalizeStage(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  return STAGE_ALIASES[key] || null;
}

module.exports = { LEAD_STAGES, CLOSED_STAGES, OPEN_STAGES, CLOSED_STAGES_SQL, isClosedStage, normalizeStage };
