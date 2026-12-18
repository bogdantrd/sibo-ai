require("dotenv").config();
const express = require("express");
const { google } = require("googleapis");
const { GoogleGenAI, Type } = require("@google/genai");
const {
  CONTACT_CODE_REGEX,
  isBeneficiaryLabel,
  isSkippedLabel,
  detectColleagueLabelFromSentText,
  describeClientProfile
} = require("./labels");
const { refreshKnowledge, getKnowledgeForQuery } = require("./knowledge");
const { querySiboGptMcp } = require("./sibogptMcp");
const gmailHelper = require("./gmail");

let temaProiect = null;
try {
  temaProiect = require("./temaProiect");
} catch (_err) {
  // Modulul opțional temaProiect.js nu este încă prezent în repository
}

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

// Opțional în .env: etichetă suplimentară pusă când beneficiarul deschide un fir nou (ex.: "Fir•nou")
const OUT_OF_THREAD_LABEL = (process.env.OUT_OF_THREAD_LABEL || "").trim();

// Opțional în .env: dacă este "true", când beneficiarul deschide un fir nou în loc să răspundă
// în firul existent, ciorna de răspuns se salvează direct în firul deja început cu acel beneficiar.
const REPLY_IN_EXISTING_THREAD = process.env.REPLY_IN_EXISTING_THREAD === "true";

const META_THINKING_RX = new RegExp(
  [
    "^\\*{0,2}(rezumatul gândurilor|gândire|gandire|thinking|thought summary|thoughts|analiza cererii|calculul costurilor)\\b",
    "\\b(i\\s+(need|should|must|will|have|want|can|am\\s+going)\\s+to|i'll|i'm\\s+going\\s+to|let's\\s+(check|evaluate|analyze|look|see|draft|verify|calculate|review)|let\\s+me\\s+(check|evaluate|analyze|verify|see)|from\\s+my\\s+experience|in\\s+my\\s+experience|the\\s+(user|client|customer)\\s+(is\\s+asking|asks|wants|needs|mentions)|analyzing\\s+the\\s+request|looking\\s+at\\s+the\\s+(embeddings|articles|context|rules|prompt|sitemap)|according\\s+to\\s+the\\s+(rules|prompt|instructions|embeddings))\\b",
    "\\b(trebuie\\s+să\\s+(evaluez|verific|analizez|răspund|explic|calculez|menționez|stabilesc|determin|ofer|clarific|respect|evit|caut)|am\\s+nevoie\\s+să\\s+(evaluez|verific|analizez|răspund|calculez)|voi\\s+(evalua|verifica|analiza|răspunde|explica|calcula|menționa|folosi|evita)|nu\\s+voi\\s+(folosi|menționa|recomanda|include)|din\\s+experiența\\s+mea|în\\s+experiența\\s+mea)\\b",
    "\\b(analizez|analizând)\\s+(cererea|întrebarea|mesajul|solicitarea|datele|contextul)\\b",
    "\\b(cererea|întrebarea)\\s+(utilizatorului|beneficiarului|clientului)\\b",
    "\\b(utilizatorul|beneficiarul|clientul)\\s+(întreabă|dorește|cere|solicită|vrea\\s+să\\s+știe|menționează)\\b",
    "\\b(am\\s+în\\s+vedere|iau\\s+în\\s+calcul|rețin\\s+că|respect\\s+regulile|regulile\\s+stricte\\s+de\\s+redactare|conform\\s+(promptului|instrucțiunilor|embedding-?urilor))\\b",
    "\\b(fără\\s+semne?\\s+de\\s+exclamare|fără\\s+semnul\\s+exclamării|fără\\s+introducere\\s+(și|sau)\\s+încheiere|ghilimele\\s+românești|identific\\s+două\\s+variante|am\\s+determinat\\s+costurile)\\b",
    "\\bformula\\s+[„\"']vă\\s+rog,\\s*vedeți"
  ].join("|"),
  "i"
);

// Cuvinte funcționale strict englezești (fără omonime uzuale în română precum "in", "am", "are", "as")
const EN_FUNCTION_WORDS_RX =
  /\b(my|me|our|you|your|their|the|was|were|been|being|have|has|had|does|did|will|would|shall|should|can|could|might|must|need|needs|needed|whether|from|with|without|however|therefore|because|although|though|while|since|across|between|through|about|into|within|this|that|these|those|which|what|when|where|who|how|why|if|and|but|not|than|then|very|just|also|only|even|still|already|always|never|often|usually|typically|generally|such|like|for|of|to|at|by)\b/gi;

