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

const META_THINKING_PARAGRAPH_RX =
  /(^\*{0,2}rezumatul gândurilor\b|\b(analizez|analizând)\s+(cererea|întrebarea|mesajul|solicitarea|datele)\b|\bcererea utilizatorului\b|\bam în vedere\b|\brespect regulile\b|\bregulile stricte de redactare\b|\bfără semne de exclamare\b|\bfără introducere sau încheiere\b|\bghilimele românești\b|\biau în calcul următoarele\b|\bam determinat costurile\b|\bidentific două variante\b|\bdin embedding|\bformula\s+[„"]vă rog,\s*vedeți)/i;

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

function stripQuotedReply(text = "") {
  let raw = String(text || "").replace(/\r\n/g, "\n");

  const quoteSplitPatterns = [
    /\nOn\s+[\s\S]{5,250}?wrote:\s*\n/i,
    /\n(?:În|Pe)\s+[\s\S]{5,250}?a scris:\s*\n/i,
    /\n-{2,}\s*(?:Original Message|Mesaj original|Forwarded message)\s*-{2,}/i,
    /\n(?:From|De la):\s+[^\n]+\n(?:Sent|Date|Trimis|Data):\s+/i
  ];

  for (const rx of quoteSplitPatterns) {
    const match = rx.exec(raw);
    if (match && match.index > 0) {
      raw = raw.slice(0, match.index);
    }
  }

  const lines = raw
    .split("\n")
    .filter((line) => !line.trim().startsWith(">"));

  const cleaned = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return cleaned || String(text || "").trim();
}

function isPingOnlyResponse(text = "") {
  const t = String(text || "").trim();
  if (!t) return true;
  if (/^ping\s+successful\b/i.test(t)) return true;
  if (/"name"\s*:\s*"Sibotherm Supply"/i.test(t) && /"time"\s*:/i.test(t) && t.length < 350) {
    return true;
  }
  return false;
}

function isSiboImpostorRefusal(text = "") {
  const t = String(text || "").trim();
  return (
    /întrebarea nu este relevantă pentru beneficiarii sibotherm/i.test(t) ||
    /folosește un ai universal/i.test(t)
  );
}

function stripThinkingDeterministic(text = "") {
  const clean = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return "";

  let paragraphs = clean
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paragraphs.length <= 1) return clean;

  const startsWithStandaloneBoldTitle = /^\*\*[^*\n]{4,160}\*\*$/.test(paragraphs[0]);
  const startsWithMeta =
    META_THINKING_PARAGRAPH_RX.test(paragraphs[0]) ||
    (paragraphs[1] && META_THINKING_PARAGRAPH_RX.test(paragraphs[1]));

  // 1. Dacă răspunsul conține două blocuri complete care ambele au „Vă rog, vedeți...”,
  // primul fiind rezumatul/gândirea și al doilea răspunsul final, păstrăm doar al doilea bloc.
  if (startsWithStandaloneBoldTitle || startsWithMeta) {
    const seeIndices = [];
    for (let i = 0; i < paragraphs.length; i++) {
      if (/vă rog,\s*vedeți\b/i.test(paragraphs[i])) {
        seeIndices.push(i);
      }
    }
    if (seeIndices.length >= 2 && seeIndices[0] < paragraphs.length - 1) {
      paragraphs = paragraphs.slice(seeIndices[0] + 1);
    }
  }

  // 2. Elimină paragrafele de la început care conțin meta-analiză internă explicită.
  while (paragraphs.length > 1 && META_THINKING_PARAGRAPH_RX.test(paragraphs[0])) {
    paragraphs.shift();
  }

  // 3. Dacă primul paragraf este un titlu bold (**Titlu**), urmat de un rezumat fără ancore HTML,
  // iar restul răspunsului reia explicația și include ancore <a href="...">, păstrăm doar partea finală.
  if (
    paragraphs.length >= 3 &&
    /^\*\*[^*\n]{4,160}\*\*$/.test(paragraphs[0]) &&
    !/<a\s+href=/i.test(paragraphs[1]) &&
    paragraphs.slice(2).some((p) => /<a\s+href=/i.test(p))
  ) {
    const w1 = paragraphs[1].split(/\s+/).slice(0, 2).join(" ").toLowerCase();
    const w2 = paragraphs[2].split(/\s+/).slice(0, 2).join(" ").toLowerCase();
    if (w1 === w2 || /^(pentru|la|în|dacă|prețul|costul)\b/i.test(paragraphs[2])) {
      paragraphs = paragraphs.slice(2);
    }
  }

  return paragraphs.join("\n\n").trim();
}

async function cleanSiboGptAnswer(rawText = "") {
  const text = repairMojibake(String(rawText || ""))
    .replace(/\r\n/g, "\n")
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, "")
    .replace(/\[thought\][\s\S]*?\[\/thought\]/gi, "")
    .trim();

  if (!text || isPingOnlyResponse(text)) return "";

  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paragraphs.length <= 1) {
    return stripThinkingDeterministic(text);
  }

  try {
    const numbered = paragraphs
      .map((p, idx) => `[PARAGRAF ${idx}]\n${p}`)
      .join("\n\n");

    const res = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: numbered,
      config: {
        systemInstruction: `Primești textul brut returnat de SiboGPT, împărțit în paragrafe numerotate de la 0 la ${paragraphs.length - 1}.
Deoarece SiboGPT are modul "thinking" activat, răspunsul brut conține adesea la început 1 sau mai multe paragrafe de gândire internă, analiză a cererii, verificare a regulilor de redactare sau o primă ciornă-rezumat (ex.: un titlu în bold precum „**Echilibrarea termică...**” ori „**Calculul costurilor...**” urmat de un rezumat fără tag-uri HTML <a href> sau cu URL-uri brute, ori fraze la persoana I precum „Analizez cererea...”, „Am în vedere...”, „Respect regulile...”), după care urmează RĂSPUNSUL FINAL curat destinat clientului (care reia ideea direct pentru client și conține de regulă tag-uri <a href="...">).
Determină startIndex = indexul exact al primului paragraf din RĂSPUNSUL FINAL destinat clientului:
- Dacă la început există gândire internă sau o primă variantă preliminară reluată apoi în varianta finală, returnează indexul de unde începe varianta finală.
- Dacă textul NU are gândire internă și nici dublură preliminară la început, returnează 0.`,
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            startIndex: { type: Type.INTEGER }
          },
          required: ["startIndex"]
        }
      }
    });

    const parsed = JSON.parse(res.text || "{}");
    const idx = Number(parsed.startIndex);
    if (Number.isInteger(idx) && idx >= 0 && idx < paragraphs.length) {
      const sliced = paragraphs.slice(idx).join("\n\n").trim();
      return stripThinkingDeterministic(sliced);
    }
  } catch (err) {
    console.warn(`⚠️ [CLEAN THINKING] Fallback pe filtrul determinist (${err.message})`);
  }

  return stripThinkingDeterministic(text);
}

