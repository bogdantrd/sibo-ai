const { google } = require("googleapis");

const OWN_DOMAINS = ["@sibotherm.com"];
const DEFAULT_FROM_EMAIL = "mail@sibotherm.com";
const IGNORED_SENDERS = [
  "forms-receipts-noreply@google.com",
  "noreply",
  "no-reply",
  "mailer-daemon",
  "@uniprest.ro",
  "@romstal.ro",
  "@blackseasuppliers.ro",
  "@pallex.ro",
  "@bilytrans.ro",
  "@gw-world.com"
];

const SIGNATURE_PLAIN = "---\nsibotherm.com\nFlavius\n0750400196";
const SIGNATURE_HTML = '<br>---<br><a href="https://www.sibotherm.com/">sibotherm.com</a><br>Flavius<br>0750400196';

let labelNameToId = new Map();
let labelIdToName = new Map();
let emailToContactName = new Map();

function createClients(auth) {
  return {
    gmail: google.gmail({ version: "v1", auth }),
    people: google.people({ version: "v1", auth })
  };
}

function repairMojibake(str = "") {
  const input = String(str || "");
  if (!/[ÃÄÅÂÈ]/.test(input)) return input;
  try {
    const decoded = Buffer.from(input, "latin1").toString("utf8");
    return decoded && !decoded.includes("\uFFFD") ? decoded : input;
  } catch {
    return input;
  }
}

function ensureAngleMsgId(val = "") {
  const trimmed = String(val || "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("<") ? trimmed : `<${trimmed}>`;
}

async function syncMetadata(auth) {
  const { gmail, people } = createClients(auth);

  const lRes = await gmail.users.labels.list({ userId: "me" });
  const n2i = new Map();
  const i2n = new Map();
  for (const l of lRes.data.labels || []) {
    n2i.set(l.name, l.id);
    i2n.set(l.id, l.name);
  }
  labelNameToId = n2i;
  labelIdToName = i2n;

  const contactsMap = new Map();
  let pageToken = null;
  do {
    const cRes = await people.people.connections.list({
      resourceName: "people/me",
      pageSize: 1000,
      pageToken,
      personFields: "names,emailAddresses"
    });
    for (const p of cRes.data.connections || []) {
      const displayName = p.names?.[0]?.displayName || "";
      for (const em of p.emailAddresses || []) {
        if (em.value) contactsMap.set(em.value.trim().toLowerCase(), displayName);
      }
    }
    pageToken = cRes.data.nextPageToken;
  } while (pageToken);

  emailToContactName = contactsMap;
  console.log(`✅ [METADATA] ${labelNameToId.size} etichete și ${emailToContactName.size} adrese din agendă sincronizate.`);
}

function getContactByEmail(email) {
  return emailToContactName.get((email || "").trim().toLowerCase()) || "";
}

function getLabelNames(labelIds = []) {
  return labelIds.map(id => labelIdToName.get(id)).filter(Boolean);
}

function parseEmailAddress(headerVal = "") {
  const m = headerVal.match(/<([^>]+)>/);
  return (m ? m[1] : headerVal).trim().toLowerCase();
}

function shouldIgnoreSender(email) {
  if (!email) return true;
  if (OWN_DOMAINS.some(d => email.endsWith(d))) return true;
  return IGNORED_SENDERS.some(p => email.includes(p));
}

function extractBodyText(payload) {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return Buffer.from(payload.body.data, "base64").toString("utf8");
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return Buffer.from(part.body.data, "base64").toString("utf8");
      }
    }
    for (const part of payload.parts) {
      const nested = extractBodyText(part);
      if (nested) return nested;
    }
  }
  if (payload.body?.data) {
    return Buffer.from(payload.body.data, "base64")
      .toString("utf8")
      .replace(/<[^>]+>/g, " ");
  }
  return "";
}

function getHeader(headers = [], name) {
  return headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || "";
}

async function findHistoricalLabelsForSender(gmail, email) {
  const res = await gmail.users.threads.list({
    userId: "me",
    q: `from:${email} has:userlabels`,
    maxResults: 5
  });
  const found = new Set();
  for (const t of res.data.threads || []) {
    const tData = await gmail.users.threads.get({ userId: "me", id: t.id, format: "METADATA" });
    for (const m of tData.data.messages || []) {
      for (const name of getLabelNames(m.labelIds)) found.add(name);
    }
  }
  return [...found];
}

async function applyLabels(gmail, threadId, labelNames) {
  const addLabelIds = [...new Set(labelNames.map(n => labelNameToId.get(n)).filter(Boolean))];
  if (!addLabelIds.length) return;
  await gmail.users.threads.modify({
    userId: "me",
    id: threadId,
    requestBody: { addLabelIds }
  });
}

