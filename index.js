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
      console.log(`ℹ️ [SKIP] ${senderEmail} nu este încă marcat ca beneficiar.`);
      return { status: "not_beneficiary" };
    }

    // Adunăm toate mesajele consecutive ale clientului de după ultimul răspuns trimis de Sibotherm
    const unansweredTexts = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      if ((messages[i].labelIds || []).includes("SENT")) break;
      unansweredTexts.unshift(gmailHelper.extractBodyText(messages[i].payload).trim());
    }
    const unansweredCombined = unansweredTexts.filter(Boolean).join("\n\n");

    const conversationText = messages
      .slice(-6)
      .map(m => {
        const from = gmailHelper.getHeader(m.payload.headers, "From");
        const date = gmailHelper.getHeader(m.payload.headers, "Date");
        const text = gmailHelper.extractBodyText(m.payload).trim().slice(0, 3500);
        return `[${date}] ${from}:\n${text}`;
      })
      .join("\n\n---\n\n");

    const isWhatsAppThread = subject.includes("WhatsApp");
    const clientProfile = describeClientProfile(contactName, [...allClientLabels]);
    const knowledgeContext = getKnowledgeForQuery(`${subject}\n${unansweredCombined}`);

    console.log(`🧠 [GEMINI] Generez răspunsul tehnic pentru ${senderEmail}...`);

    const systemInstruction = `Ești inginerul de suport tehnic Sibotherm (semnezi ca Flavius) și pregătești ciorne de răspuns pentru beneficiarii existenți.
REGULI OBLIGATORII:
1. Analizează toate mesajele beneficiarului rămase fără răspuns în fir. Dacă niciunul nu conține o întrebare tehnică sau de șantier/exploatare (de exemplu este doar „Mulțumesc” sau o dovadă de plată OP), setează isTechnicalQuestion = false.
2. Dacă există o întrebare tehnică rămasă fără răspuns, răspunde EXCLUSIV pe baza informațiilor din BAZA TEHNICĂ VECTORS și ȘABLOANE MAIL, adaptat la echipamentele și serviciile beneficiarului. Nu inventa parametri, prețuri sau linkuri inexistente în bază.
3. Stilul Sibotherm către client:
   - Adresare cu „dvs”, fără introduceri lungi. Intră direct în răspuns pe puncte numerotate (1., 2.) sau subtitluri scurte.
   - Dacă beneficiarul semnalează o eroare sau o funcționare neclară și lipsesc date, cere punctual poza cu parametrii din controller sau verificarea parametrului concret.
   - Folosește ghilimele românești „” și evită expresia „de zile”.
   - Pe e-mail normal, integrează linkurile relevante cu <a href="URL">text</a> și încheie exact cu:
     <br>---<br><a href="https://www.sibotherm.com/">sibotherm.com</a><br>Flavius<br>0750400196
   - Pe fir WhatsApp (${isWhatsAppThread}), scrie scurt, fără semnătură pe 3 rânduri.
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
            replyHtml: { type: Type.STRING },
            replyPlain: { type: Type.STRING },
            reason: { type: Type.STRING }
          },
          required: ["isTechnicalQuestion", "additionalLabels", "replyHtml", "replyPlain", "reason"]
        }
      }
    });

    const result = JSON.parse(response.text);

    const validExtra = (result.additionalLabels || []).filter(l =>
      ASSIGNABLE_PRODUCT_LABELS.includes(l)
    );
    const labelsToEnsure = [...new Set([...allClientLabels, ...validExtra])].filter(
      l => !threadLabelSet.has(l)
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
      htmlBody: result.replyHtml,
      plainBody: result.replyPlain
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

// Rută de test rapid pe ultimul fir al unei adrese, fără să mai trimiți mail nou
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