async function querySiboGptSafe({ question, clientProfile, subject, retries = 1 }) {
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const raw = await querySiboGptMcp({ question, clientProfile, subject });
      const rawText =
        typeof raw === "string"
          ? raw
          : String(raw?.answer || raw?.reply || raw?.text || "");
      const cleaned = await cleanSiboGptAnswer(rawText);

      if (cleaned) {
        return {
          answer: cleaned,
          source: typeof raw === "string" ? "sibogpt" : String(raw?.source || "sibogpt"),
          toolName: typeof raw === "string" ? "" : String(raw?.toolName || "")
        };
      }
      lastError = new Error("Răspuns SiboGPT gol după filtrarea ping/thinking.");
    } catch (err) {
      lastError = err;
    }

    if (attempt < retries) {
      console.warn(`⏳ [SIBOGPT RETRY] Reîncerc apelul SiboGPT în 2s (${lastError?.message || "fără răspuns"})...`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  if (lastError) {
    console.warn(`⚠️ [SIBOGPT] Indisponibil după ${retries + 1} încercări: ${lastError.message}`);
  }
  return { answer: "", source: "", toolName: "" };
}

function escapeHtmlTextOnly(text = "") {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripTagsToPlain(text = "") {
  return String(text || "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, href) => {
      const cleanLabel = String(label).replace(/\*\*/g, "").trim();
      return cleanLabel ? `${cleanLabel} (${String(href).trim()})` : String(href).trim();
    })
    .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const cleanLabel = String(label).replace(/<[^>]+>/g, "").replace(/\*\*/g, "").trim();
      return cleanLabel ? `${cleanLabel} (${String(href).trim()})` : String(href).trim();
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function formatHtmlPreservingAnchors(text = "") {
  const normalizedLinks = String(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, "**$2**");

  const anchors = [];
  const withPlaceholders = normalizedLinks.replace(
    /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_match, href, label) => {
      const idx = anchors.length;
      const safeHref = String(href).trim();
      const safeLabel = escapeHtmlTextOnly(stripTagsToPlain(label));
      anchors.push(`<a href="${safeHref}">${safeLabel || safeHref}</a>`);
      return `@@ANCHOR_${idx}@@`;
    }
  );

  let html = escapeHtmlTextOnly(withPlaceholders);

  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");

  html = html.replace(/(https?:\/\/[^\s<]+)/gi, (rawUrl) => {
    const trailingMatch = rawUrl.match(/[.,;:!?)]+$/);
    const trailing = trailingMatch ? trailingMatch[0] : "";
    const cleanUrl = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
    return `<a href="${cleanUrl}">${cleanUrl}</a>${trailing}`;
  });

  html = html.replace(/@@ANCHOR_(\d+)@@/g, (_m, idx) => anchors[Number(idx)] || "");

  return html;
}

