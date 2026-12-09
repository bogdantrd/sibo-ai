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

function isSkippedLabel(name) {
  if (!name) return false;
  return SKIP_EXACT_LABELS.has(name) || name.startsWith("f.") || name.startsWith("t.");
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
    .filter(l => LABEL_DESCRIPTIONS[l] || l.startsWith("cM/"))
    .map(l => `${l} (${LABEL_DESCRIPTIONS[l] || "Comandă materiale"})`);
  if (explained.length) details.push(`Servicii și produse active: ${explained.join("; ")}`);
  return details.join("\n");
}

module.exports = {
  ASSIGNABLE_PRODUCT_LABELS,
  CONTACT_CODE_REGEX,
  isBeneficiaryLabel,
  isSkippedLabel,
  inferLabelsFromContact,
  describeClientProfile
};
