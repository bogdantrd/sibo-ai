const { google } = require("googleapis");

let cachedEntries = [];
let cachedTemplatesText = "";
let fullKnowledgeBlock = "";

async function refreshKnowledge(auth) {
  const sheets = google.sheets({ version: "v4", auth });

  // 1. Citire Vectors
  const vId = process.env.VECTORS_SHEET_ID;
  const vMeta = await sheets.spreadsheets.get({ spreadsheetId: vId });
  const vTab = vMeta.data.sheets[0].properties.title;
  const vRes = await sheets.spreadsheets.values.get({
    spreadsheetId: vId,
    range: `'${vTab}'!A2:L`
  });

  const rows = vRes.data.values || [];
  cachedEntries = rows
    .filter(r => r[3] && (!r[5] || r[5].toLowerCase() === "ok"))
    .map(r => ({
      id: r[0] || "",
      title: (r[2] || "").trim(),
      content: (r[3] || "").trim(),
      url: (r[11] || "").trim()
    }));

  // 2. Citire toate foile din Șabloane_mail
  const tId = process.env.TEMPLATES_SHEET_ID;
  const tMeta = await sheets.spreadsheets.get({ spreadsheetId: tId });
  const tabNames = tMeta.data.sheets.map(s => s.properties.title);

  const templateSections = [];
  for (const tab of tabNames) {
    const tRes = await sheets.spreadsheets.values.get({
      spreadsheetId: tId,
      range: `'${tab}'!A1:F200`
    });
    const tabRows = (tRes.data.values || [])
      .map(r => r.filter(Boolean).join(" | ").trim())
      .filter(Boolean);
    if (tabRows.length) {
      templateSections.push(`=== FOAIA ȘABLOANE: ${tab} ===\n${tabRows.join("\n---\n")}`);
    }
  }
  cachedTemplatesText = templateSections.join("\n\n");

  const vectorsFormatted = cachedEntries
    .map(e => `### ${e.title}${e.url ? ` (URL: ${e.url})` : ""}\n${e.content}`)
    .join("\n\n");

  fullKnowledgeBlock = `=== BAZA TEHNICĂ VECTORS ===\n${vectorsFormatted}\n\n${cachedTemplatesText}`;
  console.log(`✅ [CUNOȘTINȚE] ${cachedEntries.length} intrări Vectors și ${tabNames.length} foi Șabloane încărcate (${fullKnowledgeBlock.length} caractere).`);
}

function getKnowledgeForQuery(queryText) {
  // Dacă încape confortabil în fereastra modelului, trimitem tot blocul (profită de caching-ul de prefix Gemini)
  if (fullKnowledgeBlock.length <= 900000) return fullKnowledgeBlock;

  const words = (queryText || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length >= 3);

  const scored = cachedEntries.map(entry => {
    const hay = `${entry.title} ${entry.content}`.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (entry.title.toLowerCase().includes(w)) score += 4;
      if (hay.includes(w)) score += 1;
    }
    return { entry, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const topVectors = scored
    .slice(0, 60)
    .map(({ entry }) => `### ${entry.title}${entry.url ? ` (URL: ${entry.url})` : ""}\n${entry.content}`)
    .join("\n\n");

  return `=== BAZA TEHNICĂ VECTORS (SELECȚIE) ===\n${topVectors}\n\n${cachedTemplatesText}`;
}

module.exports = { refreshKnowledge, getKnowledgeForQuery };