function buildDirectCopyPasteBodies(siboText, isWhatsAppThread) {
  let raw = repairMojibake(String(siboText || ""))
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
    replyHtml: `<div>${lines}</div>`
  };
}

function hasAnyQuestionOrRequest(text = "") {
  const cleaned = repairMojibake(String(text || "")).trim();
  if (!cleaned) return false;
  if (cleaned.includes("?")) return true;
  return cleaned.replace(/\s+/g, " ").length >= 12;
}

function fallbackClassifyProspect(latestText = "") {
  const norm = repairMojibake(String(latestText || ""))
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();

  if (!norm) return "NO_QUESTION";

  if (
    /^(ok,?\s*)?(multumesc|mersi|am inteles|in regula|perfect|buna ziua)[.!,\s]*$/i.test(norm)
  ) {
    return "NO_QUESTION";
  }

  // Blocăm explicit întrebările de reglaj tehnic / depanare / branduri și soluții excluse
  const technicalTroubleshootingRx =
    /\b(debitmetr\w*|echilibr\w*|reglez|reglaj\w*|robinet\w*|temperatura pe tur|curba de incalzire|eroare|avarie|presiune\w*|aeris\w*|termostat\w*|puffer\w*|butelie de egalizare|grup de amestec|grup de pompare|gpa|vaillant|bosch|buderus|viessmann 050|calorifer\w*|radiator\w*|cazan\w*|termosemineu)\b/;

  if (technicalTroubleshootingRx.test(norm)) {
    return "INELIGIBLE_TECHNICAL";
  }

  const commercialOrServicesRx =
    /\b(pret\w*|cost\w*|cat costa|tarif\w*|ofert\w*|proiect\w*|lucrar\w*|montaj\w*|material\w*|pachet\w*|kit\w*|faceti|executati|livrati|ocupati|sanitar\w*|instalati\w* de apa|ventilati\w*|disponibilitat\w*|incepeti|incepem|termen\w*|cat dureaza|preda\w*|procedur\w*|primul pas|platesc|plat\w*|achit\w*|factur\w*|reducer\w*|judet\w*|deplasar\w*)\b/;

  if (commercialOrServicesRx.test(norm)) {
    return "ELIGIBLE_COMMERCIAL";
  }

  return hasAnyQuestionOrRequest(latestText) ? "INELIGIBLE_TECHNICAL" : "NO_QUESTION";
}

