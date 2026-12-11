require('dotenv').config();
const { google } = require('googleapis');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { querySiboGptMcp } = require('./sibogptMcp');

const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 15000);
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const SIGNATURE = '\n\n---\nsibotherm.com\nFlavius\n0750400196';

const genAI = process.env.GEMINI_API_KEY
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  : null;

function getOAuth2Client() {
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
  oauth2Client.setCredentials({
    refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
  });
  return oauth2Client;
}

function decodeBase64Url(str = '') {
  if (!str) return '';
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function stripHtml(html = '') {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractBodyFromPayload(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return stripHtml(decodeBase64Url(payload.body.data));
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractBodyFromPayload(part);
      if (nested) return nested;
    }
  }
  return payload.body?.data ? decodeBase64Url(payload.body.data) : '';
}

function getHeader(headers = [], name = '') {
  const target = name.toLowerCase();
  const found = headers.find((h) => (h.name || '').toLowerCase() === target);
  return found ? found.value : '';
}

function extractMainQuestion(rawText = '') {
  const cleaned = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .split(/\nOn .{1,120} wrote:\n/i)[0]
    .split(/\nÎn data de .{1,120} a scris:\n/i)[0]
    .split(/\n-{2,}\s*\n/)[0]
    .trim();

  const nonQuoteLines = cleaned
    .split('\n')
    .filter((line) => !line.trim().startsWith('>'))
    .join('\n')
    .trim();

  return (nonQuoteLines || cleaned).slice(0, 2000).trim();
}

function formatDirectCopyPasteReply(rawReply = '') {
  let text = String(rawReply || '').trim();
  if (!text) return '';

  // Păstrăm răspunsul din SiboGPT cât mai fidel, curățând doar tag-uri HTML dacă apar
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!/sibotherm\.com/i.test(text) && !/0750400196/i.test(text)) {
    text = `${text}${SIGNATURE}`;
  }

  return text;
}

async function generateFallbackWithGemini(question, subject = '') {
  if (!genAI) {
    throw new Error('GEMINI_API_KEY nu este configurat pentru fallback.');
  }
  const model = genAI.getGenerativeModel({ model: GEMINI_MODEL });
  const prompt = [
    'Răspunde scurt, clar și politicos cu „dumneavoastră/dvs.”, în limba română, strict pe baza cunoștințelor tehnice despre pompe de căldură și încălzire în pardoseală.',
    'Nu inventa cote, cabluri, siguranțe sau proceduri dacă nu ești sigur.',
    subject ? `Subiect: ${subject}` : '',
    `Întrebare: ${question}`,
    'Încheie cu semnătura:',
    '---',
    'sibotherm.com',
    'Flavius',
    '0750400196',
  ]
    .filter(Boolean)
    .join('\n');

  const result = await model.generateContent(prompt);
  const responseText = result?.response?.text?.() || '';
  return formatDirectCopyPasteReply(responseText);
}

async function buildTechnicalReply
