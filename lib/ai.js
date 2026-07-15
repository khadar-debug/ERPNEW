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

module.exports = { generateModuleTopics, extractModulesFromText };
