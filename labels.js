const BENEFICIARY_LABELS = [
  "P♨️", "P⛽", "P🚿",
  "L♨️", "L🚿", "L⛽", "L🅱️", "L🔥",
  "L.PIF", "L.Rep. de făcut", "L.Rep. rezolvat", "Rep.🅱️",
  "cE⛽", "cE🅱️", "cE🔥", "cM"
];

const ASSIGNABLE_PRODUCT_LABELS = [
  "P♨️", "P⛽", "P🚿",
  "L♨️", "L🚿", "L⛽", "L🅱️", "L🔥",
  "cE⛽", "cE🅱️", "cE🔥", "cM", "p.Asistență"
];

const COLLEAGUE_LABELS = ["#Bo", "#Că", "#Co", "#Ed", "#Fl", "#So"];

function buildPhoneRegex(phone) {
  if (!phone) return null;
  const core9 = String(phone).replace(/\D+/g, "").replace(/^0/, "");
  return new RegExp(`(?:^|\\D)(?:\\+?40|0)${core9}(?=$|\\D)`);
}

// Asociere semnătură din ultimul mail trimis (SENT) -> etichetă coleg în Gmail
const COLLEAGUE_SIGNATURES = [
  {
    label: "#Bo",
    nameRegex: /(?:^|[^\p{L}\p{N}])bogdan(?=$|[^\p{L}\p{N}])/iu,
    phoneRegex: null
  },
  {
    label: "#Că",
    nameRegex: /(?:^|[^\p{L}\p{N}])c[ăa]lin(?=$|[^\p{L}\p{N}])/iu,
    phoneRegex: buildPhoneRegex("0758438289")
  },
  {
    label: "#Co",
    nameRegex: /(?:^|[^\p{L}\p{N}])corina(?=$|[^\p{L}\p{N}])/iu,
    phoneRegex: buildPhoneRegex("0750476015")
  },
  {
    label: "#Ed",
    nameRegex: /(?:^|[^\p{L}\p{N}])eduard(?=$|[^\p{L}\p{N}])/iu,
    phoneRegex: null
  },
  {
    label: "#Fl",
    nameRegex: /(?:^|[^\p{L}\p{N}])flavius(?=$|[^\p{L}\p{N}])/iu,
    phoneRegex: buildPhoneRegex("0750400196")
  },
  {
    label: "#So",
    nameRegex: /(?:^|[^\p{L}\p{N}])sonia(?=$|[^\p{L}\p{N}])/iu,
    phoneRegex: buildPhoneRegex("0750428827")
  }
];

const SKIP_EXACT_LABELS = new Set([
  "Nu•client", "z⛔", "Furnizori X", "_💰", "Goo", "Acces", "zSite", "zGPT"
]);

const LABEL_DESCRIPTIONS = {
  "P♨️": "Proiect tehnic IPAT (încălzire/răcire în pardoseală)",
  "P⛽": "Proiect / breviar dimensionare pompă de căldură (PdC)",
  "P🚿": "Proiect instalații sanitare",
  "L♨️": "Lucrare IPAT executată cu montaj Sibotherm",
  "L🚿": "Lucrare instalații sanitare executată cu montaj Sibotherm",
  "L⛽": "Montaj pompă de căldură (PdC) executat de Sibotherm",
  "L🅱️": "Montaj boiler cu PdC all-in-one executat de Sibotherm",
  "L🔥": "Montaj centrală termică pe gaz/GPL (CTgaz) executat de Sibotherm",
  "cE⛽": "Pompă de căldură (PdC) cumpărată de la Sibotherm",
  "cE🅱️": "Boiler cu PdC all-in-one cumpărat de la Sibotherm",
  "cE🔥": "Centrală pe gaz/GPL cumpărată de la Sibotherm",
  "cM": "Pachet materiale cumpărat de la Sibotherm"
};

// Recunoaște coduri din Contact de forma: P26, P25, LP26, L26P25, LPdC26, Lpdc26LP23
const CONTACT_CODE_REGEX = /\b(LPdC|LP|L|P)\d{2}(?:(LPdC|LP|L|P)\d{2})?\b/i;

function isBeneficiaryLabel(name) {
  if (!name) return false;
  return (
    BENEFICIARY_LABELS.includes(name) ||
    name.startsWith("cM/") ||
    name.startsWith("P♨️/")
  );
}

function isColleagueLabel(name) {
  if (!name) return false;
  return COLLEAGUE_LABELS.includes(name);
}

function isSkippedLabel(name) {
  if (!name) return false;
  return SKIP_EXACT_LABELS.has(name) || name.startsWith("f.") || name.startsWith("t.");
}

