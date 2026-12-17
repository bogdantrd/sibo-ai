const { google } = require("googleapis");
const { Type } = require("@google/genai");

const DEFAULT_TEMA_SHEET_ID = "1Oy8mjiIIv5LKhw8F2bWbJNAdvOgGZ6ektXKvNFhKrtk";
const TEMA_SHEET_ID = (process.env.TEMA_PROIECT_SHEET_ID || DEFAULT_TEMA_SHEET_ID).trim();

const TEMA_LABELS_TO_APPLY = ["P♨️", "#Co"];

const CORINA_SIGNATURE_PLAIN = "\n\n---\nsibotherm.com\nCorina\n0750476015";
const CORINA_SIGNATURE_HTML =
  '<br><br>---<br><a href="https://www.sibotherm.com/">sibotherm.com</a><br>Corina<br>0750476015';

const SUPPORTED_INLINE_MIMES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif"
]);

const MAX_SINGLE_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_TOTAL_INLINE_BYTES = 18 * 1024 * 1024; // 18 MB
const MAX_INLINE_ATTACHMENTS = 8;

const PROJECT_ALREADY_PAST_INTAKE_RX =
  /(dosar_proiect|parte_scris[ăa]|parte_financiar[ăa]|parte desenat[ăa] proiect|amplasare distribuitoare|factura dvs\s*°\s*proiect)/i;

const EXECUTION_OR_SUPPLY_LABELS = new Set([
  "L♨️", "L🚿", "L⛽", "L🅱️", "L🔥",
  "L.PIF", "L.Rep. de făcut", "L.Rep. rezolvat", "Rep.🅱️",
  "cE⛽", "cE🅱️", "cE🔥", "cM"
]);

let cachedHeaders = [];
let cachedByEmail = new Map();
let lastSheetSyncMs = 0;
let lastForcedSyncMs = 0;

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

function escapeHtml(text = "") {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseCsvRows(csvText = "") {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  const s = String(csvText || "");

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

async function fetchRawSheetRows(oAuth2Client) {
  if (!TEMA_SHEET_ID) return [];

  // 1. Google Sheets API
  try {
    const sheets = google.sheets({ version: "v4", auth: oAuth2Client });
    const meta = await sheets.spreadsheets.get({
      spreadsheetId: TEMA_SHEET_ID,
      fields: "sheets.properties.title"
    });
    const firstSheetTitle = meta.data.sheets?.[0]?.properties?.title || "Răspunsuri la formular 1";
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: TEMA_SHEET_ID,
      range: `'${firstSheetTitle.replace(/'/g, "''")}'!A1:BZ`
    });
    if (Array.isArray(res.data.values) && res.data.values.length > 0) {
      return res.data.values;
    }
  } catch (sheetsErr) {
    console.warn(`⚠️ [TEMA SHEETS API] Încerc fallback Drive/CSV (${sheetsErr.message})`);
  }

  // 2. Google Drive export CSV
  try {
    const drive = google.drive({ version: "v3", auth: oAuth2Client });
    const exported = await drive.files.export(
      { fileId: TEMA_SHEET_ID, mimeType: "text/csv" },
      { responseType: "text" }
    );
    const parsed = parseCsvRows(typeof exported.data === "string" ? exported.data : String(exported.data || ""));
    if (parsed.length > 0) return parsed;
  } catch (driveErr) {
    console.warn(`⚠️ [TEMA DRIVE EXPORT] Încerc fallback URL CSV (${driveErr.message})`);
  }

  // 3. Fallback CSV link partajat
  const csvUrl = `https://docs.google.com/spreadsheets/d/${TEMA_SHEET_ID}/export?format=csv`;
  const resp = await fetch(csvUrl);
  if (!resp.ok) {
    throw new Error(`Nu s-a putut citi tabelul Temă proiect (HTTP ${resp.status})`);
  }
  const csvText = await resp.text();
  return parseCsvRows(csvText);
}

