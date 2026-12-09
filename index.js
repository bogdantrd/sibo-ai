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

async function processThread(threadId) {
  try {
    const threadRes = await gmail.users.threads.get({ userId: "me", id: threadId, format: "FULL" });
    const messages = threadRes.data.messages || [];
    if (!messages.length) return;

    const lastMsg = messages[messages.length - 1];
    if ((lastMsg.labelIds || []).includes("SENT") || (lastMsg.labelIds || []).includes("DRAFT")) return;

    const senderEmail = gmailHelper.parseEmailAddress(
      gmailHelper.getHeader(lastMsg.payload.headers, "From")
    );
    if (gmailHelper.shouldIgnoreSender(senderEmail)) return;

    // Colectăm etichetele deja prezente pe fir
    const threadLabelSet = new Set();
    for (const m of messages) {
      for (const name of gmailHelper.getLabelNames(m.labelIds)) threadLabelSet.add(name);
    }
    if ([...threadLabelSet].some(isSkippedLabel)) return;

    // Verificăm Contactul și istoricul de etichete al expeditorului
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
      return;
    }

    // Construim istoricul conversației din fir
    const conversationText = messages
      .slice(-6)
      .map(m => {
        const from = gmailHelper.getHeader(m.payload.headers, "From");
        const date = gmailHelper.getHeader(m.payload.headers, "Date");
        const text = gmailHelper.extractBodyText(m.payload).trim().slice(0, 4000);
        return `[${date}] ${from}:\n${text}`;
      })
      .join("\n\n---\n\n");

    const latestQuestionText = gmailHelper.extractBodyText(lastMsg.payload).trim();
    const subject = gmailHelper.getHeader(lastMsg.payload.headers, "Subject");
    const isWhatsAppThread = subject.includes("WhatsApp");
    const clientProfile = describeClientProfile(contactName, [...allClientLabels]);
    const knowledgeContext = getKnowledgeForQuery(`${subject}\n${latestQuestionText}`);

    const systemInstruction = `Ești inginerul de suport tehnic Sibotherm (semnezi ca Flavius) și pregătești ciorne de răspuns pentru beneficiarii existenți.
REGULI OBLIGATORII:
1. Analizează ultimul mesaj al beneficiarului. Dacă NU conține nicio întrebare tehnică sau de șantier/exploatare (de exemplu este doar „Mulțumesc”, o dovadă de plată OP, o confirmare scurtă), setează isTechnicalQuestion = false.
2. Dacă este întrebare tehnică, răspunde EXCLUSIV pe baza informațiilor din BAZA TEHNICĂ VECTORS și ȘABLOANE, adaptat la echipamentele și serviciile pe care beneficiarul le are deja în profil. Nu inventa parametri, prețuri sau linkuri inexistente în bază.
3. Stilul Sibotherm către client:
   - Adresare politicoasă cu „dvs”, dar fără introduceri lungi („Bună ziua, vă mulțumim pentru mesaj...”). Intră direct în răspuns pe puncte numerotate (1., 2., 3.) sau cu un subtitlu scurt.
   - Dacă beneficiarul semnalează o eroare sau o funcționare neclară (ex. AHS, fluxostat E8, debite, curbe) și lipsesc date pentru diagnostic, cere punctual exact poza cu parametrii din controller sau verificarea parametrului concret.
   - Folosește ghilimele românești „” și evită expresia „de zile”.
   - Dacă este fir de e-mail normal, integrează linkurile relevante din bază cu <a href="URL">text</a> și încheie exact cu:
     <br>---<br><a href="https://www.sibotherm.com/">sibotherm.com</a><br>Flavius<br>0750400196
   - Dacă este fir WhatsApp (${isWhatsAppThread}), scrie răspunsul mai scurt, fără HTML complex și fără semnătură pe 3 rânduri.
4. La additionalLabels poți propune DOAR etichete din lista: ${ASSIGNABLE_PRODUCT_LABELS.join(", ")}, strict dacă rezultă clar din profil/mesaj.`;

    const response = await ai.models.generateContent({
      model: process.env.GEMINI_MODEL || "gemini-2.5-pro",
      contents: `PROFIL BENEFICIAR:\n${clientProfile}\n\nSUBIECT FIR: ${subject}\n\nCONVERSAȚIE:\n${conversationText}\n\n${knowledgeContext}`,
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

    // Aplicăm pe fir etichetele moștenite din Contact/istoric + cele valide confirmate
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
      return;
    }

    await gmailHelper.upsertTechnicalDraft(gmail, {
      threadId,
      lastMessage: lastMsg,
      htmlBody: result.replyHtml,
      plainBody: result.replyPlain
    });
    console.log(`📝 [CIORNĂ CREATĂ] Răspuns tehnic pregătit pentru ${senderEmail} (${subject})`);
  } catch (err) {
    console.error(`❌ [EROARE FIR]:`, err.message);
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
          const first = processedMessages.values().next().value;
          processedMessages.delete(first);
        }

        if ((msg.labelIds || []).includes("SENT") || (msg.labelIds || []).includes("DRAFT")) continue;

        // Debounce 45 secunde pe fir (grupează completările rapide sau mesajele de WhatsApp)
        if (pendingThreads.has(msg.threadId)) clearTimeout(pendingThreads.get(msg.threadId));
        pendingThreads.set(
          msg.threadId,
          setTimeout(() => {
            pendingThreads.delete(msg.threadId);
            processThread(msg.threadId);
          }, 45000)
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

const PORT = process.env.PORT || 10001;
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
