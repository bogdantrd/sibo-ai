const { google } = require("googleapis");

let cachedEntries = [];
let cachedTemplateBlocks = [];

async function refreshKnowledge(auth) {
  const sheets = google.sheets({ version: "v4", auth });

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

  const tId = process.env.TEMPLATES_SHEET_ID;
  const tMeta = await sheets.spreadsheets.get({ spreadsheetId: tId });
  const tabNames = tMeta.data.sheets.map(s => s.properties.title);

  const blocks = [];
  for (const tab of tabNames) {
    const tRes = await sheets.spreadsheets.values.get({
      spreadsheetId: tId,
      range: `'${tab}'!A1:F200`
    });
    for (const r of tRes.data.values || []) {
      const line = r.filter(Boolean).join(" | ").trim();
      if (line) blocks.push({ tab, text: line });
    }
  }
  cachedTemplateBlocks = blocks;

  console.log(
    `✅ [CUNOȘTINȚE] ${cachedEntries.length} articole Vectors și ${cachedTemplateBlocks.length} rânduri Șabloane (${tabNames.length} foi) încărcate.`
  );
}

function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length >= 3);
}

function getKnowledgeForQuery(queryText) {
  const words = [...new Set(tokenize(queryText))];

  const scoredVectors = cachedEntries.map((entry, idx) => {
    const titleLow = entry.title.toLowerCase();
    const contentLow = entry.content.toLowerCase();
    let score = idx === 0 ? 2 : 0;
    for (const w of words) {
      if (titleLow.includes(w)) score += 5;
      if (contentLow.includes(w)) score += 1;
    }
    return { entry, score };
  });

  scoredVectors.sort((a, b) => b.score - a.score);
  const topVectors = scoredVectors
    .slice(0, 25)
    .map(({ entry }) => `### ${entry.title}${entry.url ? ` (URL: ${entry.url})` : ""}\n${entry.content}`)
    .join("\n\n");

  const scoredTemplates = cachedTemplateBlocks.map(b => {
    const low = b.text.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (low.includes(w)) score += 2;
    }
    return { b, score };
  });

  scoredTemplates.sort((a, b) => b.score - a.score);
  const topTemplates = scoredTemplates
    .slice(0, 40)
    .map(({ b }) => `[Foaia ${b.tab}] ${b.text}`)
    .join("\n---\n");

  return `=== BAZA TEHNICĂ VECTORS ===\n${topVectors}\n\n=== ȘABLOANE MAIL ===\n${topTemplates}`;
}

module.exports = { refreshKnowledge, getKnowledgeForQuery };