function extractEmailsFromText(text = "") {
  const matches = String(text || "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  return [...new Set(matches.map((e) => e.trim().toLowerCase()))];
}

function parseFormTimestamp(raw = "") {
  const str = String(raw || "").trim();
  if (!str) return null;

  const roMatch = str.match(
    /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/
  );
  if (roMatch) {
    const day = Number(roMatch[1]);
    const month = Number(roMatch[2]);
    const year = Number(roMatch[3]);
    const hour = Number(roMatch[4] || 0);
    const min = Number(roMatch[5] || 0);
    const sec = Number(roMatch[6] || 0);
    const dt = new Date(year, month - 1, day, hour, min, sec);
    if (!Number.isNaN(dt.getTime())) return dt;
  }

  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

function shortenHeader(headerCell = "", colIdx = 0) {
  const firstLine = String(headerCell || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return firstLine || `Coloana ${colIdx + 1}`;
}

async function refreshTemaResponses(oAuth2Client, { force = false } = {}) {
  const now = Date.now();
  if (!force && cachedByEmail.size > 0 && now - lastSheetSyncMs < 180000) {
    return cachedByEmail.size;
  }
  if (force && now - lastForcedSyncMs < 30000 && cachedByEmail.size > 0) {
    return cachedByEmail.size;
  }

  if (force) lastForcedSyncMs = now;

  try {
    const rows = await fetchRawSheetRows(oAuth2Client);
    if (!rows || rows.length < 2) return 0;

    const headers = rows[0].map((h, idx) => shortenHeader(h, idx));
    const nextMap = new Map();

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row) || row.length < 2) continue;

      const emails = extractEmailsFromText(row[1]);
      if (!emails.length) continue;

      const fields = [];
      const byCode = {};

      for (let c = 0; c < headers.length; c++) {
        const label = headers[c];
        const value = String(row[c] || "").trim();
        if (!value) continue;
        fields.push({ label, value });

        const codeMatch = label.match(/^(\d+(?:\.\d+)*)\./);
        if (codeMatch) {
          byCode[codeMatch[1]] = value;
        }
      }

      const entry = {
        rowNumber: r + 1,
        timestampRaw: String(row[0] || "").trim(),
        timestampDate: parseFormTimestamp(row[0]),
        emails,
        fields,
        byCode
      };

      // Rândurile mai noi de la finalul tabelului suprascriu trimiterile mai vechi ale aceluiași client
      for (const em of emails) {
        nextMap.set(em, entry);
      }
    }

    cachedHeaders = headers;
    cachedByEmail = nextMap;
    lastSheetSyncMs = Date.now();
    console.log(`✅ [TEMA PROIECT] ${nextMap.size} adrese sincronizate din formularul Temă proiect IPAT.`);
    return nextMap.size;
  } catch (err) {
    console.warn(`⚠️ [TEMA PROIECT] Eroare la sincronizarea tabelului: ${err.message}`);
    return cachedByEmail.size;
  }
}

function collectParticipantEmails(messages, gmailHelper, senderEmail) {
  const candidates = new Set();
  if (senderEmail) candidates.add(senderEmail.toLowerCase());

  for (const m of messages || []) {
    const headers = m.payload?.headers || [];
    for (const hName of ["From", "To", "Cc", "Reply-To"]) {
      const val = gmailHelper.getHeader(headers, hName);
      for (const em of extractEmailsFromText(val)) {
        if (!em.endsWith("@sibotherm.com")) {
          candidates.add(em);
        }
      }
    }
  }

  return [...candidates];
}

async function findFormEntryForThread(oAuth2Client, participantEmails) {
  await refreshTemaResponses(oAuth2Client, { force: false });

  for (const em of participantEmails) {
    if (cachedByEmail.has(em)) return cachedByEmail.get(em);
  }

  // Dacă tocmai a completat formularul înainte de a trimite mailul, forțăm o reîncărcare rapidă
  await refreshTemaResponses(oAuth2Client, { force: true });
  for (const em of participantEmails) {
    if (cachedByEmail.has(em)) return cachedByEmail.get(em);
  }

  return null;
}

function inferMimeFromFilename(filename = "", fallbackMime = "") {
  const lower = String(filename || "").toLowerCase().trim();
  const mime = String(fallbackMime || "").toLowerCase().trim();

  if (SUPPORTED_INLINE_MIMES.has(mime)) return mime;
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".heic")) return "image/heic";
  if (lower.endsWith(".heif")) return "image/heif";
  return mime || "application/octet-stream";
}

function isLikelySignatureNoise(filename = "", mimeType = "", size = 0) {
  const lower = String(filename || "").toLowerCase();
  if (!lower) return true;
  if (mimeType.startsWith("image/") && size > 0 && size < 14000) {
    if (/^(image\d+|logo|icon|sig|banner|outlook)/i.test(lower)) {
      return true;
    }
  }
  return false;
}

