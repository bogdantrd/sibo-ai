const { google } = require("googleapis");
const { Type } = require("@google/genai");

const SUPPORTED_INLINE_MIMES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif"
]);

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024; // 8 MB per fișier
const MAX_TOTAL_BYTES = 14 * 1024 * 1024;
const MAX_PAYMENT_ATTACHMENTS = 4;

// Excludem folderele generice din șabloane (ex.: Poze montaj distribuitor)
const GENERIC_SHARED_FOLDER_IDS = new Set([
  "1xo7iRhBMd0j_fvHdB8oHgeLeTMlBoLoI"
]);

const PAYMENT_TEXT_HINT_RX =
  /\b(plat[aăe]|pl[ăa]tit\w*|pl[ăa]ți\w*|achitat\w*|virat\w*|virament\w*|transfer\w*|ordin\s+de\s+plat[ăa]|op\b|op-ul\b|dovad[aă]|confirmare\w*\s+pl[ăa]t\w*|chitan[țt]\w*|extras\w*|tranzac[țt]i\w*|factur\w*|revolut|home\s*bank|bt\s*pay)\b/i;

const CLEAR_COMPLETED_PAYMENT_RX =
  /\b(achitat|am\s+pl[ăa]tit|pl[ăa]tit\s+factura|am\s+efectuat\s+pl[ăa][țt]i\w*|dovada\s+pl[ăa][țt]ii|confirmarea\s+pl[ăa][țt]ii|ata[șs]ez\s+op\b|ata[șs]at\s+op\b|ordin(?:ul)?\s+de\s+plat[ăa])\b/i;

const FUTURE_OR_UNPAID_RX =
  /\b(voi\s+pl[ăa]ti|vom\s+pl[ăa]ti|voi\s+achita|o\s+s[ăa]\s+pl[ăa]t\w*|o\s+s[ăa]\s+achit\w*|pl[ăa]tesc\s+m[âa]ine|achit\s+m[âa]ine|achit\s+cash|pl[ăa]tesc\s+cash|c[âa]t\s+este\s+de\s+plat[ăa]|trimite[țt]i\s+factura|a[șs]tept\s+factura)\b/i;

const SENT_INVOICE_HINT_RX =
  /(factura\s+dvs|facturile\s+dvs|ata[șs][aă]m\s+factura|ata[șs]at\s+factura|trimitem\s+factura|descriere\s+plat[ăa]|link\s+de\s+plat[ăa]|valoare:\s*\d|ro\d{2}[a-z]{4}\d{10,}|\b(therm|spl0|optim\d|work\d|design\d)\d*\b)/i;

const ALREADY_THANKED_PAYMENT_RX =
  /(mul[țt]umim\s+(mult\s+)?pentru\s+plata|suntem\s+recunosc[ăa]tori\s+pentru\s+plata)/i;

const MOBILE_SIGNATURE_LINES_RX =
  /^[ \t]*(?:Yahoo Mail:\s*(?:Search,\s*organi[sz]e,\s*conquer|C[ăa]uta[țt]i,\s*organiza[țt]i,\s*cuceri[țt]i).*|Sent from (?:Yahoo Mail|my iPhone|my iPad|my Galaxy|Samsung\b|Outlook\b).*|Trimis (?:de pe|din) (?:iPhone|iPad|Yahoo Mail|Samsung|Android|Outlook|telefonul).*|Get Outlook for (?:iOS|Android).*)$/gim;

const TABLE_OPEN_HTML =
  '<div dir="ltr"><table cellspacing="0" cellpadding="0" dir="ltr" style="table-layout:fixed;font-size:10pt;font-family:Arial,sans-serif;width:0px"><colgroup><col width="600"></colgroup><tbody>';
const TABLE_CLOSE_HTML = "</tbody></table></div>";

const HEADER_TD_STYLE =
  'vertical-align:middle;background-color:rgb(238,247,227);font-family:"Google Sans",Arial,sans-serif;font-size:12pt;overflow:hidden;padding:2px 3px';
const BODY_TD_STYLE =
  'vertical-align:middle;font-family:"Google Sans",Arial,sans-serif;font-size:10pt;overflow:hidden;padding:2px 3px';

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