const RO_INDICATOR_WORDS_RX =
  /\b(este|sunt|pentru|dacă|daca|când|cand|fără|fara|până|pana|către|catre|doar|după|dupa|între|intre|prin|spre|decât|decat|adică|adica|însă|insa|deoarece|dvs|dumneavoastră|vă|vedeți|vedeti|rog|rugăm|propunem|sugerăm|trebuie|poate|putem|puteți|avem|aveți|acest|această|aceasta|aceste|încălzire|incalzire|pardoseală|pardoseala|căldură|caldura|apă|apa|pompă|pompa|temperatură|temperatura|persoane|litri)\b/gi;

function countLanguageSignals(str = "") {
  const cleaned = String(str || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/gi, " ");

  const enMatches = cleaned.match(EN_FUNCTION_WORDS_RX) || [];
  const roWordMatches = cleaned.match(RO_INDICATOR_WORDS_RX) || [];
  const roDiacriticWords = cleaned
    .split(/\s+/)
    .filter((w) => /[ăâîșțĂÂÎȘȚ]/.test(w));

  return {
    enScore: enMatches.length,
    roScore: roWordMatches.length + roDiacriticWords.length
  };
}

function isPredominantlyEnglish(str = "") {
  const { enScore, roScore } = countLanguageSignals(str);
  return enScore >= 3 && enScore >= Math.max(3, Math.ceil(roScore * 1.8));
}

function isPredominantlyRomanian(str = "") {
  const { enScore, roScore } = countLanguageSignals(str);
  return roScore >= 2 && roScore > enScore;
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

function stripQuotedReply(text = "") {
  let raw = String(text || "").replace(/\r\n/g, "\n");

  const quoteSplitPatterns = [
    /\n[^\n]{5,220}?\ba scris:\s*(?:\n|$)/i,
    /\nOn\s+[^\n]{5,220}?\bwrote:\s*(?:\n|$)/i,
    /\nOn\s+[\s\S]{5,250}?wrote:\s*\n/i,
    /\n(?:În|Pe)\s+[\s\S]{5,250}?a scris:\s*\n/i,
    /\n-{2,}\s*(?:Original Message|Mesaj original|Forwarded message|Mesaj redirecționat)\s*-{2,}/i,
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

function extractSignificantWords(str = "") {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4);
}

function computeWordOverlapRatio(candidateParagraph, restOfText) {
  const wordsA = [...new Set(extractSignificantWords(candidateParagraph))];
  if (wordsA.length < 6) return 0;
  const wordsB = new Set(extractSignificantWords(restOfText));
  let hits = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) hits++;
  }
  return hits / wordsA.length;
}

function splitGluedThinkingBoundaries(text = "") {
  // 1. Dacă un rând în engleză / cu meta-gândire este urmat printr-un singur \n de un rând în română,
  // inserăm rând gol ca să fie tratate ca paragrafe distincte.
  const rawLines = String(text || "").split("\n");
  const rebuilt = [];

  for (let i = 0; i < rawLines.length; i++) {
    const cur = rawLines[i];
    rebuilt.push(cur);

    const next = rawLines[i + 1];
    if (cur.trim() && next && next.trim()) {
      const curIsThinkingOrEn = META_THINKING_RX.test(cur) || isPredominantlyEnglish(cur);
      const nextIsRo = isPredominantlyRomanian(next) && !isPredominantlyEnglish(next);
      if (curIsThinkingOrEn && nextIsRo) {
        rebuilt.push("");
      }
    }
  }

  return rebuilt.join("\n");
}

