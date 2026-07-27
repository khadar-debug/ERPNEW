const { GoogleGenAI, Type } = require('@google/genai');

const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const TOPICS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    topics: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ['topics'],
};

async function generateModuleTopics({ courseName, moduleTitle, noOfSessions, hoursPerSession, referenceText }) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not set — AI topic generation is unavailable');
  }

  const referenceBlock = referenceText
    ? `\n\nUse the following reference material (extracted from trainer-uploaded files) to ground the topics in real content:\n"""\n${referenceText.slice(0, 12000)}\n"""`
    : '';

  const response = await client.models.generateContent({
    model: 'gemini-2.5-flash',
    contents:
      `Course: ${courseName}\nModule: ${moduleTitle}\n` +
      `Generate exactly ${noOfSessions} session topics for this module, one topic per training session, each roughly coverable in ${hoursPerSession} hour(s). ` +
      `Order topics so they build progressively. Each topic should be a short, specific title (not a full sentence).` +
      referenceBlock,
    config: {
      responseMimeType: 'application/json',
      responseSchema: TOPICS_SCHEMA,
    },
  });

  const text = response.text;
  if (!text) throw new Error('AI did not return topics');
  const parsed = JSON.parse(text);
  let topics = Array.isArray(parsed.topics) ? parsed.topics.filter(Boolean) : [];

  if (topics.length > noOfSessions) topics = topics.slice(0, noOfSessions);
  while (topics.length < noOfSessions) topics.push(`Session ${topics.length + 1}`);

  return topics;
}

const MODULES_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    modules: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          no_of_sessions: { type: Type.NUMBER },
          topics: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ['title', 'no_of_sessions'],
      },
    },
  },
  required: ['modules'],
};

async function extractModulesFromText({ rawText, courseName }) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not set — template parsing is unavailable');
  }
  if (!rawText || !rawText.trim()) return [];

  const response = await client.models.generateContent({
    model: 'gemini-2.5-flash',
    contents:
      `The following text was extracted from a syllabus template document` +
      (courseName ? ` for the course "${courseName}"` : '') +
      `. Identify each training module it describes, along with its number of sessions and any listed topics.\n\n"""\n${rawText.slice(0, 30000)}\n"""`,
    config: {
      responseMimeType: 'application/json',
      responseSchema: MODULES_SCHEMA,
    },
  });

  const text = response.text;
  if (!text) throw new Error('AI did not return modules');
  const parsed = JSON.parse(text);
  return Array.isArray(parsed.modules) ? parsed.modules : [];
}

// Course-level generation: propose a whole syllabus for a course, either as a set of
// modules (each with its own session topics) or as a single flat list of session topics
// (no module grouping). Uses uploaded reference material when available to ground it.
async function generateCourseModules({ courseName, totalSessions, referenceText, flat }) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not set — AI generation is unavailable');
  }

  const referenceBlock = referenceText && referenceText.trim()
    ? `\n\nBase the structure on this reference material (extracted from uploaded files):\n"""\n${referenceText.slice(0, 20000)}\n"""`
    : '';

  if (flat) {
    const countLine = totalSessions
      ? `Generate exactly ${totalSessions} session topics, one per training session.`
      : `Generate an appropriate number of session topics, one per training session.`;
    const response = await client.models.generateContent({
      model: 'gemini-2.5-flash',
      contents:
        `Course: ${courseName}\n${countLine} Order them so they build progressively. ` +
        `Each topic should be a short, specific title (not a full sentence). Do NOT group them into modules — return a single flat list.` +
        referenceBlock,
      config: { responseMimeType: 'application/json', responseSchema: TOPICS_SCHEMA },
    });
    const text = response.text;
    if (!text) throw new Error('AI did not return topics');
    const parsed = JSON.parse(text);
    let topics = Array.isArray(parsed.topics) ? parsed.topics.filter(Boolean) : [];
    if (totalSessions) {
      if (topics.length > totalSessions) topics = topics.slice(0, totalSessions);
      while (topics.length < totalSessions) topics.push(`Session ${topics.length + 1}`);
    }
    return { flat: true, topics };
  }

  const sessionsLine = totalSessions
    ? `The course runs for about ${totalSessions} session(s) of 1 hour each; distribute sessions across modules so they sum to roughly ${totalSessions}.`
    : '';
  const response = await client.models.generateContent({
    model: 'gemini-2.5-flash',
    contents:
      `Course: ${courseName}\nPropose a training syllabus broken into modules. ` +
      `For each module provide a short title, the number of 1-hour sessions it needs, and the ordered list of session topics (one topic per session). ` +
      sessionsLine + referenceBlock,
    config: { responseMimeType: 'application/json', responseSchema: MODULES_SCHEMA },
  });
  const text = response.text;
  if (!text) throw new Error('AI did not return modules');
  const parsed = JSON.parse(text);
  const modules = Array.isArray(parsed.modules) ? parsed.modules : [];
  return { flat: false, modules };
}

module.exports = { generateModuleTopics, extractModulesFromText, generateCourseModules };