function cleanClientPaymentText(text = "") {
  let raw = repairMojibake(String(text || "")).replace(/\r\n/g, "\n");

  const quoteSplitPatterns = [
    /(?:^|\n)[ \t]*On\s+[\s\S]{5,320}?\bwrote:\s*(?:\n|$)/i,
    /(?:^|\n)[ \t]*(?:În|Pe|La)\s+[\s\S]{5,320}?\ba scris:\s*(?:\n|$)/i,
    /(?:^|\n)[ \t]*[^\n]{5,240}?\ba scris:\s*(?:\n|$)/i,
    /(?:^|\n)[ \t]*-{2,}\s*(?:Original Message|Mesaj original|Forwarded message|Mesaj redirecționat)\s*-{2,}/i,
    /(?:^|\n)[ \t]*(?:From|De la|Expeditor):\s+[^\n]+\n[ \t]*(?:Sent|Date|Trimis|Data|To|Către):\s+/i
  ];

  for (const rx of quoteSplitPatterns) {
    const match = rx.exec(raw);
    if (match) {
      raw = raw.slice(0, match.index);
    }
  }

  raw = raw.replace(MOBILE_SIGNATURE_LINES_RX, "");

  return raw
    .split("\n")
    .filter((line) => !line.trim().startsWith(">"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractEmailsFromText(text = "") {
  const matches =
    String(text || "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  return [...new Set(matches.map((e) => e.trim().toLowerCase()))];
}

function resolveAuthClient(gmail, explicitAuth = null) {
  if (explicitAuth) return explicitAuth;
  if (gmail?.context?._options?.auth) return gmail.context._options.auth;

  if (
    process.env.GMAIL_CLIENT_ID &&
    process.env.GMAIL_CLIENT_SECRET &&
    process.env.GMAIL_REFRESH_TOKEN
  ) {
    const client = new google.auth.OAuth2(
      process.env.GMAIL_CLIENT_ID,
      process.env.GMAIL_CLIENT_SECRET,
      process.env.GMAIL_REDIRECT_URI || "https://developers.google.com/oauthplayground"
    );
    client.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
    return client;
  }
  return null;
}

function escapeDriveQueryValue(val = "") {
  return String(val || "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'");
}

function normalizeDriveFolderUrl(folderId = "", webViewLink = "") {
  const cleanId = String(folderId || "").trim();
  if (cleanId) {
    return `https://drive.google.com/drive/folders/${cleanId}?usp=drive_link`;
  }
  return String(webViewLink || "").trim();
}

function pickBestClientFolder(folders = [], email = "") {
  const targetEmail = String(email || "").toLowerCase();
  const matching = folders.filter(
    (f) =>
      !GENERIC_SHARED_FOLDER_IDS.has(f.id) &&
      String(f.name || "").toLowerCase().includes(targetEmail)
  );
  if (!matching.length) return null;

  // Prioritatea 1: dosarul cu "@ mail_om oraș pdc" (începe cu @)
  const atPrefixFolder = matching.find((f) => String(f.name || "").trim().startsWith("@"));
  if (atPrefixFolder) return atPrefixFolder;

  // Prioritatea 2: dosar cu cod de proiect/lucrare (P26, LP26, LPdC26...)
  const codedFolder = matching.find((f) =>
    /^(?:@|\s*(?:LPdC|LP|L|P|PdC|PS|PM|VBpdc)\d{2})\b/i.test(String(f.name || "").trim())
  );
  if (codedFolder) return codedFolder;

  return matching[0];
}

async function findClientDriveFolderUrl({
  auth,
  candidateEmails = [],
  fallbackThreadFolderUrl = ""
}) {
  if (!auth) return fallbackThreadFolderUrl || "";

  try {
    const drive = google.drive({ version: "v3", auth });

    for (const rawEmail of candidateEmails) {
      const email = String(rawEmail || "").trim().toLowerCase();
      if (!email || email.endsWith("@sibotherm.com")) continue;

      const listRes = await drive.files.list({
        q: `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name contains '${escapeDriveQueryValue(email)}'`,
        orderBy: "modifiedTime desc",
        pageSize: 20,
        fields: "files(id, name, webViewLink, modifiedTime)",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true
      });

      let chosen = pickBestClientFolder(listRes.data.files || [], email);

      if (!chosen) {
        const localPart = email.split("@")[0] || "";
        if (localPart.length >= 4) {
          const fallbackRes = await drive.files.list({
            q: `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name contains '${escapeDriveQueryValue(localPart)}'`,
            orderBy: "modifiedTime desc",
            pageSize: 25,
            fields: "files(id, name, webViewLink, modifiedTime)",
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
          });
          chosen = pickBestClientFolder(fallbackRes.data.files || [], email);
        }
      }

      if (chosen?.id) {
        const url = normalizeDriveFolderUrl(chosen.id, chosen.webViewLink);
        console.log(`📁 [DOSAR CLIENT DRIVE] Găsit „${chosen.name}” -> ${url}`);
        return url;
      }
    }
  } catch (err) {
    console.warn(`⚠️ [DOSAR CLIENT DRIVE] Eroare la căutarea în Drive (${err.message})`);
  }

  return fallbackThreadFolderUrl || "";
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

function extractAttachmentsFromPayload(messageId, payload, acc = []) {
  if (!payload) return acc;

  const filename = repairMojibake(String(payload.filename || "").trim());
  const mimeType = inferMimeFromFilename(filename, payload.mimeType);
  const size = Number(payload.body?.size || 0);
  const attachmentId = payload.body?.attachmentId || "";
  const inlineDataB64 = payload.body?.data || "";

  if (filename && (attachmentId || inlineDataB64)) {
    const isTinySignatureImg =
      mimeType.startsWith("image/") &&
      size > 0 &&
      size < 12000 &&
      /^(image\d+|logo|icon|sig|banner|outlook)/i.test(filename);

    if (!isTinySignatureImg) {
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

function decodePartBody(part) {
  if (!part?.body?.data) return "";
  try {
    const b64 = String(part.body.data).replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function collectRawTextAndHtmlFromPayload(payload, chunks = []) {
  if (!payload) return chunks;
  const mime = String(payload.mimeType || "").toLowerCase();
  if (mime === "text/plain" || mime === "text/html") {
    const decoded = decodePartBody(payload);
    if (decoded) chunks.push(decoded);
  }
  for (const p of payload.parts || []) {
    collectRawTextAndHtmlFromPayload(p, chunks);
  }
  return chunks;
}

function extractDriveFolderUrlFromSentMessages(messages = []) {
  let secondaryFolderId = "";

  // Căutăm de la cel mai nou mesaj SENT spre cel mai vechi, prioritizând linkurile pe „dosar_proiect” / „Dosar_proiect...”
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!(m.labelIds || []).includes("SENT")) continue;
    const combined = collectRawTextAndHtmlFromPayload(m.payload, []).join("\n");

    const anchorRx =
      /<a\b[^>]*href=["']https:\/\/drive\.google\.com\/drive\/folders\/([a-zA-Z0-9_-]+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    let aMatch;
    while ((aMatch = anchorRx.exec(combined)) !== null) {
      const folderId = aMatch[1];
      const anchorLabel = repairMojibake(aMatch[2].replace(/<[^>]+>/g, "")).trim();
      if (!folderId || GENERIC_SHARED_FOLDER_IDS.has(folderId)) continue;
      if (/poze\s+montaj\s+distribuitor/i.test(anchorLabel)) continue;

      if (/dosar/i.test(anchorLabel)) {
        return `https://drive.google.com/drive/folders/${folderId}?usp=drive_link`;
      }
      if (!secondaryFolderId) {
        secondaryFolderId = folderId;
      }
    }

    if (!secondaryFolderId) {
      const plainRx = /https:\/\/drive\.google\.com\/drive\/folders\/([a-zA-Z0-9_-]+)/gi;
      let pMatch;
      while ((pMatch = plainRx.exec(combined)) !== null) {
        const folderId = pMatch[1];
        if (folderId && !GENERIC_SHARED_FOLDER_IDS.has(folderId)) {
          secondaryFolderId = folderId;
          break;
        }
      }
    }
  }

  return secondaryFolderId
    ? `https://drive.google.com/drive/folders/${secondaryFolderId}?usp=drive_link`
    : "";
}

function collectSentAttachmentsNames(messages = []) {
  const names = [];
  for (const m of messages) {
    if (!(m.labelIds || []).includes("SENT")) continue;
    const atts = extractAttachmentsFromPayload(m.id, m.payload, []);
    for (const a of atts) {
      if (a.filename) names.push(a.filename);
    }
    const rawChunks = collectRawTextAndHtmlFromPayload(m.payload, []).join("\n");
    const chipMatches =
      rawChunks.match(/\b(?:THERM|SPL|OPTIM|WORK|DESIGN|F)\d+[^\n<>"]{2,110}?\.pdf\b/gi) || [];
    for (const cm of chipMatches) {
      names.push(repairMojibake(cm.trim()));
    }
  }
  return [...new Set(names)];
}

function collectCandidateClientEmails(messages, gmailHelper, senderEmail, sentAttachmentNames) {
  const emails = new Set();
  if (senderEmail) emails.add(senderEmail.toLowerCase());

  for (const name of sentAttachmentNames || []) {
    for (const em of extractEmailsFromText(name)) {
      if (!em.endsWith("@sibotherm.com")) emails.add(em);
    }
  }

  for (const m of messages || []) {
    const headers = m.payload?.headers || [];
    for (const hName of ["From", "To", "Cc", "Reply-To"]) {
      const val = gmailHelper.getHeader(headers, hName);
      for (const em of extractEmailsFromText(val)) {
        if (!em.endsWith("@sibotherm.com")) emails.add(em);
      }
    }
  }

  return [...emails];
}

async function findRecentInvoiceContextAcrossThreads(gmail, gmailHelper, senderEmail, currentThreadId) {
  try {
    const res = await gmail.users.threads.list({
      userId: "me",
      q: `(from:${senderEmail} OR to:${senderEmail}) -in:trash -in:spam newer_than:60d`,
      maxResults: 5
    });
    const otherThreads = (res.data.threads || []).filter((t) => t.id && t.id !== currentThreadId);
    for (const candidate of otherThreads.slice(0, 3)) {
      const tRes = await gmail.users.threads.get({
        userId: "me",
        id: candidate.id,
        format: "FULL"
      });
      const msgs = (tRes.data.messages || []).filter(
        (m) => !(m.labelIds || []).includes("DRAFT") && !(m.labelIds || []).includes("TRASH")
      );
      const sentSnippets = [];
      for (const m of msgs) {
        if (!(m.labelIds || []).includes("SENT")) continue;
        const txt = repairMojibake(gmailHelper.extractBodyText(m.payload)).trim();
        if (SENT_INVOICE_HINT_RX.test(txt)) {
          sentSnippets.push(txt.slice(0, 2000));
        }
      }
      if (sentSnippets.length > 0) {
        return {
          hasRecentSentInvoice: true,
          invoiceExcerpts: sentSnippets.slice(-3).join("\n---\n"),
          sentAttachmentNames: collectSentAttachmentsNames(msgs),
          driveFolderUrl: extractDriveFolderUrlFromSentMessages(msgs)
        };
      }
    }
  } catch (err) {
    console.warn(`⚠️ [PLATĂ ISTORIC] Nu am putut verifica facturile din firele paralele: ${err.message}`);
  }
  return {
    hasRecentSentInvoice: false,
    invoiceExcerpts: "",
    sentAttachmentNames: [],
    driveFolderUrl: ""
  };
}

async function loadPaymentInlineParts(gmail, attachments = []) {
  const parts = [];
  let totalBytes = 0;

  for (const att of attachments.slice(0, MAX_PAYMENT_ATTACHMENTS)) {
    if (!SUPPORTED_INLINE_MIMES.has(att.mimeType)) continue;
    if (att.size > MAX_ATTACHMENT_BYTES) continue;
    if (totalBytes + (att.size || 0) > MAX_TOTAL_BYTES) continue;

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
      if (approxBytes > MAX_ATTACHMENT_BYTES || totalBytes + approxBytes > MAX_TOTAL_BYTES) continue;

      totalBytes += approxBytes;
      parts.push(
        { text: `[ATAȘAMENT CLIENT: ${att.filename} (${att.mimeType})]` },
        { inlineData: { mimeType: att.mimeType, data: standardB64 } }
      );
    } catch (err) {
      console.warn(`⚠️ [PLATĂ ATAȘAMENT] Eroare la citirea ${att.filename}: ${err.message}`);
    }
  }

  return parts;
}

function inferCategoryDeterministically({
  sentInvoiceContext = "",
  sentAttachmentNames = [],
  clientLabels = [],
  subject = "",
  unansweredText = ""
}) {
  const latestInvoiceSlice = String(sentInvoiceContext || "").split("\n---\n").pop() || "";
  const combinedInvoice = `${latestInvoiceSlice}\n${sentAttachmentNames.join(" ")}`;
  const hasWorkLabels = clientLabels.some((l) =>
    ["L♨️", "L⛽", "L🚿", "L🅱️", "L🔥"].includes(l)
  );
  const hasPdcProjectOnly =
    clientLabels.includes("P⛽") &&
    !clientLabels.some((l) => l === "P♨️" || l.startsWith("P♨️/"));

  if (
    /factura\s+dvs\s*°\s*proiect\s+pdc/i.test(combinedInvoice) ||
    /\bTHERM\d+\s+PdC\d{2}\b/i.test(combinedInvoice) ||
    (/factura\s+dvs\s*°\s*proiect/i.test(combinedInvoice) && hasPdcProjectOnly)
  ) {
    return "proiect_pdc";
  }

  if (
    /factura\s+dvs\s*°\s*proiect\b/i.test(combinedInvoice) ||
    /\bTHERM\d+\s+P\d{2}\b/i.test(combinedInvoice) ||
    (/dosar_proiect/i.test(combinedInvoice) && !hasWorkLabels) ||
    (/proiect\s+[îi]nc[ăa]lzire\s+[îi]n\s+pardoseal[ăa]/i.test(subject) && !hasWorkLabels)
  ) {
    return "proiect_ipat";
  }

  if (/\bplata\s+manoperei\b/i.test(unansweredText)) {
    return "manopera";
  }

  if (
    /montaj\s*\+\s*ind/i.test(combinedInvoice) ||
    /diferen[țt][ăa]\s+montaj/i.test(combinedInvoice) ||
    /\b(?:WORK|DESIGN)\d+/i.test(combinedInvoice) ||
    (/factura\s+dvs\s*°\s*materiale/i.test(combinedInvoice) && hasWorkLabels)
  ) {
    return "lucrari";
  }

  if (/factura\s+dvs\s*°\s*boiler/i.test(combinedInvoice) || /boiler\s+cu\s+pdc/i.test(combinedInvoice)) {
    return "boiler_pdc";
  }

  if (/factura\s+dvs\s*°\s*pdc\b/i.test(combinedInvoice)) {
    return "pdc";
  }

  if (/factura\s+dvs\s*°\s*central[ăa]/i.test(combinedInvoice)) {
    return "ct_gaz";
  }

  if (/factura\s+dvs\s*°\s*materiale/i.test(combinedInvoice)) {
    return "materiale";
  }

  if (clientLabels.some((l) => l === "P♨️" || l.startsWith("P♨️/")) && !hasWorkLabels) {
    return "proiect_ipat";
  }

  return "factura_generala";
}

function classifyPaymentFallbackDeterministic({
  subject,
  unansweredText,
  sentInvoiceContext,
  sentAttachmentNames,
  clientAttachmentNames,
  clientLabels
}) {
  const cleanText = cleanClientPaymentText(unansweredText);
  if (FUTURE_OR_UNPAID_RX.test(cleanText)) {
    return { isPaymentConfirmation: false };
  }

  const attLooksLikePaymentProof = (clientAttachmentNames || []).some((name) =>
    /(payment|proof|op\b|plata|plată|ordin|dovada|confirmare|chitanta|tranzactie|receipt|ing|revolut|bcr|bt|raiffeisen|brd|unicredit|cec)/i.test(
      name
    )
  );
  const subjectLooksLikePaymentProof = CLEAR_COMPLETED_PAYMENT_RX.test(subject);
  const textLooksLikePayment =
    CLEAR_COMPLETED_PAYMENT_RX.test(cleanText) ||
    /^(?:bun[ăa][^a-zăâîșț]*|salut[^a-zăâîșț]*)?(?:am\s+)?(?:achitat|pl[ăa]tit)\b/i.test(cleanText);

  if (!textLooksLikePayment && !attLooksLikePaymentProof && !subjectLooksLikePaymentProof) {
    return { isPaymentConfirmation: false };
  }

  const category = inferCategoryDeterministically({
    sentInvoiceContext,
    sentAttachmentNames,
    clientLabels,
    subject,
    unansweredText: cleanText
  });

  return {
    isPaymentConfirmation: true,
    paymentCategory: category,
    invoiceCount: sentAttachmentNames.length > 1 ? sentAttachmentNames.length : 1,
    hasTechnicalQuestion: false,
    cleanTechnicalQuestion: "",
    reason: "Fallback determinist confirmare plată"
  };
}

function getShortThankYouLine(category, invoiceCount = 1) {
  switch (category) {
    case "proiect_ipat":
      return "🙏🏻 Mulțumim mult pentru plata proiectului de IPAT";
    case "proiect_pdc":
      return "🙏🏻 Mulțumim mult pentru plata proiectului PdC.";
    case "pdc":
      return "🙏🏻 Vă mulțumim pentru plata pompei de căldură.";
    case "boiler_pdc":
      return "🙏🏻 Vă mulțumim pentru plata boilerului cu PdC all-in-one.";
    case "ct_gaz":
      return "🙏🏻 Vă mulțumim pentru plata centralei termice.";
    case "echipamente":
      return "🙏🏻 Suntem recunoscători pentru plata echipamentelor.";
    case "manopera":
      return "🙏🏻 Vă mulțumim pentru plata manoperei.";
    case "lucrari":
      return "🙏🏻 Vă mulțumim pentru plata lucrărilor.";
    case "materiale":
    default:
      return invoiceCount > 1
        ? "🙏🏻 Vă mulțumim pentru plata facturilor."
        : "🙏🏻 Vă mulțumim pentru plata facturii.";
  }
}

function buildSheetTableHtml(headerText, bodyRowsHtml = []) {
  const rows = [
    `<tr><td style="${HEADER_TD_STYLE}">${headerText}</td></tr>`,
    ...bodyRowsHtml.map((cellHtml) => `<tr><td style="${BODY_TD_STYLE}">${cellHtml}</td></tr>`)
  ];
  return `${TABLE_OPEN_HTML}${rows.join("")}${TABLE_CLOSE_HTML}`;
}

function renderFullPaymentTemplate({
  category,
  invoiceCount,
  driveFolderUrl,
  isProjectOnlyThread,
  isWhatsAppThread
}) {
  const dosarAnchorHtml = driveFolderUrl
    ? `<span style="font-size:12pt"><a href="${escapeHtml(driveFolderUrl)}" target="_blank">dosarul dvs</a></span>`
    : "dosarul dvs";

  // 1. PROIECT IPAT -> șablon complet foaia 🙏🏻 + superlinkuri + Corina (#Co)
  if (category === "proiect_ipat") {
    const plainBody = [
      "🙏🏻 Mulțumim mult pentru plata proiectului de IPAT",
      "Dacă accesul în dosarul dvs era limitat, după plată, va deveni permanent și pentru oricine are linkul dosarului. Puteți downloada, lista, trimite altora etc. Fără conectare la cont Google, puteți downloada, apoi lista.",
      ...(driveFolderUrl ? [`Dosarul dvs: ${driveFolderUrl}`] : []),
      "°",
      "Vom preda (încărca) și planșele în 4..5 zile lucrătoare; vă scriem.",
      "Vă stăm la un mail sau telefon distanță.",
      "°",
      "📢 Recomandare sibotherm.com amicilor dvs nu telefoane",
      "Vă rugăm, direcționați amicii dvs pe site, nu le dați numerele noastre de telefon. Nu (mai) avem timpul necesar să începem de la zero explicații: pompa nu duce, trebuie grup de pompare și amestec (GPA), pași prea mari, bucle prea lungi, țevi sub mobilă, PdC/CTgaz prea mică șamd.",
      "°",
      "🆘 Text ajutător versus pompa nu face față, garanția nu se acordă fără GPA (https://www.sibotherm.com/proiect-i-p-faq/)",
      "°",
      "⚠️ Atenție ° pornirea! (https://www.sibotherm.com/pornire-incalzire-in-pardoseala/)",
      "umplere, setări PdC/CTgaz, pornire, echilibrare, protocol uscare șapă",
      "°",
      "⚠️ Atenție ° inginerul de service CTgaz!",
      "Rareori, dar au fost cazuri când inginerul de service CTgaz spunea că nu se acordă garanție dacă nu există GPA. Nici vorbă, nu e specificat nici în manualul de instalare, nici în garanție. Dacă va fi nevoie, vă rugăm să ne sunați: 0750465209, Bogdan.",
      "°",
      "⚠️ Atenție ° inginerul de service PdC aer-apă!",
      "Frecvent, au fost cazuri când inginerul de service PdC spunea că nu se acordă garanție dacă nu există GPA și/sau puffer/vas tampon. Într-adevăr, instalația trebuie să aibă un volum minim de apă recirculat permanent 24/7 pentru descărcare termică la degivrare și pentru evitarea erorii date de fluxostat circulație insuficientă. Nu e cazul dvs, fără actuatoare pe majoritatea buclelor (fără capi termostatați pe calorifere). Dacă va fi nevoie, vă rugăm să ne sunați: 0750465209, Bogdan. Nu e cazul Cluj-N., Craiova și limitrofe.",
      "",
      "sibotherm.com",
      "Corina"
    ].join("\n");

    if (isWhatsAppThread) {
      return { colleagueLabel: "#Co", replyPlain: plainBody, replyHtml: "" };
    }

    const htmlBody = buildSheetTableHtml("🙏🏻 Mulțumim mult pentru plata proiectului de IPAT ", [
      `Dacă accesul în ${dosarAnchorHtml} era limitat, după plată, va deveni permanent și pentru oricine are linkul dosarului. Puteți downloada, lista, trimite altora etc. Fără conectare la cont Google, puteți downloada, apoi lista. <br>°<br>Vom preda (încărca) și planșele în 4..5 zile lucrătoare; vă scriem. <br>Vă stăm la un mail sau telefon distanță. <br>°`,
      `<span style="font-size:12pt">📢 Recomandare</span> <a href="https://www.sibotherm.com/" target="_blank">sibotherm.com</a> amicilor dvs nu telefoane<br>Vă rugăm, direcționați amicii dvs pe site, nu le dați numerele noastre de telefon. Nu (mai) avem timpul necesar să începem de la zero explicații: pompa nu duce, trebuie grup de pompare și amestec (GPA), pași prea mari, bucle prea lungi, țevi sub mobilă, PdC/CTgaz prea mică șamd.<br>°<br><span style="font-size:12pt">🆘 Text ajutător</span> versus <a href="https://www.sibotherm.com/proiect-i-p-faq/" target="_blank">pompa nu face față, garanția nu se acordă fără GPA</a><br>°`,
      `<span style="font-size:12pt">⚠️ Atenție ° <a href="https://www.sibotherm.com/pornire-incalzire-in-pardoseala/" target="_blank">pornirea</a>!</span><br>umplere, setări PdC/CTgaz, pornire, echilibrare, protocol uscare șapă<br>°`,
      `<span style="font-size:12pt">⚠️ Atenție ° inginerul de service CTgaz! </span><br>Rareori, dar au fost cazuri când inginerul de service CTgaz spunea că nu se acordă garanție dacă nu există GPA. Nici vorbă, nu e specificat nici în manualul de instalare, nici în garanție. Dacă va fi nevoie, vă rugăm să ne sunați: 0750465209, Bogdan. <br>°`,
      `<span style="font-size:12pt">⚠️ Atenție ° inginerul de service PdC aer-apă!</span><br>Frecvent, au fost cazuri când inginerul de service PdC spunea că nu se acordă garanție dacă nu există GPA și/sau puffer/vas tampon. Într-adevăr, instalația trebuie să aibă un volum minim de apă recirculat permanent 24/7 pentru descărcare termică la degivrare și pentru evitarea erorii date de fluxostat circulație insuficientă. Nu e cazul dvs, <span style="font-size:12pt">fără</span> actuatoare pe majoritatea buclelor (fără capi termostatați pe calorifere). Dacă va fi nevoie, vă rugăm să ne sunați: 0750465209, Bogdan. Nu e cazul Cluj-N., Craiova și limitrofe. <br><br><a href="https://www.sibotherm.com/" target="_blank">sibotherm.com</a> <br>Corina`
    ]);

    return { colleagueLabel: "#Co", replyPlain: plainBody, replyHtml: htmlBody };
  }

  // 2. PROIECT PdC -> șablon complet foaia 🙏🏻 + superlinkuri + Corina (#Co)
  if (category === "proiect_pdc") {
    const plainBody = [
      "🙏🏻 Mulțumim mult pentru plata proiectului PdC.",
      "Dacă accesul în dosarul dvs era limitat, după plată, va deveni permanent și pentru oricine are linkul dosarului. Puteți downloada, lista, comenta, trimite altora etc. Fără conectare la cont Google, puteți downloada, apoi lista.",
      ...(driveFolderUrl ? [`Dosarul dvs: ${driveFolderUrl}`] : []),
      "°",
      "Vă stăm la un mail sau telefon distanță.",
      "°",
      "📢 Recomandare sibotherm.com amicilor dvs nu telefoane",
      "Vă rugăm, direcționați amicii pe site sau mail, nu le dați numerele noastre de telefon, decât în cazul cumpărării unei PdC fără asistența noastră tehnică, fără montajul nostru.",
      "°",
      "🆘 Text ajutător versus pompa nu face față, garanția nu se acordă fără GPA (https://www.sibotherm.com/proiect-i-p-faq/)",
      "°",
      "⚠️ Atenție ° inginerul de service PdC aer-apă",
      "Frecvent, au fost cazuri când inginerul de service PdC spunea că nu se acordă garanție dacă nu există GPA și/sau puffer/vas tampon. Într-adevăr, instalația trebuie să aibă un volum minim de apă recirculat permanent 24/7 pentru descărcare termică la degivrare și pentru evitarea erorii date de fluxostat circulație insuficientă. Nu e cazul dvs, fără actuatoare pe majoritatea buclelor (fără capi termostatați pe calorifere).",
      "Dacă va fi nevoie, vă rugăm să ne sunați: 0750400196, Flavius.",
      "Nu e cazul Cluj-N., Craiova și limitrofe.",
      "",
      "sibotherm.com",
      "Corina"
    ].join("\n");

    if (isWhatsAppThread) {
      return { colleagueLabel: "#Co", replyPlain: plainBody, replyHtml: "" };
    }

    const htmlBody = buildSheetTableHtml("🙏🏻 Mulțumim mult pentru plata proiectului PdC. ", [
      `Dacă accesul în ${dosarAnchorHtml} era limitat, după plată, va deveni permanent și pentru oricine are linkul dosarului. Puteți downloada, lista, comenta, trimite altora etc. Fără conectare la cont Google, puteți downloada, apoi lista. <br>°<br>Vă stăm la un mail sau telefon distanță. <br>°`,
      `<span style="font-size:12pt">📢 Recomandare</span> <a href="https://www.sibotherm.com/" target="_blank">sibotherm.com</a> amicilor dvs nu telefoane<br>Vă rugăm, direcționați amicii pe site sau mail, nu le dați numerele noastre de telefon, decât în cazul cumpărării unei PdC fără asistența noastră tehnică, fără montajul nostru. <br>°<br><span style="font-size:12pt">🆘 Text ajutător</span> versus <a href="https://www.sibotherm.com/proiect-i-p-faq/" target="_blank">pompa nu face față, garanția nu se acordă fără GPA</a><br>°`,
      `<span style="font-size:12pt">⚠️ Atenție ° inginerul de service PdC aer-apă</span><br>Frecvent, au fost cazuri când inginerul de service PdC spunea că nu se acordă garanție dacă nu există GPA și/sau puffer/vas tampon. Într-adevăr, instalația trebuie să aibă un volum minim de apă recirculat permanent 24/7 pentru descărcare termică la degivrare și pentru evitarea erorii date de fluxostat circulație insuficientă. Nu e cazul dvs, <span style="font-size:12pt">fără</span> actuatoare pe majoritatea buclelor (fără capi termostatați pe calorifere). <br>Dacă va fi nevoie, vă rugăm să ne sunați: 0750400196, Flavius. <br>Nu e cazul Cluj-N., Craiova și limitrofe. <br><br><a href="https://www.sibotherm.com/" target="_blank">sibotherm.com</a> <br>Corina`
    ]);

    return { colleagueLabel: "#Co", replyPlain: plainBody, replyHtml: htmlBody };
  }

  // 3. LUCRĂRI sau MANOPERĂ -> șablon complet foaia 🙏🏻 + nota robineți la 6 luni + Sonia (#So)
  if (category === "lucrari" || category === "manopera") {
    const title =
      category === "manopera"
        ? "🙏🏻 Vă mulțumim pentru plata manoperei."
        : "🙏🏻 Vă mulțumim pentru plata lucrărilor.";

    const plainBody = [
      title,
      "Vă stăm la un mail sau telefon distanță și vă urăm mult spor în continuare.",
      "",
      "Notă – robineții cu bilă din instalațiile sanitare, termice, de pompă de căldură, boiler și centrală pe gaz",
      "",
      "Vă rugăm să închideți și să deschideți complet fiecare robinet de 3-4 ori, cel puțin o dată la 6 luni.",
      "",
      "Indiferent de calitatea robinetului, între obturatorul sferic și garniturile de etanșare se pot forma depuneri care, în timp, îl pot gripa. După câțiva ani fără manevrare, robinetul poate deveni foarte greu de acționat manual, fiind necesare scule și existând riscul deteriorării mânerului sau tijei.",
      "",
      "sibotherm.com",
      "Sonia"
    ].join("\n");

    if (isWhatsAppThread) {
      return { colleagueLabel: "#So", replyPlain: plainBody, replyHtml: "" };
    }

    const htmlBody = buildSheetTableHtml(`${escapeHtml(title)} `, [
      `Vă stăm la un mail sau telefon distanță și vă urăm mult spor în continuare. <br><br>Notă – robineții cu bilă din instalațiile sanitare, termice, de pompă de căldură, boiler și centrală pe gaz<br><br>Vă rugăm să închideți și să deschideți complet fiecare robinet de 3-4 ori, cel puțin o dată la 6 luni.<br><br>Indiferent de calitatea robinetului, între obturatorul sferic și garniturile de etanșare se pot forma depuneri care, în timp, îl pot gripa. După câțiva ani fără manevrare, robinetul poate deveni foarte greu de acționat manual, fiind necesare scule și existând riscul deteriorării mânerului sau tijei.<br><br><a href="https://www.sibotherm.com/" target="_blank">sibotherm.com</a> <br>Sonia`
    ]);

    return { colleagueLabel: "#So", replyPlain: plainBody, replyHtml: htmlBody };
  }

  // 4. PdC / BOILER PdC / ECHIPAMENTE / MATERIALE / FACTURĂ GENERALĂ -> șablon foaia 🙏🏻
  const titleLine = getShortThankYouLine(category, invoiceCount);
  const isCorinaProjectInvoice =
    (category === "factura_generala" || category === "materiale") && isProjectOnlyThread;
  const colleagueLabel = isCorinaProjectInvoice ? "#Co" : "#So";
  const signerName = colleagueLabel === "#Co" ? "Corina" : "Sonia";

  const plainBody = [
    titleLine,
    "Vă stăm la un mail sau telefon distanță.",
    "sibotherm.com",
    signerName
  ].join("\n");

  if (isWhatsAppThread) {
    return { colleagueLabel, replyPlain: plainBody, replyHtml: "" };
  }

  const htmlBody = buildSheetTableHtml(`${escapeHtml(titleLine)} `, [
    `Vă stăm la un mail sau telefon distanță. <br><a href="https://www.sibotherm.com/" target="_blank">sibotherm.com</a> <br>${signerName}`
  ]);

  return { colleagueLabel, replyPlain: plainBody, replyHtml: htmlBody };
}

async function classifyPaymentWithGemini({
  ai,
  subject,
  unansweredText,
  sentInvoiceContext,
  sentAttachmentNames,
  clientAttachmentNames,
  clientLabels,
  contactName,
  inlineParts
}) {
  const cleanText = cleanClientPaymentText(unansweredText);

  const systemInstruction = `Ești verificatorul de plăți și facturi Sibotherm. Analizezi ultimul mesaj primit de la client (plus eventualul atașament PDF/imagine OP bancar) și ultimele facturi trimise de Sibotherm în fir.

REGULI STRICTE:
1. isPaymentConfirmation = true DOAR dacă plata a fost DEJA efectuată / confirmată acum de client (ex.: „Achitat”, „Am plătit”, „Am achitat”, „Am efectuat plățile”, „Atașez OP / dovada plății” SAU atașamentul este un ordin de plată / confirmare tranzacție bancară / plată cu cardul).
   - Dacă clientul doar promite că va plăti în viitor („Voi plăti mâine”, „Este ok, achit cash la montaj”), cere factura, întreabă cum să plătească sau discută un deviz neachitat -> setează OBLIGATORIU isPaymentConfirmation = false.

2. Stabilirea exactă a categoriei paymentCategory (ce anume a plătit):
   - "proiect_ipat": factura plătită este pentru proiect tehnic IPAT / încălzire în pardoseală (ex.: „Factura dvs ° proiect”, „Factura dvs ° instalații” din dosar_proiect, fișier PDF cu „THERM... P25/P26”, Sibotherm SRL / Sibotherm LLC pentru proiect IPAT).
   - "proiect_pdc": factura plătită este STRICT pentru proiect / breviar dimensionare pompă de căldură fără proiect IPAT (etichetă P⛽ fără P♨️, fișier „THERM... PdC26”, sau mențiune explicită „proiect PdC” / „dimensionare PdC”).
   - "pdc": factura plătită este pentru achiziția unei pompe de căldură („Factura dvs ° PdC”, Optim Sibo SRL / Sibotherm Supply SRL pentru pompă de căldură).
   - "boiler_pdc": factura plătită este strict pentru un boiler cu pompă de căldură all-in-one („Factura dvs ° boiler”, „boiler cu PdC”).
   - "ct_gaz": factura plătită este strict pentru o centrală termică pe gaz.
   - "echipamente": factura/facturile plătite acoperă mai multe echipamente principale împreună (ex.: pompă de căldură + boiler, fără a fi decontul final al lucrării de montaj).
   - "lucrari": clientul achită decontul lucrărilor executate cu montaj Sibotherm — de exemplu „Factura dvs ° montaj + indirecte” / „diferență montaj + ind.” (WORK / DESIGN / THERM) ÎMPREUNĂ cu sau DUPĂ „Factura dvs ° materiale”, SAU o factură finală după finalizarea unei lucrări (coduri client cu L25, L26, LP26, Lpdc26, etichete L♨️, L⛽, L🚿, L🅱️, L🔥).
   - "manopera": clientul achită o singură factură strict de manoperă / montaj și menționează explicit plata manoperei.
   - "materiale": clientul achită strict un pachet de materiale („Factura dvs ° materiale”, cod PM26 / etichetă cM, comandă materiale fără montaj Sibotherm).
   - "factura_generala": doar pentru alte facturi punctuale (ex. asistență tehnică, proiect instalații sanitare PS26) sau când obiectul nu intră în categoriile de mai sus.

3. Verificare întrebare tehnică în același mail:
   - hasTechnicalQuestion = true DOAR dacă, pe lângă confirmarea plății, clientul pune și o întrebare tehnică / de proiectare / de șantier / de echipament la care trebuie răspuns ingineresc.
   - Simplul salut, mulțumirile, cuvântul „Achitat”, rugămintea „Vă rog să confirmați primirea plății” sau detaliile bancare NU sunt întrebări tehnice (hasTechnicalQuestion = false).
   - Dacă hasTechnicalQuestion = true, pune în cleanTechnicalQuestion textul curat al întrebării tehnice (fără propoziția despre plată/OP).`;

  const promptText = [
    `SUBIECT FIR: ${subject}`,
    `CONTACT / ETICHETE CLIENT: ${contactName || "(fără nume contact)"} | Etichete: ${clientLabels.join(", ") || "(niciuna)"}`,
    `FIȘIERE FACTURI TRIMISE DE NOI ÎN FIR: ${sentAttachmentNames.join("; ") || "(niciunul detectat)"}`,
    `EXTRAS MESAJE FACTURI TRIMISE DE NOI:\n${sentInvoiceContext || "(nu apare text de factură în fir)"}`,
    `FIȘIERE ATAȘATE ACUM DE CLIENT: ${clientAttachmentNames.join("; ") || "(niciun atașament)"}`,
    `MESAJUL NOU AL CLIENTULUI:\n${cleanText || "(mesaj fără text, doar atașament)"}`
  ].join("\n\n");

  const contents = [
    {
      role: "user",
      parts: [{ text: promptText }, ...inlineParts]
    }
  ];

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      isPaymentConfirmation: { type: Type.BOOLEAN },
      paymentCategory: {
        type: Type.STRING,
        enum: [
          "proiect_ipat",
          "proiect_pdc",
          "pdc",
          "boiler_pdc",
          "ct_gaz",
          "echipamente",
          "materiale",
          "manopera",
          "lucrari",
          "factura_generala"
        ]
      },
      invoiceCount: { type: Type.INTEGER },
      hasTechnicalQuestion: { type: Type.BOOLEAN },
      cleanTechnicalQuestion: { type: Type.STRING },
      reason: { type: Type.STRING }
    },
    required: [
      "isPaymentConfirmation",
      "paymentCategory",
      "invoiceCount",
      "hasTechnicalQuestion",
      "cleanTechnicalQuestion",
      "reason"
    ]
  };

  const baseConfig = {
    systemInstruction,
    temperature: 0.1,
    responseMimeType: "application/json",
    responseSchema
  };

  try {
    let res;
    try {
      res = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents,
        config: { ...baseConfig, thinkingConfig: { thinkingBudget: 0 } }
      });
    } catch (flashErr) {
      console.warn(`⚠️ [PLATĂ GEMINI FLASH] Reîncerc pe fallback (${flashErr.message})`);
      res = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL || "gemini-2.5-pro",
        contents,
        config: baseConfig
      });
    }

    const jsonMatch = String(res.text || "").match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : res.text);

    // Dacă Gemini a lăsat factura_generala, dar antetul ultimei facturi din fir indică clar proiect IPAT / lucrări etc.
    if (parsed.isPaymentConfirmation && parsed.paymentCategory === "factura_generala") {
      parsed.paymentCategory = inferCategoryDeterministically({
        sentInvoiceContext,
        sentAttachmentNames,
        clientLabels,
        subject,
        unansweredText: cleanText
      });
    }

    return parsed;
  } catch (err) {
    console.warn(`⚠️ [PLATĂ GEMINI EROARE] Aplic clasificarea deterministă (${err.message})`);
    return classifyPaymentFallbackDeterministic({
      subject,
      unansweredText: cleanText,
      sentInvoiceContext,
      sentAttachmentNames,
      clientAttachmentNames,
      clientLabels
    });
  }
}

async function inspectThreadForPayment({
  oAuth2Client,
  gmail,
  gmailHelper,
  ai,
  threadId,
  nonDraftMessages,
  lastRealMsg,
  senderEmail,
  subject,
  unansweredCombined,
  contactName,
  clientLabels,
  threadLabelSet,
  isWhatsAppThread
}) {
  const cleanUnanswered = cleanClientPaymentText(unansweredCombined);

  const unansweredClientMsgs = [];
  for (let i = nonDraftMessages.length - 1; i >= 0; i--) {
    if ((nonDraftMessages[i].labelIds || []).includes("SENT")) break;
    unansweredClientMsgs.unshift(nonDraftMessages[i]);
  }

  const clientAttachments = [];
  for (const m of unansweredClientMsgs) {
    extractAttachmentsFromPayload(m.id, m.payload, clientAttachments);
  }

  const sentExcerpts = [];
  let hasSentInvoiceInThread = false;
  let lastSentWasAlreadyPaymentThankYou = false;

  for (let i = 0; i < nonDraftMessages.length; i++) {
    const m = nonDraftMessages[i];
    if (!(m.labelIds || []).includes("SENT")) continue;
    const body = repairMojibake(gmailHelper.extractBodyText(m.payload)).trim();
    if (SENT_INVOICE_HINT_RX.test(body)) {
      hasSentInvoiceInThread = true;
      lastSentWasAlreadyPaymentThankYou = false;
      sentExcerpts.push(body.slice(0, 2000));
    } else if (ALREADY_THANKED_PAYMENT_RX.test(body)) {
      lastSentWasAlreadyPaymentThankYou = true;
    }
  }

  const textHasPaymentHint =
    PAYMENT_TEXT_HINT_RX.test(cleanUnanswered) || PAYMENT_TEXT_HINT_RX.test(subject);
  const attNameHasPaymentHint = clientAttachments.some((a) =>
    /(payment|proof|\bop\b|plata|plată|ordin|dovada|confirmare|chitanta|tranzactie|receipt|ing|revolut|bcr|bt|raiffeisen|brd|unicredit|cec|libra)/i.test(
      a.filename
    )
  );

  const shouldInspectWithAi =
    textHasPaymentHint ||
    attNameHasPaymentHint ||
    (clientAttachments.length > 0 && hasSentInvoiceInThread && !lastSentWasAlreadyPaymentThankYou) ||
    (clientAttachments.length > 0 && !cleanUnanswered && nonDraftMessages.length === 1);

  if (!shouldInspectWithAi) {
    return { isPaymentConfirmation: false };
  }

  let sentInvoiceContext = sentExcerpts.slice(-3).join("\n---\n");
  let sentAttachmentNames = collectSentAttachmentsNames(nonDraftMessages);
  let fallbackThreadFolderUrl = extractDriveFolderUrlFromSentMessages(nonDraftMessages);

  if (!hasSentInvoiceInThread) {
    const crossCtx = await findRecentInvoiceContextAcrossThreads(
      gmail,
      gmailHelper,
      senderEmail,
      threadId
    );
    if (crossCtx.hasRecentSentInvoice) {
      sentInvoiceContext = crossCtx.invoiceExcerpts;
      sentAttachmentNames = crossCtx.sentAttachmentNames;
      if (!fallbackThreadFolderUrl) fallbackThreadFolderUrl = crossCtx.driveFolderUrl;
    } else if (!textHasPaymentHint && !attNameHasPaymentHint) {
      return { isPaymentConfirmation: false };
    }
  }

  const inlineParts = await loadPaymentInlineParts(gmail, clientAttachments);

  const decision = await classifyPaymentWithGemini({
    ai,
    subject,
    unansweredText: cleanUnanswered,
    sentInvoiceContext,
    sentAttachmentNames,
    clientAttachmentNames: clientAttachments.map((a) => a.filename),
    clientLabels,
    contactName,
    inlineParts
  });

  if (!decision?.isPaymentConfirmation) {
    return { isPaymentConfirmation: false };
  }

  let driveFolderUrl = fallbackThreadFolderUrl;
  if (decision.paymentCategory === "proiect_ipat" || decision.paymentCategory === "proiect_pdc") {
    const auth = resolveAuthClient(gmail, oAuth2Client);
    const candidateEmails = collectCandidateClientEmails(
      nonDraftMessages,
      gmailHelper,
      senderEmail,
      sentAttachmentNames
    );
    driveFolderUrl = await findClientDriveFolderUrl({
      auth,
      candidateEmails,
      fallbackThreadFolderUrl
    });
  }

  const isProjectOnlyThread =
    clientLabels.length > 0 &&
    clientLabels.every((l) => l === "P♨️" || l.startsWith("P♨️/") || l === "P⛽" || l === "P🚿");

  const fullTemplate = renderFullPaymentTemplate({
    category: decision.paymentCategory,
    invoiceCount: decision.invoiceCount || 1,
    driveFolderUrl,
    isProjectOnlyThread,
    isWhatsAppThread
  });

  const baseShortLine = getShortThankYouLine(
    decision.paymentCategory,
    decision.invoiceCount || 1
  );
  const isProjectPayment =
    decision.paymentCategory === "proiect_ipat" || decision.paymentCategory === "proiect_pdc";

  const shortThankYouPlain =
    isProjectPayment && driveFolderUrl
      ? `${baseShortLine}\nAccesul în dosarul dvs (${driveFolderUrl}) va deveni permanent după plată.`
      : baseShortLine;

  const shortThankYouHtml =
    isProjectPayment && driveFolderUrl
      ? `<strong>${escapeHtml(baseShortLine)}</strong><br>Accesul în <a href="${escapeHtml(driveFolderUrl)}" target="_blank">dosarul dvs</a> va deveni permanent după plată.`
      : `<strong>${escapeHtml(baseShortLine)}</strong>`;

  if (decision.hasTechnicalQuestion && String(decision.cleanTechnicalQuestion || "").trim()) {
    console.log(
      `💳+🔧 [PLATĂ + ÎNTREBARE TEHNICĂ] ${senderEmail} a confirmat plata (${decision.paymentCategory}) și a pus o întrebare tehnică. Combin mulțumirea cu SiboGPT (#Fl).`
    );
    return {
      isPaymentConfirmation: true,
      hasTechnicalQuestion: true,
      paymentCategory: decision.paymentCategory,
      cleanTechnicalQuestion: String(decision.cleanTechnicalQuestion).trim(),
      shortThankYouPlain,
      shortThankYouHtml,
      fallbackFullTemplate: fullTemplate
    };
  }

  console.log(
    `💳 [CONFIRMARE PLATĂ DETECTATĂ] ${senderEmail} -> categorie=${decision.paymentCategory}, coleg=${fullTemplate.colleagueLabel}`
  );

  return {
    isPaymentConfirmation: true,
    hasTechnicalQuestion: false,
    paymentCategory: decision.paymentCategory,
    fullTemplate
  };
}

async function finalizeStandalonePaymentDraft({
  gmail,
  gmailHelper,
  threadId,
  lastRealMsg,
  senderEmail,
  subject,
  isWhatsAppThread,
  fullTemplate,
  currentThreadBeneficiaryLabels,
  clientLabels,
  threadLabelSet,
  lastRealMsgLabelSet,
  openedNewParallelThread,
  existingEmailThread,
  replyInExistingThread,
  outOfThreadLabel
}) {
  const labelsToApply = new Set();

  if (
    fullTemplate.colleagueLabel &&
    (!threadLabelSet.has(fullTemplate.colleagueLabel) ||
      !lastRealMsgLabelSet.has(fullTemplate.colleagueLabel))
  ) {
    labelsToApply.add(fullTemplate.colleagueLabel);
  }

  if (currentThreadBeneficiaryLabels.length === 0) {
    for (const lbl of clientLabels) {
      if (!threadLabelSet.has(lbl)) labelsToApply.add(lbl);
    }
    if (openedNewParallelThread && outOfThreadLabel && !threadLabelSet.has(outOfThreadLabel)) {
      labelsToApply.add(outOfThreadLabel);
    }
  }

  if (labelsToApply.size > 0) {
    await gmailHelper.applyLabels(gmail, threadId, [...labelsToApply]);
    console.log(
      `🏷️ [ETICHETE PLATĂ] Aplicat pe firul ${senderEmail}: ${[...labelsToApply].join(", ")}`
    );
  }

  let targetThreadId = threadId;
  let targetLastMsg = lastRealMsg;

  if (
    replyInExistingThread &&
    openedNewParallelThread &&
    existingEmailThread?.lastClientMsgId
  ) {
    try {
      const fullOldMsg = await gmail.users.messages.get({
        userId: "me",
        id: existingEmailThread.lastClientMsgId,
        format: "FULL"
      });
      if (fullOldMsg?.data?.payload) {
        targetThreadId = existingEmailThread.threadId;
        targetLastMsg = fullOldMsg.data;
        console.log(
          `🔀 [PLATĂ READUSĂ ÎN FIRUL VECHI] Plasez ciorna de mulțumire în firul existent ${targetThreadId}.`
        );
      }
    } catch (mergeErr) {
      console.warn(`⚠️ [PLATĂ READUCERE FIR] Rămân pe firul curent (${mergeErr.message})`);
    }
  }

  await gmailHelper.upsertTechnicalDraft(gmail, {
    threadId: targetThreadId,
    lastMessage: targetLastMsg,
    plainBody: fullTemplate.replyPlain,
    htmlBody: isWhatsAppThread ? "" : fullTemplate.replyHtml,
    includeSignature: false
  });

  console.log(
    `📝 [CIORNĂ MULȚUMIRE PLATĂ] Salvată în firul ${targetThreadId} pentru ${senderEmail} (${fullTemplate.colleagueLabel}, „${subject}”)`
  );
}

module.exports = {
  inspectThreadForPayment,
  finalizeStandalonePaymentDraft
};