function extractAttachmentsFromPayload(messageId, payload, acc = []) {
  if (!payload) return acc;

  const filename = repairMojibake(String(payload.filename || "").trim());
  const mimeType = inferMimeFromFilename(filename, payload.mimeType);
  const size = Number(payload.body?.size || 0);
  const attachmentId = payload.body?.attachmentId || "";
  const inlineDataB64 = payload.body?.data || "";

  if (filename && (attachmentId || inlineDataB64)) {
    if (!isLikelySignatureNoise(filename, mimeType, size)) {
      acc.push({
        messageId,
        filename,
        mimeType,
        size,
        attachmentId,
        inlineDataB64
      });
    }
  }

  for (const part of payload.parts || []) {
    extractAttachmentsFromPayload(messageId, part, acc);
  }

  return acc;
}

async function gatherClientAttachments(gmail, gmailHelper, nonDraftMessages, senderEmail, currentThreadId) {
  const collected = [];
  const seenKeys = new Set();

  const addFromMessages = (msgs) => {
    for (const m of msgs || []) {
      const labels = m.labelIds || [];
      if (labels.includes("SENT") || labels.includes("DRAFT") || labels.includes("TRASH")) continue;
      const found = extractAttachmentsFromPayload(m.id, m.payload, []);
      for (const att of found) {
        const key = `${att.filename.toLowerCase()}::${att.size}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          collected.push(att);
        }
      }
    }
  };

  addFromMessages(nonDraftMessages);

  // Căutăm și în alte 3 fire recente ale aceluiași client (ex.: a trimis planșele într-un mail separat)
  try {
    const listRes = await gmail.users.threads.list({
      userId: "me",
      q: `from:${senderEmail} has:attachment -in:trash -in:spam newer_than:60d`,
      maxResults: 4
    });
    const otherThreads = (listRes.data.threads || []).filter((t) => t.id && t.id !== currentThreadId);
    for (const t of otherThreads.slice(0, 3)) {
      const tRes = await gmail.users.threads.get({ userId: "me", id: t.id, format: "FULL" });
      addFromMessages(tRes.data.messages || []);
    }
  } catch (err) {
    console.warn(`⚠️ [TEMA ATAȘAMENTE] Nu s-au putut verifica firele paralele: ${err.message}`);
  }

  return collected;
}

async function loadInlinePartsForGemini(gmail, attachments) {
  const inlineParts = [];
  let totalBytes = 0;

  // Prioritizăm PDF-urile și imaginile mai mari (planșe, oferte tâmplărie, buletin)
  const prioritized = [...attachments].sort((a, b) => {
    const aPdf = a.mimeType === "application/pdf" ? 1 : 0;
    const bPdf = b.mimeType === "application/pdf" ? 1 : 0;
    if (aPdf !== bPdf) return bPdf - aPdf;
    return (b.size || 0) - (a.size || 0);
  });

  for (const att of prioritized) {
    if (inlineParts.length >= MAX_INLINE_ATTACHMENTS) break;
    if (!SUPPORTED_INLINE_MIMES.has(att.mimeType)) continue;
    if (att.size > MAX_SINGLE_ATTACHMENT_BYTES) continue;
    if (totalBytes + (att.size || 0) > MAX_TOTAL_INLINE_BYTES) continue;

    try {
      let rawB64Url = att.inlineDataB64;
      if (!rawB64Url && att.attachmentId) {
        const res = await gmail.users.messages.attachments.get({
          userId: "me",
          messageId: att.messageId,
          id: att.attachmentId
        });
        rawB64Url = res.data?.data || "";
      }
      if (!rawB64Url) continue;

      const standardB64 = String(rawB64Url).replace(/-/g, "+").replace(/_/g, "/");
      const approxBytes = Math.floor((standardB64.length * 3) / 4);
      if (approxBytes > MAX_SINGLE_ATTACHMENT_BYTES || totalBytes + approxBytes > MAX_TOTAL_INLINE_BYTES) {
        continue;
      }

      totalBytes += approxBytes;
      inlineParts.push({
        labelPart: { text: `[ATAȘAMENT CLIENT: ${att.filename} (${att.mimeType})]` },
        mediaPart: {
          inlineData: {
            mimeType: att.mimeType,
            data: standardB64
          }
        }
      });
    } catch (dlErr) {
      console.warn(`⚠️ [TEMA ATAȘAMENT] Nu am putut descărca ${att.filename}: ${dlErr.message}`);
    }
  }

  return inlineParts;
}

function buildCorinaBodies(plainCore, htmlCore, isWhatsAppThread) {
  const cleanPlain = String(plainCore || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const cleanHtml = String(htmlCore || "").trim();

  if (isWhatsAppThread) {
    return { replyPlain: cleanPlain, replyHtml: "" };
  }

  return {
    replyPlain: `${cleanPlain}${CORINA_SIGNATURE_PLAIN}`,
    replyHtml: `<div>${cleanHtml}${CORINA_SIGNATURE_HTML}</div>`
  };
}

function renderTemaDraftByDecision(decision, { alreadyConfirmedReceipt, isWhatsAppThread }) {
  const {
    hasPlans,
    hasBillingIdOrAdvance,
    wantsAdvanceWithoutId,
    missingPlanDetails,
    technicalQuestions,
    shortAnswerToClientQuestion
  } = decision;

  const cleanQuestions = (technicalQuestions || [])
    .map((q) => String(q || "").replace(/!/g, ".").trim())
    .filter(Boolean);

  const extraAnswer = String(shortAnswerToClientQuestion || "").replace(/!/g, ".").trim();

  // CAZUL 1: Lipsesc complet planșele de arhitectură
  if (!hasPlans) {
    const plainLines = [];
    const htmlLines = [];

    if (extraAnswer) {
      plainLines.push(extraAnswer, "");
      htmlLines.push(`${escapeHtml(extraAnswer)}<br><br>`);
    }

    const remindId = !hasBillingIdOrAdvance && !wantsAdvanceWithoutId;
    const bodySentence = remindId
      ? "Deocamdată, nu găsim planșele în mailuri (nici în spam). Nu vă grăbim, doar vă asigurăm că suntem în așteptarea lor. Amintim și de copie buletin."
      : "Deocamdată, nu găsim planșele în mailuri (nici în spam). Nu vă grăbim, doar vă asigurăm că suntem în așteptarea lor.";

    plainLines.push(
      "🏠 Planșe (planuri & secțiuni verticale) •",
      bodySentence,
      "",
      "Suntem recunoscători și pentru completarea formularului."
    );

    htmlLines.push(
      "<strong>🏠 Planșe (planuri &amp; secțiuni verticale) •</strong><br>",
      `${escapeHtml(bodySentence)}<br><br>`,
      "Suntem recunoscători și pentru completarea formularului."
    );

    return buildCorinaBodies(plainLines.join("\n"), htmlLines.join(""), isWhatsAppThread);
  }

  // CAZUL 2: Planșele sunt trimise și tehnic sunt complete, dar lipsește DOAR copia de buletin
  if (
    hasPlans &&
    !missingPlanDetails &&
    cleanQuestions.length === 0 &&
    !hasBillingIdOrAdvance &&
    !wantsAdvanceWithoutId
  ) {
    const plainLines = [];
    const htmlLines = [];

    if (extraAnswer) {
      plainLines.push(extraAnswer, "");
      htmlLines.push(`${escapeHtml(extraAnswer)}<br><br>`);
    }

    plainLines.push(
      "🪪 Buletin lipsă •",
      "Nu observăm copia de buletin. Vă rugăm, când aveți puțin timp, să o trimiteți. Vă asigurăm de confidențialitatea datelor.",
      "",
      "plată proiect în avans 100% = nicio copie necesară",
      "",
      "dataprotection.ro (https://www.dataprotection.ro/)",
      "",
      "Vă mulțumim și pentru formular și desene."
    );

    htmlLines.push(
      "<strong>🪪 Buletin lipsă •</strong><br>",
      "Nu observăm copia de buletin. Vă rugăm, când aveți puțin timp, să o trimiteți. Vă asigurăm de confidențialitatea datelor.<br><br>",
      "<em>plată proiect în avans 100% = nicio copie necesară</em><br><br>",
      '<a href="https://www.dataprotection.ro/">dataprotection.ro</a><br><br>',
      "Vă mulțumim și pentru formular și desene."
    );

    return buildCorinaBodies(plainLines.join("\n"), htmlLines.join(""), isWhatsAppThread);
  }

  // CAZUL 3: Există planșe, dar verificarea tehnică (formular + PDF/poze) a găsit elemente lipsă sau neclare
  if (missingPlanDetails || cleanQuestions.length > 0) {
    const allItems = [];
    if (missingPlanDetails && String(missingPlanDetails).trim()) {
      allItems.push(String(missingPlanDetails).replace(/!/g, ".").trim());
    }
    for (const q of cleanQuestions) {
      if (!allItems.includes(q)) allItems.push(q);
    }
    if (!hasBillingIdOrAdvance && !wantsAdvanceWithoutId) {
      allItems.push(
        "Copia de buletin pentru facturare (sau ne puteți confirma varianta cu plata proiectului în avans 100%, caz în care nu mai este necesară copia CI)."
      );
    }

    const plainLines = [];
    const htmlLines = [];

    if (extraAnswer) {
      plainLines.push(extraAnswer, "");
      htmlLines.push(`${escapeHtml(extraAnswer)}<br><br>`);
    }

    plainLines.push("ℹ️ V-am ruga să completați următoarele.");
    htmlLines.push("<strong>ℹ️ V-am ruga să completați următoarele.</strong><br>");

    allItems.forEach((item, idx) => {
      const prefix = allItems.length > 1 ? `${idx + 1}. ` : "° ";
      plainLines.push(`${prefix}${item}`);
      htmlLines.push(`${escapeHtml(prefix + item)}<br>`);
    });

    plainLines.push("", "Vom fi recunoscători pentru răspunsurile dvs.");
    htmlLines.push("<br>Vom fi recunoscători pentru răspunsurile dvs.");

    return buildCorinaBodies(plainLines.join("\n"), htmlLines.join(""), isWhatsAppThread);
  }

  // CAZUL 4: Toate documentele și datele tehnice sunt complete
  if (alreadyConfirmedReceipt) {
    const plainShort = extraAnswer
      ? `${extraAnswer}\n\nMulțumim pentru detalii. Revenim cu întrebări dacă avem neclarități.`
      : "Mulțumim pentru detalii. Revenim cu întrebări dacă avem neclarități.";
    const htmlShort = extraAnswer
      ? `${escapeHtml(extraAnswer)}<br><br>Mulțumim pentru detalii. Revenim cu întrebări dacă avem neclarități.`
      : "Mulțumim pentru detalii. Revenim cu întrebări dacă avem neclarități.";
    return buildCorinaBodies(plainShort, htmlShort, isWhatsAppThread);
  }

  const plainComplete = [];
  const htmlComplete = [];

  if (extraAnswer) {
    plainComplete.push(extraAnswer, "");
    htmlComplete.push(`${escapeHtml(extraAnswer)}<br><br>`);
  }

  plainComplete.push(
    "✅ Am primit datele dvs •",
    "În timpul lucrului, dacă apar nelămuriri, vom deranja cu un mail. Între timp, dacă e cazul pentru suport tehnic, vă rugăm să ne scrieți.",
    "Dacă informațiile primite sunt complete, estimăm să predăm partea scrisă în 7 zile lucrătoare. Iar, partea desenată o trimitem după 5 zile lucrătoare de la plată.",
    "",
    "Încurajăm clienții să folosească și AI-ul nostru tehnic SiboGPT (https://www.sibotherm.com/SiboGPT/), disponibil 24/7."
  );

  htmlComplete.push(
    "<strong>✅ Am primit datele dvs •</strong><br>",
    "În timpul lucrului, dacă apar nelămuriri, vom deranja cu un mail. Între timp, dacă e cazul pentru suport tehnic, vă rugăm să ne scrieți.<br>",
    "Dacă informațiile primite sunt complete, estimăm să predăm partea scrisă în 7 zile lucrătoare. Iar, partea desenată o trimitem după 5 zile lucrătoare de la plată.<br><br>",
    'Încurajăm clienții să folosească și AI-ul nostru tehnic <a href="https://www.sibotherm.com/SiboGPT/">SiboGPT</a>, disponibil 24/7.'
  );

  if (wantsAdvanceWithoutId && !hasBillingIdOrAdvance) {
    plainComplete.push("", "Revenim cu factura pentru proiect.");
    htmlComplete.push("<br><br>Revenim cu factura pentru proiect.");
  }

  plainComplete.push("", "Vă mulțumim.");
  htmlComplete.push("<br><br>Vă mulțumim.");

  return buildCorinaBodies(plainComplete.join("\n"), htmlComplete.join(""), isWhatsAppThread);
}

function shouldSkipBecauseProjectPastIntake(nonDraftMessages, threadLabelSet, formEntry, latestClientText) {
  // 1. Dacă pe acest fir s-a predat deja proiectul sau s-a ajuns la amplasarea distribuitoarelor,
  // lăsăm Pasul 1 (suport tehnic SiboGPT) să preia întrebările beneficiarului.
  for (const m of nonDraftMessages) {
    if (!(m.labelIds || []).includes("SENT")) continue;
    const body = repairMojibake(String(m._extractedText || ""));
    if (PROJECT_ALREADY_PAST_INTAKE_RX.test(body)) {
      return true;
    }
  }

  const ageDays = formEntry.timestampDate
    ? (Date.now() - formEntry.timestampDate.getTime()) / (1000 * 60 * 60 * 24)
    : 0;

  // 2. Dacă beneficiarul are deja etichete de lucrare/echipamente livrate și formularul e mai vechi de 21 zile
  const hasExecutionLabels = [...threadLabelSet].some(
    (l) => EXECUTION_OR_SUPPLY_LABELS.has(l) || l.startsWith("cM/")
  );
  if (hasExecutionLabels && ageDays > 21) {
    return true;
  }

  // 3. Dacă formularul este mai vechi de 45 zile și mesajul actual nu se referă la temă/planșe/buletin
  const looksLikeThemeFollowup =
    /\b(formular\w*|tem[ăa]\b|plan\w*|schi[țt]\w*|sec[țt]iun\w*|buletin\w*|copie ci\b|t[âa]mpl[ăa]ri\w*|termopan\w*|ferestr\w*|izola[țt]\w*|cot[ăe]\w*)\b/i.test(
      latestClientText
    );
  if (ageDays > 45 && !threadLabelSet.has("#Co") && !looksLikeThemeFollowup) {
    return true;
  }

  return false;
}

async function analyzeTemaWithGemini({ ai, formEntry, threadTranscript, attachmentCatalog, inlineParts }) {
  const formSummary = formEntry.fields
    .map((f) => `• ${f.label}: ${f.value}`)
    .join("\n");

  const attachmentSummary = attachmentCatalog.length
    ? attachmentCatalog
        .map((a) => `- ${a.filename} (${a.mimeType}, ${Math.round((a.size || 0) / 1024)} KB)`)
        .join("\n")
    : "(niciun fișier atașat găsit în mailurile clientului)";

  const systemInstruction = `Ești inginerul verificator Sibotherm (echipa Proiectare / Corina) și verifici Tema de proiect IPAT (formularul completat în Google Sheets + mesajele pe email + atașamentele PDF/imagini ale clientului).

REGULI DE VERIFICARE:
1. Documente obligatorii:
   - hasPlans = true DOAR dacă există atașate planuri/schițe ale clădirii (PDF, imagini, DWG/arhivă sau link Drive explicit cu planșe în text). Dacă a atașat doar buletinul sau o ofertă fără planuri de arhitectură, hasPlans = false.
   - Verifică dacă în atașamente există planuri pentru TOATE nivelurile încălzite declarate în formular la 1.5 și 3.5 (ex.: dacă are P+E sau P+M încălzit integral și a atașat doar Plan Parter, notează în missingPlanDetails nivelul care lipsește).
   - hasBillingIdOrAdvance = true dacă în atașamente/text există copia de buletin (CI / pașaport — verifică vizual imaginile/PDF-urile fără nume sugestiv!), datele complete de facturare pe firmă (CUI / certificat înregistrare), SAU dacă a plătit deja factura.
   - wantsAdvanceWithoutId = true dacă la punctul 1.1 din formular a ales varianta cu plata înainte de predare („plătesc înainte de predare”) SAU în email a cerut plata proiectului în avans 100% fără copie de buletin.

2. Verificare tehnică încrucișată (DOAR când hasPlans = true):
   Analizează cu atenție formularul + textul din emailuri + conținutul vizual al planșelor PDF/imagini și adaugă în technicalQuestions STRICT informațiile esențiale pentru calculul termic care LIPSESC cu adevărat din toate cele 3 surse:
   - Cote încăperi: dacă pe planșe/schițe NU apar cotele (lungime × lățime) sau ariile lizibile ale încăperilor, ori la 8.2 clientul menționează modificări fără dimensiuni clare.
   - Înălțimi utile niveluri (secțiune verticală): dacă NU există planșă de secțiune verticală în atașamente ȘI nici în formular (8.3) sau email nu sunt scrise înălțimile utile Hu pe fiecare nivel încălzit (la mansardă Hmin și Hmax), sau apar semne de tip „XXX”.
   - Dimensiuni ferestre și uși exterioare: dacă pe planuri și în oferta de tâmplărie nu se pot identifica dimensiunile (lățime × înălțime) ale ferestrelor/ușilor exterioare sau corespondența lor pe încăperi.
   - Calitate termică tâmplărie (7.4): dacă la 7.4 clientul a bifat „Trimit oferta pe mail”, dar oferta de tâmplărie NU se regăsește în atașamente și nu a scris nici profilul/numărul de foi de sticlă, cere oferta promisă sau marca/modelul (ori confirmarea că putem considera „ferestre de calitate medie”).
   - Orientare puncte cardinale (1.8): dacă la 1.8 a bifat „Se vede pe planuri”, dar pe nicio planșă atașată nu apare săgeata Nord (N) și nici în text nu este indicat un punct cardinal, cere un reper simplu (ex. pe ce latură sau la ce încăpere este Nordul ori Sudul).
   - Stratificații anvelopă (7.2.1–7.3.3, 7.1.3): dacă pentru pereții exteriori sau acoperișul/planșeul ultimului nivel încălzit lipsește complet grosimea/tipul zidăriei ori al termoizolației (sau a rămas necompletat / „nu știu” fără detalii pe planșe).
   - Incompatibilități critice: doar dacă apar explicit în formular/mail (ex.: centrală pe gaz amplasată direct în garaj necompartimentat, termoșemineu cu serpentină/puffer, sau distribuitor unic la demisol pentru parter/etaj).

3. Stil obligatoriu pentru technicalQuestions și shortAnswerToClientQuestion:
   - NU inventa întrebări dacă informația există deja pe planșe, în email sau în formular (de ex. dacă a bifat „Propune Sibotherm” la distribuitoare sau la XPS, NU îl întreba din nou unde pune distribuitoarele — propunerea o trimitem noi ulterior).
   - Formulează întrebările scurt, politicos, exclusiv cu „dvs.”, ghilimele românești „”, fără semnul exclamării (!), fără „păi”, „ani de zile”, „mai exact”.
   - Completează shortAnswerToClientQuestion DOAR dacă în ultimul email clientul a pus o întrebare directă legată de comandă/proiect (ex. dacă mai trebuie alt formular pentru PdC — nu, dimensionarea sursei este inclusă în proiectul IPAT). Altfel lasă "" gol.`;

  const contents = [
    {
      role: "user",
      parts: [
        {
          text: `RĂSPUNSURI FORMULAR TEMĂ PROIECT IPAT (marcaj timp: ${formEntry.timestampRaw}):\n${formSummary}\n\nFIȘIERE ATAȘATE DE CLIENT:\n${attachmentSummary}\n\nCONVERSAȚIE EMAIL:\n${threadTranscript}`
        },
        ...inlineParts.flatMap((p) => [p.labelPart, p.mediaPart])
      ]
    }
  ];

  const schema = {
    type: Type.OBJECT,
    properties: {
      hasPlans: { type: Type.BOOLEAN },
      hasBillingIdOrAdvance: { type: Type.BOOLEAN },
      wantsAdvanceWithoutId: { type: Type.BOOLEAN },
      missingPlanDetails: { type: Type.STRING },
      technicalQuestions: { type: Type.ARRAY, items: { type: Type.STRING } },
      shortAnswerToClientQuestion: { type: Type.STRING }
    },
    required: [
      "hasPlans",
      "hasBillingIdOrAdvance",
      "wantsAdvanceWithoutId",
      "missingPlanDetails",
      "technicalQuestions",
      "shortAnswerToClientQuestion"
    ]
  };

  const primaryModel = process.env.GEMINI_MODEL || "gemini-2.5-pro";
  let res;
  try {
    res = await ai.models.generateContent({
      model: primaryModel,
      contents,
      config: {
        systemInstruction,
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: schema
      }
    });
  } catch (err) {
    console.warn(`⚠️ [TEMA GEMINI] Fallback pe gemini-2.5-flash (${err.message})`);
    res = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents,
      config: {
        systemInstruction,
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: schema
      }
    });
  }

  const jsonMatch = String(res.text || "").match(/\{[\s\S]*\}/);
  return JSON.parse(jsonMatch ? jsonMatch[0] : res.text);
}

async function tryHandleTemaProiectThread({
  oAuth2Client,
  gmail,
  gmailHelper,
  ai,
  threadId,
  nonDraftMessages,
  lastRealMsg,
  senderEmail,
  subject,
  threadLabelSet,
  isWhatsAppThread
}) {
  const participantEmails = collectParticipantEmails(nonDraftMessages, gmailHelper, senderEmail);
  const formEntry = await findFormEntryForThread(oAuth2Client, participantEmails);

  if (!formEntry) {
    return { handled: false };
  }

  // Extragem textele mesajelor o singură dată
  let alreadyConfirmedReceipt = false;
  for (const m of nonDraftMessages) {
    m._extractedText = repairMojibake(gmailHelper.extractBodyText(m.payload)).trim();
    if ((m.labelIds || []).includes("SENT") && /am primit datele dvs/i.test(m._extractedText)) {
      alreadyConfirmedReceipt = true;
    }
  }

  const latestClientText = lastRealMsg._extractedText || "";

  if (shouldSkipBecauseProjectPastIntake(nonDraftMessages, threadLabelSet, formEntry, latestClientText)) {
    console.log(
      `ℹ️ [TEMA PROIECT] Proiectul pentru ${senderEmail} a trecut deja de faza de preluare temă; continui pe Pasul 1.`
    );
    return { handled: false };
  }

  console.log(
    `📐 [TEMA PROIECT] Formular găsit (rândul ${formEntry.rowNumber}, ${formEntry.timestampRaw}) pentru ${senderEmail}. Verific documentele și datele tehnice...`
  );

  const attachments = await gatherClientAttachments(
    gmail,
    gmailHelper,
    nonDraftMessages,
    senderEmail,
    threadId
  );
  const inlineParts = await loadInlinePartsForGemini(gmail, attachments);

  const threadTranscript = nonDraftMessages
    .slice(-8)
    .map((m) => {
      const from = gmailHelper.getHeader(m.payload.headers, "From");
      const date = gmailHelper.getHeader(m.payload.headers, "Date");
      return `[${date}] ${from}:\n${(m._extractedText || "").slice(0, 3500)}`;
    })
    .join("\n\n---\n\n");

  const decision = await analyzeTemaWithGemini({
    ai,
    formEntry,
    threadTranscript,
    attachmentCatalog: attachments,
    inlineParts
  });

  const bodies = renderTemaDraftByDecision(decision, {
    alreadyConfirmedReceipt,
    isWhatsAppThread
  });

  // Aplicăm etichetele P♨️ și #Co pe fir (inclusiv pe mesajul nou intrat)
  const lastMsgLabelNames = new Set(gmailHelper.getLabelNames(lastRealMsg.labelIds));
  const labelsToEnsure = TEMA_LABELS_TO_APPLY.filter(
    (lbl) => !threadLabelSet.has(lbl) || !lastMsgLabelNames.has(lbl)
  );
  if (labelsToEnsure.length > 0) {
    await gmailHelper.applyLabels(gmail, threadId, labelsToEnsure);
    console.log(`🏷️ [ETICHETE TEMĂ] Aplicat pe firul ${senderEmail}: ${labelsToEnsure.join(", ")}`);
  }

  await gmailHelper.upsertTechnicalDraft(gmail, {
    threadId,
    lastMessage: lastRealMsg,
    plainBody: bodies.replyPlain,
    htmlBody: isWhatsAppThread ? "" : bodies.replyHtml,
    includeSignature: false
  });

  console.log(
    `📝 [CIORNĂ TEMĂ PROIECT] Salvată în firul ${threadId} pentru ${senderEmail} (planșe=${decision.hasPlans}, CI/avans=${decision.hasBillingIdOrAdvance || decision.wantsAdvanceWithoutId}, întrebări=${(decision.technicalQuestions || []).length})`
  );

  return {
    handled: true,
    result: {
      status: "tema_proiect_draft_created",
      senderEmail,
      subject,
      formRow: formEntry.rowNumber,
      hasPlans: decision.hasPlans,
      hasBillingIdOrAdvance: decision.hasBillingIdOrAdvance || decision.wantsAdvanceWithoutId,
      technicalQuestionsCount: (decision.technicalQuestions || []).length
    }
  };
}

module.exports = {
  refreshTemaResponses,
  tryHandleTemaProiectThread
};