async function classifyProspectIntent({ subject, latestText, recentThreadContext }) {
  if (!latestText || !latestText.trim()) {
    return { intent: "NO_QUESTION", standaloneQuestion: "" };
  }

  try {
    const res = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `SUBIECT FIR: ${subject}\n\nCONTEXT SCURT DIN FIR (dacă există):\n${recentThreadContext || "(primul mesaj)"}\n\nMESAJUL ACTUAL AL EXPEDITORULUI (NON-BENEFICIAR):\n${latestText}`,
      config: {
        systemInstruction: `Clasifică strict MESAJUL ACTUAL trimis pe email către Sibotherm de o persoană care NU este încă beneficiar înregistrat.
Categorii permise pentru "intent":
1. "NO_QUESTION": Mesaj pur politicos fără nicio întrebare sau cerere nouă (ex.: „Mulțumesc”, „Ok, am înțeles”, salut gol).
2. "ELIGIBLE_COMMERCIAL": Întrebări comerciale și pre-vânzare de la un potențial client nou despre:
   - prețuri, costuri estimative (proiect, materiale, montaj/lucrare completă, pe mp sau pe casă);
   - ce servicii, proiecte sau lucrări oferă/execută Sibotherm (IPAT/IRPAT, instalații sanitare/apă IS, instalații termice IT, pompe de căldură PdC, centrale pe gaz CTgaz, încălzire/răcire în pereți sau tavan, ventilație, acoperire pe județe);
   - disponibilitate, termene de predare proiect sau execuție lucrare;
   - procedura de comandă, primul pas, formulare/calculatoare de ofertă, facturare, modalități de plată, scăderea/reducerea proiectului la montaj sau materiale.
   ATENȚIE: Folosește CONTEXTUL DIN FIR doar pentru a înțelege întrebări comerciale scurte de continuare (ex.: „Dar lucrarea cât costă?”, „Preț pentru 150mp spuneam”). Dacă mesajul actual trece la întrebări de suport tehnic/reglaje, NU este ELIGIBLE_COMMERCIAL.
3. "INELIGIBLE_TECHNICAL": Orice întrebare de suport tehnic, reglaje în instalație (echilibrare parter/etaj, debitmetre, robineți, temperaturi pe tur, curbe meteo, presiune, aerisire, depanare), dimensionare tehnică gratuită fără comandă de proiect, instalații executate de alții sau echipamente excluse (puffer, grup de amestec GPA, butelie de egalizare, termostate, calorifere cu CTgaz, cazane pe lemne, Vaillant, Bosch, Buderus).

Dacă intent = "ELIGIBLE_COMMERCIAL", completează "standaloneQuestion" cu întrebarea comercială a clientului formulată clar și complet în română (adăugând din contextul firului suprafața sau tipul lucrării DOAR dacă mesajul actual este o continuare eliptică de tipul „Dar lucrarea cât costă?”; altfel păstrează întrebarea actuală a clientului). Pentru celelalte categorii lasă "standaloneQuestion" gol ("").`,
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            intent: {
              type: Type.STRING,
              enum: ["NO_QUESTION", "ELIGIBLE_COMMERCIAL", "INELIGIBLE_TECHNICAL"]
            },
            standaloneQuestion: { type: Type.STRING }
          },
          required: ["intent", "standaloneQuestion"]
        }
      }
    });

    const parsed = JSON.parse(res.text || "{}");
    if (["NO_QUESTION", "ELIGIBLE_COMMERCIAL", "INELIGIBLE_TECHNICAL"].includes(parsed.intent)) {
      return {
        intent: parsed.intent,
        standaloneQuestion: String(parsed.standaloneQuestion || latestText).trim()
      };
    }
  } catch (err) {
    console.warn(`⚠️ [CLASIFICARE PROSPECT] Fallback determinist (${err.message})`);
  }

  return {
    intent: fallbackClassifyProspect(latestText),
    standaloneQuestion: latestText.trim()
  };
}