// Detectează eticheta colegului (#Bo, #Că, #Co, #Ed, #Fl, #So) din semnătura ultimului mail SENT
function detectColleagueLabelFromSentText(rawSentText = "") {
  let text = String(rawSentText || "")
    .replace(/\r\n/g, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ");

  // Tăiem istoricul citat din reply (inclusiv antetele Gmail împărțite pe 2 rânduri)
  const quoteCutPatterns = [
    /\n(?:În|Pe|On)\s+[\s\S]{5,300}?(?:\ba\s+scris|\bwrote):\s*(?:\n|$)/i,
    /\n[^\n]{3,220}?(?:<[^>]+@[^>]+>|\[mailto:[^\]]+\])[\s\S]{0,60}?(?:\ba\s+scris|\bwrote):\s*(?:\n|$)/i,
    /\n-{2,}\s*(?:Original Message|Mesaj original|Forwarded message|Mesaj redirecționat)\s*-{2,}/i,
    /\n(?:From|De la):\s+[^\n]+\n(?:Sent|Date|Trimis|Data):\s+/i
  ];

  for (const rx of quoteCutPatterns) {
    const match = rx.exec(text);
    if (match && match.index > 0) {
      text = text.slice(0, match.index);
    }
  }

  const cleanLines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(">") && !/<[^>]+@[^>]+>|\b(a\s+scris|wrote):$/i.test(l));

  if (!cleanLines.length) return null;

  // Verificăm ultimele 6 linii de jos în sus (zona semnăturii), excluzând formulele de adresare către client
  const tailLines = cleanLines.slice(-6);
  const vocativeGreetingRx =
    /^(bună|buna|salut|stimate|stimată|stimata|dragă|draga|dl\.?|dna\.?|mulțumesc|multumesc|mersi)\b/iu;

  for (let i = tailLines.length - 1; i >= 0; i--) {
    const line = tailLines[i];
    const compactPhoneLine = line.replace(/[\s.\-()]/g, "");

    // 1. Verificare după numărul de telefon din semnătură (100% unic)
    for (const colleague of COLLEAGUE_SIGNATURES) {
      if (colleague.phoneRegex && colleague.phoneRegex.test(compactPhoneLine)) {
        return colleague.label;
      }
    }

    // 2. Verificare după prenume pe rând scurt de semnătură (inclusiv pentru #Bo și #Ed)
    if (line.length <= 55) {
      if (cleanLines.length === 1 && vocativeGreetingRx.test(line)) continue;
      if (line === cleanLines[0] && cleanLines.length > 1 && vocativeGreetingRx.test(line)) continue;

      for (const colleague of COLLEAGUE_SIGNATURES) {
        if (colleague.nameRegex.test(line)) {
          return colleague.label;
        }
      }
    }
  }

  return null;
}

function inferLabelsFromContact(contactName) {
  if (!contactName || !CONTACT_CODE_REGEX.test(contactName)) return [];
  const inferred = new Set();
  if (/\bLPdC\d{2}/i.test(contactName)) {
    inferred.add("P⛽");
    inferred.add("L⛽");
  }
  if (/\b(?:LP\d{2}|L\d{2}P\d{2})/i.test(contactName)) {
    inferred.add("P♨️");
    inferred.add("L♨️");
  } else if (/\bP\d{2}\b/i.test(contactName)) {
    inferred.add("P♨️");
  } else if (/\bL\d{2}\b/i.test(contactName)) {
    inferred.add("L♨️");
  }
  if (/\bpdc\b/i.test(contactName) && !inferred.has("L⛽")) {
    inferred.add("cE⛽");
  }
  return [...inferred];
}

function describeClientProfile(contactName, labelNames) {
  const details = [];
  if (contactName) details.push(`Contact Google: ${contactName}`);
  const explained = labelNames
    .filter((l) => LABEL_DESCRIPTIONS[l] || l.startsWith("cM/"))
    .map((l) => `${l} (${LABEL_DESCRIPTIONS[l] || "Comandă materiale"})`);
  if (explained.length) details.push(`Servicii și produse active: ${explained.join("; ")}`);
  return details.join("\n");
}

module.exports = {
  BENEFICIARY_LABELS,
  ASSIGNABLE_PRODUCT_LABELS,
  COLLEAGUE_LABELS,
  COLLEAGUE_SIGNATURES,
  CONTACT_CODE_REGEX,
  isBeneficiaryLabel,
  isColleagueLabel,
  isSkippedLabel,
  detectColleagueLabelFromSentText,
  inferLabelsFromContact,
  describeClientProfile
};