function stripThinkingDeterministic(input = "", question = "") {
  let clean = String(input || "")
    .replace(/\r\n/g, "\n")
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, "")
    .replace(/<reasoning\b[^>]*>[\s\S]*?<\/reasoning>/gi, "")
    .replace(/\[thought\][\s\S]*?\[\/thought\]/gi, "")
    .replace(/^(\*\*[^*\n]{3,180}\*\*)\n(?!\n)/, "$1\n\n")
    .trim();

  if (!clean) return "";

  clean = splitGluedThinkingBoundaries(clean);

  let paragraphs = clean
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  // Caz rar în care gândirea în engleză și răspunsul în română au fost lipite în același paragraf fără newline
  if (paragraphs.length === 1 || (paragraphs.length === 2 && /^vă rog,\s*vedeți\b/i.test(paragraphs[1]))) {
    const first = paragraphs[0];
    const sentenceBoundaryRx = /([.?!])\s+(?=[A-ZĂÂÎȘȚ])/g;
    let match;
    while ((match = sentenceBoundaryRx.exec(first)) !== null) {
      const splitPos = match.index + 1;
      const left = first.slice(0, splitPos).trim();
      const right = first.slice(splitPos).trim();
      if (isPredominantlyEnglish(left) && isPredominantlyRomanian(right)) {
        paragraphs = [left, right, ...paragraphs.slice(1)];
        break;
      }
    }
  }

  if (paragraphs.length <= 1) return clean;

  const questionIsEnglish = question ? isPredominantlyEnglish(question) : false;
  const tailText = paragraphs.slice(-2).join("\n\n");
  const expectRomanianAnswer = !questionIsEnglish && isPredominantlyRomanian(tailText);

  // 1. Dacă apar două încheieri cu „Vă rog, vedeți...” (prima din ciornă/gândire, a doua din răspunsul final)
  const seeIndices = [];
  for (let i = 0; i < paragraphs.length; i++) {
    if (/vă rog,\s*vedeți\b/i.test(paragraphs[i])) {
      seeIndices.push(i);
    }
  }
  if (seeIndices.length >= 2 && seeIndices[0] < paragraphs.length - 1) {
    const firstBlock = paragraphs.slice(0, seeIndices[0] + 1).join("\n\n");
    const secondBlock = paragraphs.slice(seeIndices[0] + 1).join("\n\n");
    if (
      /^\*\*[^*\n]{3,180}\*\*$/.test(paragraphs[0]) ||
      META_THINKING_RX.test(firstBlock) ||
      (expectRomanianAnswer && isPredominantlyEnglish(firstBlock)) ||
      computeWordOverlapRatio(firstBlock, secondBlock) >= 0.45
    ) {
      paragraphs = paragraphs.slice(seeIndices[0] + 1);
    }
  }

  // 2. Scanăm tot prefixul (păstrând garantat cel puțin răspunsul final + eventualul rând „Vă rog, vedeți...”)
  const lastIsClosingLinkOnly =
    paragraphs.length >= 2 &&
    /^vă rog,\s*vedeți\b/i.test(paragraphs[paragraphs.length - 1]) &&
    paragraphs[paragraphs.length - 1].length < 260;

  const maxThinkingIdx = lastIsClosingLinkOnly
    ? paragraphs.length - 3
    : paragraphs.length - 2;

  let lastDetectedThinkingIdx = -1;
  for (let i = 0; i <= maxThinkingIdx; i++) {
    const p = paragraphs[i];
    const isMeta = META_THINKING_RX.test(p);
    const isEnglishBeforeRomanian = expectRomanianAnswer && isPredominantlyEnglish(p);
    const isEnglishBoldTitle =
      expectRomanianAnswer &&
      /^\*\*[^*\n]{3,180}\*\*$/.test(p) &&
      countLanguageSignals(p).roScore === 0;

    if (isMeta || isEnglishBeforeRomanian || isEnglishBoldTitle) {
      lastDetectedThinkingIdx = i;
    }
  }

  if (lastDetectedThinkingIdx >= 0) {
    paragraphs = paragraphs.slice(lastDetectedThinkingIdx + 1);
  }

  // 3. Elimină titlul bold (**Titlu**) + rezumatul gândirii în română dacă ideea este reluată în răspunsul final
  if (paragraphs.length >= 2 && /^\*\*[^*\n]{3,180}\*\*$/.test(paragraphs[0])) {
    const restAfterTitle = paragraphs.slice(1).join("\n\n");
    if (
      paragraphs.length >= 3 &&
      !/<a\s+href=/i.test(paragraphs[1]) &&
      computeWordOverlapRatio(paragraphs[1], paragraphs.slice(2).join("\n\n")) >= 0.45
    ) {
      paragraphs.shift();
      while (
        paragraphs.length > 1 &&
        !/<a\s+href=/i.test(paragraphs[0]) &&
        !/^vă rog,\s*vedeți\b/i.test(paragraphs[1]) &&
        computeWordOverlapRatio(paragraphs[0], paragraphs.slice(1).join("\n\n")) >= 0.45
      ) {
        paragraphs.shift();
      }
    } else if (/<a\s+href=/i.test(restAfterTitle) && META_THINKING_RX.test(paragraphs[0])) {
      paragraphs.shift();
    }
  }

  // 4. Fără titlu bold: dacă primul paragraf nu are link HTML și este repetat aproape integral (>=68%) mai jos
  while (
    paragraphs.length >= 2 &&
    !/<a\s+href=/i.test(paragraphs[0]) &&
    !/^vă rog,\s*vedeți\b/i.test(paragraphs[1]) &&
    computeWordOverlapRatio(paragraphs[0], paragraphs.slice(1).join("\n\n")) >= 0.68
  ) {
    paragraphs.shift();
  }

  return paragraphs.join("\n\n").trim();
}