async function generateProspectCommercialFallback({
  subject,
  question,
  recentThreadContext,
  isWhatsAppThread
}) {
  const knowledgeContext = getKnowledgeForQuery(`${subject}\n${question}`);
  const systemInstruction = `Ești Flavius de la Sibotherm și răspunzi unui potențial client nou STRICT la întrebări comerciale (prețuri, ce proiecte/servicii facem, disponibilitate, procedură/primul pas, plată).
REGULI OBLIGATORII:
1. Răspunde EXCLUSIV pe baza datelor din contextul documentației Sibotherm primit mai jos. Dacă informația nu există clar în documentație, setează canAnswer = false. Nu inventa prețuri, procente, termene sau linkuri.
2. Nu include raționamente interne, gânduri preliminare sau introduceri; intră direct în răspuns.
3. Adresare obligatoriu cu „dvs.”, ton direct, concis, fără semnul exclamării (!), cu ghilimele românești „”.
4. În replyHtml folosește ancore explicite (<a href="URL_EXACT">Titlu pagină</a>) precedate de „Vă rog, vedeți…”, doar cu URL-uri prezente exact în context.
5. Pe e-mail normal (${!isWhatsAppThread}), încheie exact cu:
---
sibotherm.com
Flavius
0750400196
Pe WhatsApp (${isWhatsAppThread}), fără semnătură și replyHtml gol ("").`;

  const response = await callGeminiWithFallback({
    contents: `SUBIECT: ${subject}\n\nCONTEXT FIR:\n${recentThreadContext || "(fără istoric)"}\n\nÎNTREBARE POTENȚIAL CLIENT:\n${question}\n\n${knowledgeContext}`,
    config: {
      systemInstruction,
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          canAnswer: { type: Type.BOOLEAN },
          replyPlain: { type: Type.STRING },
          replyHtml: { type: Type.STRING }
        },
        required: ["canAnswer", "replyPlain", "replyHtml"]
      }
    }
  });

  return JSON.parse(response.text || "{}");
}

async function draftProspectRefusal({
  threadId,
  lastMsg,
  senderEmail,
  subject,
  isWhatsAppThread,
  threadLabelSet
}) {
  console.log(`🚫 [PROSPECT NEELIGIBIL] Generez răspuns standard pentru ${senderEmail}.`);
  const bodies = buildDirectCopyPasteBodies(NON_ELIGIBLE_PROSPECT_REPLY, isWhatsAppThread);
  await gmailHelper.upsertTechnicalDraft(gmail, {
    threadId,
    lastMessage: lastMsg,
    plainBody: bodies.replyPlain,
    htmlBody: isWhatsAppThread ? "" : bodies.replyHtml,
    includeSignature: !isWhatsAppThread
  });

  if (!threadLabelSet || !threadLabelSet.has(NON_CLIENT_LABEL)) {
    await gmailHelper.applyLabels(gmail, threadId, [NON_CLIENT_LABEL]);
  }

  console.log(`📝 [CIORNĂ PROSPECT REFUZ] Salvată în Gmail și etichetată „${NON_CLIENT_LABEL}” pentru ${senderEmail} („${subject}”)`);
  return { status: "prospect_not_eligible", subject };
}

