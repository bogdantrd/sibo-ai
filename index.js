require("dotenv").config();
const express = require("express");
const { google } = require("googleapis");
const { GoogleGenAI, Type } = require("@google/genai");
const {
  ASSIGNABLE_PRODUCT_LABELS,
  CONTACT_CODE_REGEX,
  isBeneficiaryLabel,
  isSkippedLabel,
  inferLabelsFromContact,
  describeClientProfile
} = require("./labels");
const { refreshKnowledge, getKnowledgeForQuery } = require("./knowledge");
const { querySiboGptMcp } = require("./sibogptMcp");
const gmailHelper = require("./gmail");

const app = express();
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const oAuth2Client = new google.auth.OAuth2(
  process.env.GMAIL_CLIENT_ID,
  process.env.GMAIL_CLIENT_SECRET,
  process.env.GMAIL_REDIRECT_URI || "https://developers.google.com/oauthplayground"
);
oAuth2Client.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
const { gmail } = gmailHelper.createClients(oAuth2Client);

let lastHistoryId = null;
let isPolling = false;
const processedMessages = new Set();
const pendingThreads = new Map();

const EMAIL_SIGNATURE = "\n\n---\nsibotherm.com\nFlavius\n0750400196";
const NON_ELIGIBLE_PROSPECT_REPLY = "Nu putem onora cererea dvs.";
const NON_CLIENT_LABEL = "Nu•client";

function normalizeSiboGptResult(raw) {
  if (!raw) return { answer: "", source: "", toolName: "" };
  if (typeof raw === "string") {
    return { answer: raw.trim(), source: "sibogpt", toolName: "" };
  }
  return {
    answer: String(raw.answer || raw.reply || raw.text || "").trim(),
    source: String(raw.source || "sibogpt"),
    toolName: String(raw.toolName || ""),
  };
}

function escapeHtmlTextOnly(text = "") {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatHtmlPreservingAnchors(text = "") {
  const anchors = [];
  const withPlaceholders = String(text).replace(
    /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_match, href, label) => {
      const idx = anchors.length;
      const safeHref = String(href).trim();
      const safeLabel = escapeHtmlTextOnly(stripTagsToPlain(label));
      anchors.push(`<a href="${safeHref}">${safeLabel \vert{}\vert{} safeHref}</a>`); return `@@ANCHOR_${idx}@@`;
    }
  );

  let html = escapeHtmlTextOnly(withPlaceholders);

  html = html.replace(
    /(https?:\/\/[^\s<]+)/gi,
    (url) => `<a href="${url}">${url}</a>`
  );

  html = html.replace(/@@ANCHOR_(\d+)@@/g, (_m, idx) => anchors[Number(idx)] || "");

  return html;
}

