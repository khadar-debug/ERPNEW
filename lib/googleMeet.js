const { google } = require('googleapis');

function isConfigured() {
  return Boolean(process.env.GOOGLE_CALENDAR_CLIENT_ID && process.env.GOOGLE_CALENDAR_CLIENT_SECRET && process.env.GOOGLE_CALENDAR_REFRESH_TOKEN);
}

function getCalendarClient() {
  if (!isConfigured()) {
    throw new Error('Google Calendar is not configured — set GOOGLE_CALENDAR_CLIENT_ID, GOOGLE_CALENDAR_CLIENT_SECRET, GOOGLE_CALENDAR_REFRESH_TOKEN in .env');
  }
  const auth = new google.auth.OAuth2(process.env.GOOGLE_CALENDAR_CLIENT_ID, process.env.GOOGLE_CALENDAR_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: process.env.GOOGLE_CALENDAR_REFRESH_TOKEN });
  return google.calendar({ version: 'v3', auth });
}

// Creates a Calendar event with an attached Google Meet link. `recurrence`, if given,
// is an array of RRULE strings (e.g. ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260930T000000Z']).
async function createMeetLink({ summary, description, startDateTime, endDateTime, timeZone, recurrence }) {
  const calendar = getCalendarClient();
  const calendarId = process.env.GOOGLE_CALENDAR_ID || 'primary';

  const { data } = await calendar.events.insert({
    calendarId,
    conferenceDataVersion: 1,
    requestBody: {
      summary,
      description,
      start: { dateTime: startDateTime, timeZone: timeZone || 'Asia/Kolkata' },
      end: { dateTime: endDateTime, timeZone: timeZone || 'Asia/Kolkata' },
      recurrence: recurrence || undefined,
      conferenceData: {
        createRequest: {
          requestId: `meet-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      },
    },
  });

  return { meetLink: data.hangoutLink, eventId: data.id, eventLink: data.htmlLink };
}

module.exports = { createMeetLink, isConfigured };