async function handleNonBeneficiaryThread({
  threadId,
  messages,
  lastMsg,
  senderEmail,
  subject,
  unansweredCombined,
  isWhatsAppThread,
  threadLabelSet
}) {
  const latestText = unansweredCombined.trim();
  const recentThreadContext = messages
    .slice(-5, -1)
    .filter((m) => !(m.labelIds || []).includes("DRAFT"))
    .map((m) => {
      const from = gmailHelper.getHeader(m.payload.headers, "From");
      const body = stripQuotedReply(repairMojibake(gmailHelper.extractBodyText(m.payload))).slice(0, 600);
      return `${from}: ${body}`;
    })
    .join("\n---\n");

  const { intent, standaloneQuestion } = await classifyProspectIntent({
    subject,
    latestText,
    recentThreadContext
  });

  if (intent === "NO_QUESTION") {
    console.log(`ℹ️ [PROSPECT FĂRĂ ÎNTREBARE] ${senderEmail}: mesaj fără solicitare nouă.`);
    return { status: "prospect_no_question" };
  }

  if (intent === "INELIGIBLE_TECHNICAL") {
    return await draftProspectRefusal({
      threadId,
      lastMsg,
      senderEmail,
      subject,
      isWhatsAppThread,
      threadLabelSet
    });
  }

  const questionForSibo = standaloneQuestion || latestText || subject;
  console.log(`💼 [PROSPECT COMERCIAL] Trimit întrebarea către SiboGPT pentru ${senderEmail}: „${questionForSibo}”`);

  const siboData = await querySiboGptSafe({
    question: questionForSibo,
    clientProfile: "Potențial client nou (întrebare comercială: prețuri, proiecte/servicii oferite, disponibilitate, procedură sau plată).",
    subject,
    retries: 1
  });

  if (siboData.answer) {
    if (isSiboImpostorRefusal(siboData.answer)) {
      return await draftProspectRefusal({
        threadId,
        lastMsg,
        senderEmail,
        subject,
        isWhatsAppThread,
        threadLabelSet
      });
    }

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

  // Dacă SiboGPT a avut timeout/eroare de rețea pe o întrebare comercială validă,
  // NU refuzăm clientul cu „Nu putem onora cererea dvs.”, ci încercăm fallback-ul comercial din documentație.
  try {
    console.log(`🧠 [PROSPECT FALLBACK] SiboGPT indisponibil, încerc răspuns comercial din baza locală pentru ${senderEmail}...`);
    const fallback = await generateProspectCommercialFallback({
      subject,
      question: questionForSibo,
      recentThreadContext,
      isWhatsAppThread
    });

    if (fallback?.canAnswer && fallback.replyPlain) {
      await gmailHelper.upsertTechnicalDraft(gmail, {
        threadId,
        lastMessage: lastMsg,
        plainBody: fallback.replyPlain,
        htmlBody: isWhatsAppThread ? "" : fallback.replyHtml,
        includeSignature: !isWhatsAppThread
      });
      console.log(`📝 [CIORNĂ PROSPECT FALLBACK] Salvată în Gmail pentru ${senderEmail} („${subject}”)`);
      return { status: "prospect_draft_fallback", subject };
    }
  } catch (fallbackErr) {
    console.warn(`⚠️ [PROSPECT FALLBACK] Eroare Gemini fallback: ${fallbackErr.message}`);
  }

  console.warn(`⚠️ [PROSPECT AMÂNAT] Nu s-a putut genera ciornă comercială sigură pentru ${senderEmail}; las firul fără refuz.`);
  return { status: "prospect_commercial_unavailable", subject };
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
    const subject = repairMojibake(gmailHelper.getHeader(lastMsg.payload.headers, "Subject"));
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
      const labels = messages[i].labelIds || [];
      if (labels.includes("SENT")) break;
      if (labels.includes("DRAFT")) continue;
      const rawBody = repairMojibake(gmailHelper.extractBodyText(messages[i].payload)).trim();
      const cleanBody = stripQuotedReply(rawBody);
      if (cleanBody) unansweredTexts.unshift(cleanBody);
    }
    const unansweredCombined = unansweredTexts.filter(Boolean).join("\n\n").trim();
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
        messages,
        lastMsg,
        senderEmail,
        subject,
        unansweredCombined,
        isWhatsAppThread,
        threadLabelSet
      });
    }

    if (!hasAnyQuestionOrRequest(unansweredCombined)) {
      console.log(`ℹ️ [BENEFICIAR FĂRĂ ÎNTREBARE] ${senderEmail}: mesaj scurt fără solicitare tehnică.`);
      return { status: "not_technical", reason: "Mesaj fără întrebare tehnică" };
    }

    const conversationText = messages
      .filter((m) => !(m.labelIds || []).includes("DRAFT"))
      .slice(-6)
      .map((m) => {
        const from = gmailHelper.getHeader(m.payload.headers, "From");
        const date = gmailHelper.getHeader(m.payload.headers, "Date");
        const text = stripQuotedReply(repairMojibake(gmailHelper.extractBodyText(m.payload)))
          .trim()
          .slice(0, 3500);
        return `[${date}] ${from}:\n${text}`;
      })
      .join("\n\n---\n\n");

    const clientProfile = describeClientProfile(contactName, [...allClientLabels]);
    const rawQuestion = `${subject}\n${unansweredCombined}`.trim();

    const siboData = await querySiboGptSafe({
      question: unansweredCombined || subject,
      clientProfile,
      subject,
      retries: 1
    });

    if (siboData.answer && !isSiboImpostorRefusal(siboData.answer)) {
      console.log(`🔌 [SIBOGPT] Răspuns curățat primit (${siboData.source}${siboData.toolName ? ` / ${siboData.toolName}` : ""}).`);
    }

    let result;

    if (siboData.answer && !isSiboImpostorRefusal(siboData.answer)) {
      const bodies = buildDirectCopyPasteBodies(siboData.answer, isWhatsAppThread);
      console.log(`📋 [COPY-PASTE] Folosesc direct răspunsul final din SiboGPT (fără blocul de gândire).`);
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
  - Nu include raționamente interne, verificări de reguli sau gânduri preliminare în mesajul final generat către utilizator (fără „Analizez cererea...”, „Am în vedere...”, „Respect regulile...”). Intră direct în subiect.
  - Scurt, clar și direct la obiect, fără fraze de umplutură sau repetiții.
  - Adresare politicoasă și respectuoasă OBLIGATORIU exclusiv cu „dvs.” (niciodată la pertu / „tu”), fără introduceri lungi; intră direct pe puncte numerotate (1., 2.) sau fraze scurte.
  - Nu cere niciodată beneficiarului date sau măsurători care se regăsesc în proiectul întocmit de noi (lungimi de țeavă, trasee, volume, pași, debite). Oferă direct informația tehnică din documente și precizează că verificarea exactă se raportează la proiectul întocmit sau la verificarea din teren.
  - Pune cel mult un link relevant per punct/subiect. În replyHtml, folosește hyperlink scurt și descriptiv (<a href="URL_EXACT">Text scurt</a>), fără a afișa URL-ul brut lung. În replyPlain, păstrează URL-ul curat.
  - Folosește ghilimele românești „” și evită expresia „de zile”, precum și semnul exclamării (!).
  - Dacă apar nemulțumiri sau acuze privind partea financiară, calitatea proiectelor, lucrărilor ori ce nu s-a executat/verificat pe șantier: păstrează un ton calm, politicos și echilibrat (fără defensivă sau polemică), raportează-te la datele tehnice/proiect, „Vom remedia greșeala”.
  - Pe e-mail normal, încheie exact cu:
     ---
     sibotherm.com
     Flavius
     0750400196
  - Pe fir WhatsApp (${isWhatsAppThread}), scrie și mai scurt, fără semnătură și lasă replyHtml gol ("").
4. La additionalLabels propune DOAR etichete din lista: ${ASSIGNABLE_PRODUCT_LABELS.join(", ")}, strict dacă rezultă clar din profil/mesaj.`;

      const response = await callGeminiWithFallback({
        contents: `PROFIL BENEFICIAR:\n${clientProfile}\n\nSUBIECT FIR: ${subject}\n\nMESAJE CLIENT FĂRĂ RĂSPUNS:\n${unansweredCombined}\n\nISTORIC CONVERSAȚIE:\n${conversationText}\n\n${knowledgeContext}`,
        config: {
          systemInstruction,
          temperature: 0.2,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isTechnicalQuestion: { type: Type.BOOLEAN },
              additionalLabels: { type: Type.ARRAY, items: { type: Type.STRING } },
              replyPlain: { type: Type.STRING },
              replyHtml: { type: Type.STRING },
              reason: { type: Type.STRING }
            },
            required: ["isTechnicalQuestion", "additionalLabels", "replyPlain", "replyHtml", "reason"]
          }
        }
      });

      result = JSON.parse(response.text);
    }

    const validExtra = (result.additionalLabels || []).filter((l) =>
      ASSIGNABLE_PRODUCT_LABELS.includes(l)
    );
    const labelsToEnsure = [...new Set([...allClientLabels, ...validExtra])].filter(
      (l) => !threadLabelSet.has(l)
    );
    if (labelsToEnsure.length) {
      await gmailHelper.applyLabels(gmail, threadId, labelsToEnsure);
      console.log(`🏷️ [ETICHETE] Aplicat pe firul ${senderEmail}: ${labelsToEnsure.join(", ")}`);
    }

    if (!result.isTechnicalQuestion) {
      console.log(`ℹ️ [FĂRĂ CIORNĂ TEHNICĂ] ${senderEmail}: ${result.reason}`);
      return { status: "not_technical", reason: result.reason };
    }

    await gmailHelper.upsertTechnicalDraft(gmail, {
      threadId,
      lastMessage: lastMsg,
      plainBody: result.replyPlain,
      htmlBody: isWhatsAppThread ? "" : result.replyHtml,
      includeSignature: !isWhatsAppThread
    });
    console.log(`📝 [CIORNĂ CREATĂ] Răspuns tehnic salvat în Gmail pentru ${senderEmail} („${subject}”)`);
    return { status: "draft_created", subject };
  } catch (err) {
    console.error(`❌ [EROARE FIR]:`, err.message);
    return { status: "error", error: err.message };
  }
}

async function pollGmailHistory() {
  if (isPolling || !lastHistoryId) return;
  isPolling = true;
  try {
    const res = await gmail.users.history.list({
      userId: "me",
      startHistoryId: lastHistoryId,
      historyTypes: ["messageAdded"]
    });

    for (const h of res.data.history || []) {
      for (const item of h.messagesAdded || []) {
        const msg = item.message;
        if (!msg || processedMessages.has(msg.id)) continue;
        processedMessages.add(msg.id);
        if (processedMessages.size > 1500) {
          processedMessages.delete(processedMessages.values().next().value);
        }

        if ((msg.labelIds || []).includes("SENT") || (msg.labelIds || []).includes("DRAFT")) continue;

        const delayMs = 15000;
        console.log(`📩 [DETECTAT] Mesaj nou intrat în Gmail, procesez în 15s...`);
        if (pendingThreads.has(msg.threadId)) clearTimeout(pendingThreads.get(msg.threadId));
        pendingThreads.set(
          msg.threadId,
          setTimeout(() => {
            pendingThreads.delete(msg.threadId);
            processThread(msg.threadId);
          }, delayMs)
        );
      }
    }

    if (res.data.historyId) lastHistoryId = res.data.historyId;
  } catch (err) {
    if (err.message?.includes("History not found") || err.code === 404) {
      const profile = await gmail.users.getProfile({ userId: "me" });
      lastHistoryId = profile.data.historyId;
    } else {
      console.error("⚠️ [EROARE RADAR]:", err.message);
    }
  } finally {
    isPolling = false;
  }
}

app.get("/", (_req, res) => res.send("Sibo-AI activ"));

app.get("/test", async (req, res) => {
  try {
    const email = (req.query.email || "").trim();
    if (!email) return res.status(400).send("Adaugă ?email=adresa@exemplu.com");
    const list = await gmail.users.threads.list({
      userId: "me",
      q: `from:${email} -subject:SMSForwarder`,
      maxResults: 1
    });
    const threadId = list.data.threads?.[0]?.id;
    if (!threadId) return res.status(404).send(`Nu am găsit fir de la ${email}`);
    const outcome = await processThread(threadId);
    res.json(outcome);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, async () => {
  console.log(`🚀 Sibo-AI pornit pe portul ${PORT}`);
  const profile = await gmail.users.getProfile({ userId: "me" });
  lastHistoryId = profile.data.historyId;
  await gmailHelper.syncMetadata(oAuth2Client);
  await refreshKnowledge(oAuth2Client);

  setInterval(pollGmailHistory, 15000);
  setInterval(() => gmailHelper.syncMetadata(oAuth2Client), 1800000);
  setInterval(() => refreshKnowledge(oAuth2Client), 1800000);
});