function stripTagsToPlain(text = "") {
  return String(text || "")
    .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const cleanLabel = String(label).replace(/<[^>]+>/g, "").trim();
      return cleanLabel ? `${cleanLabel} (${String(href).trim()})` : String(href).trim();
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function buildDirectCopyPasteBodies(siboText, isWhatsAppThread) {
  let raw = String(siboText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!raw) {
    return { replyPlain: "", replyHtml: "" };
  }

  let plain = stripTagsToPlain(raw)
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!isWhatsAppThread) {
    const hasSig = /sibotherm\.com/i.test(plain) && /0750400196/.test(plain);
    if (!hasSig) {
      plain = `${plain}${EMAIL_SIGNATURE}`;
      raw = `${raw}${EMAIL_SIGNATURE}`;
    }
  }

  if (isWhatsAppThread) {
    return { replyPlain: plain, replyHtml: "" };
  }

  const lines = raw
    .split("\n")
    .map((line) => formatHtmlPreservingAnchors(line))
    .join("<br>\n");

  return {
    replyPlain: plain,
    replyHtml: `<div>${lines}</div>`, }; }  function isPriceOrLogisticsProspectQuestion(text = "") { const normalized = String(text) .toLowerCase() .normalize("NFD") .replace(/[\u0300-\u036f]/g, "");  const keywords = [ /\bpret\b/, /\bcost\b/, /\bcat costa\b/, /\btarif\b/, /\boferta\b/, /\bpreda\b/, /\bpredare\b/, /\bproiect\b/, /\bproiecte\b/, /\bis\b/, /\bit\b/, /\bpdc\b/, /\bb-pdc\b/, /\bctgaz\b/, /\bincalzire in pereti\b/, /\bpereti\b/, /\btavan\b/, /\bventilari\b/, /\bventilatie\b/, /\bdisponibilitate\b/, /\bincepeti\b/, /\bincepem\b/, /\btermen\b/, /\bprocedura\b/, /\bprimul pas\b/, /\bplatesc\b/, /\bplata\b/, /\bachit\b/, /\bfactura\b/ ];  return keywords.some((rx) => rx.test(normalized)); }  function hasAnyQuestionOrRequest(text = "") { const cleaned = String(text \vert{}\vert{} "").trim(); if (!cleaned) return false; if (cleaned.includes("?")) return true; return cleaned.replace(/\s+/g, " ").length >= 12; }  async function handleNonBeneficiaryThread({ threadId, lastMsg, senderEmail, subject, unansweredCombined, isWhatsAppThread, threadLabelSet }) { const combinedInput = `${subject}\n${unansweredCombined}`.trim();  if (!hasAnyQuestionOrRequest(combinedInput)) { console.log(`ℹ️ [PROSPECT FĂRĂ ÎNTREBARE] ${senderEmail}: mesaj fără solicitare/întrebare.`);
    return { status: "prospect_no_question" };
  }

  if (isPriceOrLogisticsProspectQuestion(combinedInput)) {
    console.log(`💼 [PROSPECT PREȚ/LOGISTICĂ] Trimit întrebarea către SiboGPT pentru ${senderEmail}...`);
    try {
      const rawSibo = await querySiboGptMcp({
        question: unansweredCombined || subject,
        clientProfile: "Potențial client nou (întrebări strict despre preț, servicii/tipuri de proiecte, disponibilitate, procedură și plată).",
        subject
      });
      const siboData = normalizeSiboGptResult(rawSibo);
      if (siboData.answer) {
        const bodies = buildDirectCopyPasteBodies(siboData.answer, isWhatsAppThread);
        await gmailHelper.upsertTechnicalDraft(gmail, {
          threadId,
          lastMessage: lastMsg,
          plainBody: bodies.replyPlain,
          htmlBody: isWhatsAppThread ? "" : bodies.replyHtml,
          includeSignature: !isWhatsAppThread
        });
        console.log(`📝 [CIORNĂ PROSPECT SIBOGPT] Salvată în Gmail pentru ${senderEmail} („${subject}”)`);
        return { status: "prospect_draft_sibogpt", subject };
      }
    } catch (err) {
      console.warn(`⚠️ [PROSPECT SIBOGPT] Eroare la apelul SiboGPT: ${err.message}`);
    }
  }

  console.log(`🚫 [PROSPECT TEHNIC/PROIECTARE] Generez răspuns standard pentru ${senderEmail}.`); const bodies = buildDirectCopyPasteBodies(NON_ELIGIBLE_PROSPECT_REPLY, isWhatsAppThread); await gmailHelper.upsertTechnicalDraft(gmail, { threadId, lastMessage: lastMsg, plainBody: bodies.replyPlain, htmlBody: isWhatsAppThread ? "" : bodies.replyHtml, includeSignature: !isWhatsAppThread });  if (!threadLabelSet \vert{}\vert{} !threadLabelSet.has(NON_CLIENT_LABEL)) { await gmailHelper.applyLabels(gmail, threadId, [NON_CLIENT_LABEL]); console.log(`🏷️ [ETICHETĂ] Aplicat „${NON_CLIENT_LABEL}” pe firul ${senderEmail}`);
  }

  console.log(`📝 [CIORNĂ PROSPECT REFUZ] Salvată în Gmail pentru ${senderEmail} („${subject}”)`);
  return { status: "prospect_not_eligible", subject };
}

async function callGeminiWithFallback(params) {
  const primaryModel = process.env.GEMINI_MODEL || "gemini-2.5-pro";
  try {
    return await ai.models.generateContent({ ...params, model: primaryModel });
  } catch (err) {
    if (primaryModel !== "gemini-2.5-flash") {
      console.warn(`⚠️ [GEMINI] Eroare pe ${primaryModel} (${err.message}), reîncerc pe gemini-2.5-flash...`);
      return await ai.models.generateContent({ ...params, model: "gemini-2.5-flash" });
    }
    throw err;
  }
}