function buildReplySubject(rawSubject = "") {
  const trimmed = repairMojibake(rawSubject || "").trim();
  if (!trimmed) return "Re:";
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

function stripMarkdownFences(str = "") {
  return str
    .replace(/^```(?:html|text|plain)?\s*\r?\n?/i, "")
    .replace(/\r?\n?```\s*$/i, "")
    .trim();
}

function formatPlainAsHtml(plainText = "") {
  const escaped = plainText
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const withLinks = escaped.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1">$1</a>'
  );
  return withLinks.replace(/\r?\n/g, "<br>");
}

function ensureSignature(text, signature, isHtml = false) {
  const cleaned = (text || "").trim();
  if (!cleaned) return signature;
  if (cleaned.includes("0750400196") || cleaned.includes("sibotherm.com")) {
    return cleaned;
  }
  return isHtml ? `${cleaned}<br>${signature}` : `${cleaned}\n\n${signature}`;
}

async function upsertTechnicalDraft(gmail, {
  threadId,
  lastMessage,
  plainBody = "",
  htmlBody = "",
  includeSignature = true
}) {
  const headers = lastMessage.payload.headers || [];
  const fromEmail = parseEmailAddress(getHeader(headers, "From"));
  const subject = buildReplySubject(getHeader(headers, "Subject") || "");
  const rawMessageId =
    getHeader(headers, "Message-ID") ||
    getHeader(headers, "Message-Id") ||
    getHeader(headers, "message-id");
  const rfcMessageId = ensureAngleMsgId(rawMessageId);
  const existingRefs = getHeader(headers, "References")
    .split(/\s+/)
    .map(ensureAngleMsgId)
    .filter(Boolean);
  const references = [...new Set([...existingRefs, rfcMessageId].filter(Boolean))].join(" ");

  const ccUnique = [
    ...new Set(
      `${getHeader(headers, "To")},${getHeader(headers, "Cc")}`
        .split(",")
        .map(parseEmailAddress)
        .filter(e => e && e.includes("@") && e !== fromEmail && !OWN_DOMAINS.some(d => e.endsWith(d)))
    )
  ];

  const draftsList = await gmail.users.drafts.list({ userId: "me" });
  for (const d of draftsList.data.drafts || []) {
    if (d.message?.threadId === threadId) {
      const fullDraft = await gmail.users.drafts.get({ userId: "me", id: d.id, format: "FULL" });
      const bodyText = extractBodyText(fullDraft.data.message?.payload);
      if (bodyText.includes("0750400196") && bodyText.includes("sibotherm.com")) {
        await gmail.users.drafts.delete({ userId: "me", id: d.id });
      }
    }
  }

  let cleanPlain = stripMarkdownFences(plainBody);
  if (!cleanPlain) {
    cleanPlain = "Revenim cu verificarea tehnică.";
  }
  if (includeSignature) {
    cleanPlain = ensureSignature(cleanPlain, SIGNATURE_PLAIN, false);
  }

  let rawHtmlInner = stripMarkdownFences(htmlBody);
  if (!rawHtmlInner) {
    rawHtmlInner = formatPlainAsHtml(cleanPlain);
  } else if (includeSignature && !rawHtmlInner.includes("0750400196") && !rawHtmlInner.includes("sibotherm.com")) {
    rawHtmlInner = `${rawHtmlInner}${SIGNATURE_HTML}`;
  }

  const normalizedPlain = cleanPlain.replace(/\r?\n/g, "\r\n");
  const normalizedHtml = `<div style="font-family:'Google Sans',Arial,sans-serif;font-size:10pt;color:#222;">${rawHtmlInner.replace(/\r?\n/g, "")}</div>`;

  const boundary = "SIBO_AI_DRAFT_ALT";
  const headerLines = [
    `From: ${DEFAULT_FROM_EMAIL}`,
    `To: ${fromEmail}`,
    ccUnique.length ? `Cc: ${ccUnique.join(", ")}` : "",
    `Subject: ${subject}`,
    rfcMessageId ? `In-Reply-To: ${rfcMessageId}` : "",
    references ? `References: ${references}` : "",
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`
  ].filter(Boolean);

  const mimeMessage = [
    headerLines.join("\r\n"),
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    normalizedPlain,
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "",
    normalizedHtml,
    `--${boundary}--`,
    ""
  ].join("\r\n");

  const raw = Buffer.from(mimeMessage, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  await gmail.users.drafts.create({
    userId: "me",
    requestBody: {
      message: {
        threadId,
        raw
      }
    }
  });
}

module.exports = {
  createClients,
  syncMetadata,
  getContactByEmail,
  getLabelNames,
  parseEmailAddress,
  shouldIgnoreSender,
  extractBodyText,
  getHeader,
  findHistoricalLabelsForSender,
  applyLabels,
  upsertTechnicalDraft
};