async function cleanSiboGptAnswer(rawText = "", question = "") {
  const preCleaned = stripThinkingDeterministic(repairMojibake(String(rawText || "")), question);
  if (!preCleaned || isPingOnlyResponse(preCleaned)) return "";

  const paragraphs = preCleaned
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paragraphs.length <= 1) return preCleaned;

  try {
    const numberedParagraphs = paragraphs
      .map((p, idx) => `[PARAGRAF ${idx}]\n${p}`)
      .join("\n\n");

    const promptContents = question
      ? `ÎNTREBAREA CLIENTULUI:\n${question}\n\nTEXTUL RETURNAT DE SIBOGPT:\n${numberedParagraphs}`
      : numberedParagraphs;

    const promptConfig = {
      systemInstruction: `Primești textul returnat de SiboGPT, împărțit în paragrafe numerotate de la 0 la ${paragraphs.length - 1}.
Din cauza modului "thinking" din Gemini/WordPress AI Engine, la începutul textului pot apărea unul sau mai multe paragrafe de GÂNDIRE INTERNĂ înaintea răspunsului final destinat clientului:
1. Paragrafe de gândire în ENGLEZĂ (ex.: „I need to evaluate...”, „From my experience...”, „The user asks...”, „Let's check...”) înaintea răspunsului final în ROMÂNĂ.
2. Monolog intern în română la persoana I singular sau a III-a (ex.: „Trebuie să verific...”, „Din experiența mea...”, „Clientul întreabă...”, „Respect regulile...”) — răspunsul final Sibotherm se adresează direct clientului cu „dvs.” și la persoana I plural („propunem”, „sugerăm”).
3. O primă ciornă-rezumat (cu sau fără titlu bold „**...**”) urmată de răspunsul final care reia aceeași explicație de la capăt și se încheie de regulă cu „Vă rog, vedeți...”.

Returnează JSON cu "startParagraphIndex" = indexul exact al primului paragraf din RĂSPUNSUL FINAL destinat clientului:
- Dacă primele paragrafe reprezintă gândire internă sau o dublură preliminară, returnează indexul unde începe răspunsul final curat.
- Dacă textul începe deja direct cu răspunsul final către client (fără gândire și fără dublură), returnează 0.
- Nu alege niciodată un index care ar lăsa doar rândul final „Vă rog, vedeți...”.`,
      temperature: 0,
      thinkingConfig: { thinkingBudget: 0 },
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          startParagraphIndex: { type: Type.INTEGER }
        },
        required: ["startParagraphIndex"]
      }
    };

    let res;
    try {
      res = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: promptContents,
        config: promptConfig
      });
    } catch (_sdkErr) {
      const { thinkingConfig, ...fallbackConfig } = promptConfig;
      res = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: promptContents,
        config: fallbackConfig
      });
    }

    const jsonMatch = String(res.text || "").match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const idx = Number(parsed.startParagraphIndex);
      if (Number.isInteger(idx) && idx > 0 && idx < paragraphs.length) {
        const candidateSlice = paragraphs.slice(idx).join("\n\n").trim();
        const onlyClosingLink =
          /^vă rog,\s*vedeți\b/i.test(candidateSlice) && paragraphs.length - idx <= 1;

        if (candidateSlice && !onlyClosingLink) {
          return stripThinkingDeterministic(candidateSlice, question);
        }
      }
    }
  } catch (err) {
    console.warn(`⚠️ [CLEAN THINKING] Fallback determinist (${err.message})`);
  }

  return preCleaned;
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

      console.log(`🔍 [SIBOGPT RAW] (${rawText.length} chr): ${rawText.slice(0, 220).replace(/\n/g, " ⏎ ")}...`);

      const cleaned = await cleanSiboGptAnswer(rawText, question);
      if (cleaned) {
        console.log(`✂️ [SIBOGPT CURĂȚAT] (${cleaned.length} chr): ${cleaned.slice(0, 220).replace(/\n/g, " ⏎ ")}...`);
        return {
          answer: cleaned,
          source: typeof raw === "string" ? "sibogpt" : String(raw?.source || "sibogpt"),
          toolName: typeof raw === "string" ? "" : String(raw?.toolName || "")
        };
      }
      lastError = new Error("Răspuns gol după filtrarea ping/thinking.");
    } catch (err) {
      lastError = err;
    }

    if (attempt < retries) {
      console.warn(`⏳ [SIBOGPT RETRY] Reîncerc în 2s (${lastError?.message || "fără răspuns"})...`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  if (lastError) {
    console.warn(`⚠️ [SIBOGPT] Nu s-a putut obține răspuns: ${lastError.message}`);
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

async function findLatestBeneficiaryContext(senderEmail, currentThreadId, isWhatsAppThread) {
  try {
    const res = await gmail.users.threads.list({
      userId: "me",
      q: `from:${senderEmail} -in:trash -in:spam -subject:SMSForwarder`,
      maxResults: 10
    });
    const otherThreads = (res.data.threads || []).filter((t) => t.id && t.id !== currentThreadId);
    if (!otherThreads.length) {
      return { latestBeneficiaryLabels: [], existingEmailThread: null };
    }

    let latestBeneficiaryLabels = null;
    let existingEmailThread = null;

    for (const candidate of otherThreads) {
      const tRes = await gmail.users.threads.get({
        userId: "me",
        id: candidate.id,
        format: "METADATA",
        metadataHeaders: ["From", "Subject", "Date"]
      });
      const validMsgs = (tRes.data.messages || []).filter(
        (m) =>
          !(m.labelIds || []).includes("DRAFT") &&
          !(m.labelIds || []).includes("TRASH") &&
          !(m.labelIds || []).includes("SPAM")
      );
      if (!validMsgs.length) continue;

      const candidateLabelSet = new Set();
      for (const m of validMsgs) {
        for (const name of gmailHelper.getLabelNames(m.labelIds)) {
          candidateLabelSet.add(name);
        }
      }
      if ([...candidateLabelSet].some(isSkippedLabel)) continue;

      const candidateBeneficiaryLabels = [...candidateLabelSet].filter(isBeneficiaryLabel);

      if (!latestBeneficiaryLabels && candidateBeneficiaryLabels.length > 0) {
        latestBeneficiaryLabels = candidateBeneficiaryLabels;
      }

      const firstSubject = repairMojibake(
        gmailHelper.getHeader(validMsgs[0].payload?.headers || [], "Subject")
      );
      const candidateIsWhatsApp = firstSubject.includes("WhatsApp");

      if (
        !isWhatsAppThread &&
        !candidateIsWhatsApp &&
        !existingEmailThread &&
        candidateBeneficiaryLabels.length > 0
      ) {
        let lastClientMsgId = null;
        for (let i = validMsgs.length - 1; i >= 0; i--) {
          const msgSender = gmailHelper.parseEmailAddress(
            gmailHelper.getHeader(validMsgs[i].payload?.headers || [], "From")
          );
          if (msgSender.toLowerCase() === senderEmail.toLowerCase()) {
            lastClientMsgId = validMsgs[i].id;
            break;
          }
        }

        existingEmailThread = {
          threadId: candidate.id,
          beneficiaryLabels: candidateBeneficiaryLabels,
          lastClientMsgId
        };
      }

      if (latestBeneficiaryLabels && (isWhatsAppThread || existingEmailThread)) {
        break;
      }
    }

    return {
      latestBeneficiaryLabels: latestBeneficiaryLabels || [],
      existingEmailThread
    };
  } catch (err) {
    console.warn(`⚠️ [ISTORIC FIRE] Eroare la căutarea firului anterior pentru ${senderEmail}: ${err.message}`);
    return { latestBeneficiaryLabels: [], existingEmailThread: null };
  }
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

async function processThread(threadId, { force = false } = {}) {
  try {
    const threadRes = await gmail.users.threads.get({ userId: "me", id: threadId, format: "FULL" });
    const messages = threadRes.data.messages || [];
    if (!messages.length) return { status: "empty" };

    const nonDraftMessages = messages.filter((m) => !(m.labelIds || []).includes("DRAFT"));
    if (!nonDraftMessages.length) return { status: "only_draft" };

    const lastRealMsg = nonDraftMessages[nonDraftMessages.length - 1];
    if ((lastRealMsg.labelIds || []).includes("SENT")) {
      return { status: "already_replied" };
    }

    const lastOverallMsg = messages[messages.length - 1];
    if (!force && (lastOverallMsg.labelIds || []).includes("DRAFT")) {
      return { status: "already_has_draft" };
    }

    const senderEmail = gmailHelper.parseEmailAddress(
      gmailHelper.getHeader(lastRealMsg.payload.headers, "From")
    );
    const subject = repairMojibake(gmailHelper.getHeader(lastRealMsg.payload.headers, "Subject"));
    console.log(`🔎 [ANALIZĂ] Verific firul de la ${senderEmail} („${subject}”)...`);

    if (gmailHelper.shouldIgnoreSender(senderEmail)) {
      console.log(`ℹ️ [IGNORAT] Expeditor exclus: ${senderEmail}`);
      return { status: "ignored_sender" };
    }

    const threadLabelSet = new Set();
    for (const m of nonDraftMessages) {
      for (const name of gmailHelper.getLabelNames(m.labelIds)) threadLabelSet.add(name);
    }
    if ([...threadLabelSet].some(isSkippedLabel)) {
      console.log(`ℹ️ [IGNORAT] Firul are etichetă exclusă.`);
      return { status: "skipped_label" };
    }

    const isWhatsAppThread = subject.includes("WhatsApp");

    // PASUL 2 (activ automat dacă fișierul temaProiect.js este prezent în proiect)
    if (temaProiect && typeof temaProiect.tryHandleTemaProiectThread === "function") {
      try {
        const temaOutcome = await temaProiect.tryHandleTemaProiectThread({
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
        });
        if (temaOutcome?.handled) {
          return temaOutcome.result;
        }
      } catch (temaErr) {
        console.error(`⚠️ [TEMA PROIECT] Eroare în temaProiect, continui pe Pasul 1: ${temaErr.message}`);
      }
    }

    // Verificăm cine a semnat ultimul nostru mail trimis (SENT) din acest fir
    const lastRealMsgLabelSet = new Set(gmailHelper.getLabelNames(lastRealMsg.labelIds));
    let lastSentMsg = null;
    for (let i = nonDraftMessages.length - 1; i >= 0; i--) {
      if ((nonDraftMessages[i].labelIds || []).includes("SENT")) {
        lastSentMsg = nonDraftMessages[i];
        break;
      }
    }

    let replyColleagueLabel = null;
    if (lastSentMsg) {
      const sentBody = repairMojibake(gmailHelper.extractBodyText(lastSentMsg.payload));
      replyColleagueLabel = detectColleagueLabelFromSentText(sentBody);
    }

    // 1. Recunoaștere beneficiar: cod în Google Contacts SAU etichete reale deja existente în Gmail
    const contactName = gmailHelper.getContactByEmail(senderEmail);
    const hasContactCode = CONTACT_CODE_REGEX.test(contactName);
    const currentThreadBeneficiaryLabels = [...threadLabelSet].filter(isBeneficiaryLabel);

    let latestHistoricalLabels = [];
    let existingEmailThread = null;

    if (currentThreadBeneficiaryLabels.length === 0) {
      const historyCtx = await findLatestBeneficiaryContext(
        senderEmail,
        threadId,
        isWhatsAppThread
      );
      latestHistoricalLabels = historyCtx.latestBeneficiaryLabels;
      existingEmailThread = historyCtx.existingEmailThread;
    }

    const clientLabels =
      currentThreadBeneficiaryLabels.length > 0
        ? currentThreadBeneficiaryLabels
        : latestHistoricalLabels;

    const isExistingBeneficiary = hasContactCode || clientLabels.length > 0;

    if (!isExistingBeneficiary) {
      if (replyColleagueLabel && !lastRealMsgLabelSet.has(replyColleagueLabel)) {
        try {
          await gmailHelper.applyLabels(gmail, threadId, [replyColleagueLabel]);
          console.log(`🏷️ [ETICHETĂ COLEG] Aplicat ${replyColleagueLabel} pe firul ${senderEmail}`);
        } catch (lblErr) {
          console.warn(`⚠️ [ETICHETĂ COLEG] Nu s-a putut aplica ${replyColleagueLabel}: ${lblErr.message}`);
        }
      }
      console.log(`ℹ️ [NON-BENEFICIAR - IGNORAT LA PASUL 1] ${senderEmail} nu este beneficiar existent.`);
      return { status: "non_beneficiary_skipped", senderEmail, colleagueLabel: replyColleagueLabel };
    }

    // 2. Detectăm dacă beneficiarul a deschis un fir nou paralel (fără etichete pe firul nou)
    const openedNewParallelThread =
      !isWhatsAppThread &&
      currentThreadBeneficiaryLabels.length === 0 &&
      Boolean(existingEmailThread) &&
      nonDraftMessages.length === 1;

    if (openedNewParallelThread) {
      console.log(
        `⚠️ [FIR NOU PARALEL] Beneficiarul ${senderEmail} a deschis un mail nou în loc să răspundă în firul existent (${existingEmailThread.threadId}). Copiez strict etichetele deja avute: ${clientLabels.join(", ")}`
      );
    }

    const unansweredTexts = [];
    for (let i = nonDraftMessages.length - 1; i >= 0; i--) {
      if ((nonDraftMessages[i].labelIds || []).includes("SENT")) break;
      const rawBody = repairMojibake(gmailHelper.extractBodyText(nonDraftMessages[i].payload)).trim();
      const cleanBody = stripQuotedReply(rawBody);
      if (cleanBody) unansweredTexts.unshift(cleanBody);
    }
    const unansweredCombined = unansweredTexts.filter(Boolean).join("\n\n").trim();

    const conversationText = nonDraftMessages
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

    const clientProfile = describeClientProfile(contactName, clientLabels);
    const rawQuestion = `${subject}\n${unansweredCombined}`.trim();

    let result;

    if (!hasAnyQuestionOrRequest(unansweredCombined)) {
      result = {
        isTechnicalQuestion: false,
        replyPlain: "",
        replyHtml: "",
        reason: "Mesaj scurt fără întrebare tehnică"
      };
    } else {
      const siboData = await querySiboGptSafe({
        question: unansweredCombined || subject,
        clientProfile,
        subject,
        retries: 1
      });

      if (siboData.answer && !isSiboImpostorRefusal(siboData.answer)) {
        const bodies = buildDirectCopyPasteBodies(siboData.answer, isWhatsAppThread);
        console.log(`📋 [COPY-PASTE] Răspuns tehnic curat preluat din SiboGPT.`);
        result = {
          isTechnicalQuestion: true,
          replyPlain: bodies.replyPlain,
          replyHtml: bodies.replyHtml,
          reason: `Răspuns copiat direct din SiboGPT (${siboData.source})`
        };
      } else {
        const knowledgeContext = getKnowledgeForQuery(rawQuestion);
        console.log(`🧠 [GEMINI FALLBACK] Generez răspunsul tehnic pentru beneficiarul ${senderEmail}...`);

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
  - Pe fir WhatsApp (${isWhatsAppThread}), scrie și mai scurt, fără semnătură și lasă replyHtml gol ("").`;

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
                replyPlain: { type: Type.STRING },
                replyHtml: { type: Type.STRING },
                reason: { type: Type.STRING }
              },
              required: ["isTechnicalQuestion", "replyPlain", "replyHtml", "reason"]
            }
          }
        });

        const jsonMatch = String(response.text || "").match(/\{[\s\S]*\}/);
        result = JSON.parse(jsonMatch ? jsonMatch[0] : response.text);
      }
    }

    // 3. Aplicare etichete:
    // - #Fl / #Bo / #Co / #Că / #Ed / #So după semnătura ultimului nostru mail SENT din fir;
    // - etichetele existente ale beneficiarului DOAR dacă firul curent nu avea deja etichete de beneficiar.
    const labelsToApply = new Set();

    if (replyColleagueLabel && !lastRealMsgLabelSet.has(replyColleagueLabel)) {
      labelsToApply.add(replyColleagueLabel);
    }

    if (currentThreadBeneficiaryLabels.length === 0) {
      for (const lbl of clientLabels) {
        if (!threadLabelSet.has(lbl)) labelsToApply.add(lbl);
      }
      if (
        openedNewParallelThread &&
        OUT_OF_THREAD_LABEL &&
        !threadLabelSet.has(OUT_OF_THREAD_LABEL)
      ) {
        labelsToApply.add(OUT_OF_THREAD_LABEL);
      }
    }

    if (labelsToApply.size > 0) {
      await gmailHelper.applyLabels(gmail, threadId, [...labelsToApply]);
      console.log(`🏷️ [ETICHETE] Aplicat pe firul ${senderEmail}: ${[...labelsToApply].join(", ")}`);
    }

    if (!result.isTechnicalQuestion) {
      console.log(`ℹ️ [FĂRĂ CIORNĂ TEHNICĂ] ${senderEmail}: ${result.reason}`);
      return { status: "not_technical", reason: result.reason };
    }

    // 4. Salvare ciornă: în firul curent (implicit) SAU în firul deja început (dacă REPLY_IN_EXISTING_THREAD=true)
    let targetThreadId = threadId;
    let targetLastMsg = lastRealMsg;

    if (
      REPLY_IN_EXISTING_THREAD &&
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
            `🔀 [READUCERE ÎN FIRUL VECHI] Plasez ciorna direct în firul existent ${targetThreadId} pentru ${senderEmail}.`
          );
        }
      } catch (mergeErr) {
        console.warn(`⚠️ [READUCERE ÎN FIRUL VECHI] Rămân pe firul curent (${mergeErr.message})`);
      }
    }

    await gmailHelper.upsertTechnicalDraft(gmail, {
      threadId: targetThreadId,
      lastMessage: targetLastMsg,
      plainBody: result.replyPlain,
      htmlBody: isWhatsAppThread ? "" : result.replyHtml,
      includeSignature: !isWhatsAppThread
    });

    console.log(
      `📝 [CIORNĂ BENEFICIAR CREATĂ] Salvată în firul ${targetThreadId} pentru ${senderEmail} („${subject}”)`
    );
    return {
      status: "draft_created",
      subject,
      threadId: targetThreadId,
      colleagueLabel: replyColleagueLabel,
      openedNewParallelThread
    };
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

app.get("/", (_req, res) =>
  res.send(`Sibo-AI activ (Pasul 1${temaProiect ? " + Pasul 2 Temă proiect" : ""})`)
);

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
    const outcome = await processThread(threadId, { force: true });
    res.json(outcome);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/test-tema", async (req, res) => {
  try {
    const email = (req.query.email || "").trim();
    if (!email) return res.status(400).send("Adaugă ?email=adresa@exemplu.com");
    if (temaProiect && typeof temaProiect.refreshTemaResponses === "function") {
      await temaProiect.refreshTemaResponses(oAuth2Client, { force: true });
    }
    const list = await gmail.users.threads.list({
      userId: "me",
      q: `from:${email} -subject:SMSForwarder`,
      maxResults: 1
    });
    const threadId = list.data.threads?.[0]?.id;
    if (!threadId) return res.status(404).send(`Nu am găsit fir de la ${email}`);
    const outcome = await processThread(threadId, { force: true });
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
  if (temaProiect && typeof temaProiect.refreshTemaResponses === "function") {
    await temaProiect.refreshTemaResponses(oAuth2Client, { force: true });
  }

  setInterval(pollGmailHistory, 15000);
  setInterval(() => gmailHelper.syncMetadata(oAuth2Client), 1800000);
  setInterval(() => refreshKnowledge(oAuth2Client), 1800000);
  if (temaProiect && typeof temaProiect.refreshTemaResponses === "function") {
    setInterval(() => temaProiect.refreshTemaResponses(oAuth2Client), 180000);
  }
});