async function processThread(threadId) {
  try {
    const threadRes = await gmail.users.threads.get({ userId: "me", id: threadId, format: "FULL" });
    const messages = threadRes.data.messages || [];
    if (!messages.length) return { status: "empty" };

    const lastMsg = messages[messages.length - 1];
    if ((lastMsg.labelIds || []).includes("SENT") || (lastMsg.labelIds || []).includes("DRAFT")) {
      return { status: "already_replied" };
    }

    const senderEmail = gmailHelper.parseEmailAddress(
      gmailHelper.getHeader(lastMsg.payload.headers, "From")
    );
    const subject = gmailHelper.getHeader(lastMsg.payload.headers, "Subject");
    console.log(`🔎 [ANALIZĂ] Verific firul de la ${senderEmail} („${subject}”)...`);

    if (gmailHelper.shouldIgnoreSender(senderEmail)) {
      console.log(`ℹ️ [IGNORAT] Expeditor exclus: ${senderEmail}`);
      return { status: "ignored_sender" };
    }

    const threadLabelSet = new Set();
    for (const m of messages) {
      for (const name of gmailHelper.getLabelNames(m.labelIds)) threadLabelSet.add(name);
    }
    if ([...threadLabelSet].some(isSkippedLabel)) {
      console.log(`ℹ️ [IGNORAT] Firul are etichetă exclusă.`);
      return { status: "skipped_label" };
    }

    const unansweredTexts = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      if ((messages[i].labelIds || []).includes("SENT")) break;
      unansweredTexts.unshift(gmailHelper.extractBodyText(messages[i].payload).trim());
    }
    const unansweredCombined = unansweredTexts.filter(Boolean).join("\n\n");
    const isWhatsAppThread = subject.includes("WhatsApp");

    const contactName = gmailHelper.getContactByEmail(senderEmail);
    const hasContactCode = CONTACT_CODE_REGEX.test(contactName);
    const contactInferredLabels = inferLabelsFromContact(contactName);

    let historicalBeneficiaryLabels = [];
    if (![...threadLabelSet].some(isBeneficiaryLabel)) {
      const prevLabels = await gmailHelper.findHistoricalLabelsForSender(gmail, senderEmail);
      historicalBeneficiaryLabels = prevLabels.filter(isBeneficiaryLabel);
    }

    const allClientLabels = new Set([
      ...[...threadLabelSet].filter(isBeneficiaryLabel),
      ...contactInferredLabels,
      ...historicalBeneficiaryLabels
    ]);

    const isExistingBeneficiary = hasContactCode || allClientLabels.size > 0;
    if (!isExistingBeneficiary) {
      return await handleNonBeneficiaryThread({
        threadId,
        lastMsg,
        senderEmail,
        subject,
        unansweredCombined,
        isWhatsAppThread,
        threadLabelSet
      });
    }

    const conversationText = messages
      .slice(-6)
      .map(m => {
        const from = gmailHelper.getHeader(m.payload.headers, "From");
        const date = gmailHelper.getHeader(m.payload.headers, "Date");
        const text = gmailHelper.extractBodyText(m.payload).trim().slice(0, 3500);
        return `[${date}] ${from}:\n${text}`;
      })
      .join("\n\n---\n\n");

    const clientProfile = describeClientProfile(contactName, [...allClientLabels]);
    const rawQuestion = `${subject}\n${unansweredCombined}`.trim();

    let siboData = { answer: "", source: "", toolName: "" };
    try {
      const rawSibo = await querySiboGptMcp({
        question: unansweredCombined || subject,
        clientProfile,
        subject
      });
      siboData = normalizeSiboGptResult(rawSibo);
      if (siboData.answer) {
        console.log(`🔌 [SIBOGPT] Răspuns primit (${siboData.source}${siboData.toolName ? ` / ${siboData.toolName}` : ""}).`);
      }
    } catch (mcpErr) {
      console.warn(`⚠️ [SIBOGPT] Nu s-a putut obține răspuns direct (${mcpErr.message}).`);
    }

    let result;

    if (siboData.answer) {
      const bodies = buildDirectCopyPasteBodies(siboData.answer, isWhatsAppThread);
      console.log(`📋 [COPY-PASTE] Folosesc direct răspunsul din SiboGPT fără rescriere Gemini.`);
      result = {
        isTechnicalQuestion: true,
        additionalLabels: [],
        replyPlain: bodies.replyPlain,
        replyHtml: bodies.replyHtml,
        reason: `Răspuns copiat direct din SiboGPT (${siboData.source})`
      };
    } else {
      const knowledgeContext = getKnowledgeForQuery(rawQuestion);
      console.log(`🧠 [GEMINI FALLBACK] Generez răspunsul tehnic pentru ${senderEmail}...`);

      const systemInstruction = `Ești inginerul de suport tehnic Sibotherm (semnezi ca Flavius) și pregătești ciorne de răspuns pentru beneficiarii existenți.
REGULI OBLIGATORII:
1. Analizează mesajele beneficiarului rămase fără răspuns în fir. Dacă nu există nicio întrebare tehnică sau de șantier/exploatare (de ex. doar „Mulțumesc” sau dovadă de plată), setează isTechnicalQuestion = false.
2. Răspunde EXCLUSIV pe baza informațiilor din BAZA TEHNICĂ VECTORS și ȘABLOANE MAIL, adaptat la echipamentele și serviciile beneficiarului. Nu inventa date, prețuri sau linkuri.
3. Stil și lungime:
  - Scurt, clar și direct la obiect, fără fraze de umplutură sau repetiții.
  - Adresare politicoasă și respectuoasă OBLIGATORIU exclusiv cu „dvs.” (niciodată la pertu / „tu”), fără introduceri lungi; intră direct pe puncte numerotate (1., 2.) sau fraze scurte.
  - Nu cere niciodată beneficiarului date sau măsurători care se regăsesc în proiectul întocmit de noi (lungimi de țeavă, trasee, volume, pași, debite). Oferă direct informația tehnică din documente și precizează că verificarea exactă se raportează la proiectul întocmit sau la verificarea din teren.
  - Pune cel mult un link relevant per punct/subiect
