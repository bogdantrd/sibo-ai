const { google } = require("googleapis");

let cachedEntries = [];
let cachedTemplateBlocks = [];

function parseCsvRows(csvText = "") {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  const s = String(csvText || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function parseVectorRows(allRows = []) {
  if (!allRows.length) return [];

  let idIdx = 0;
  let titleIdx = 2;
  let contentIdx = 3;
  let statusIdx = 5;
  let urlIdx = 11;
  let dataRows = allRows;

  const firstRow = allRows[0].map((c) => String(c || "").trim().toLowerCase());
  if (firstRow.includes("content") && firstRow.includes("title")) {
    idIdx = firstRow.indexOf("id") >= 0 ? firstRow.indexOf("id") : 0;
    titleIdx = firstRow.indexOf("title");
    contentIdx = firstRow.indexOf("content");
    statusIdx = firstRow.indexOf("status") >= 0 ? firstRow.indexOf("status") : 5;
    urlIdx = firstRow.indexOf("refurl") >= 0 ? firstRow.indexOf("refurl") : -1;
    dataRows = allRows.slice(1);
  }

  return dataRows
    .filter(
      (r) =>
        r[contentIdx] &&
        (!r[statusIdx] || String(r[statusIdx]).trim().toLowerCase() === "ok")
    )
    .map((r) => {
      const rawUrl = urlIdx >= 0 ? String(r[urlIdx] || "").trim() : "";
      return {
        id: String(r[idIdx] || "").trim(),
        title: String(r[titleIdx] || "").trim(),
        content: String(r[contentIdx] || "").trim(),
        url: /^https?:\/\//i.test(rawUrl) ? rawUrl : ""
      };
    });
}

async function readSheetVectors(sheets, spreadsheetId) {
  const vMeta = await sheets.spreadsheets.get({ spreadsheetId });
  const vTab = vMeta.data.sheets?.[0]?.properties?.title;
  if (!vTab) return [];

  const vRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${vTab.replace(/'/g, "''")}'!A1:T`
  });
  return parseVectorRows(vRes.data.values || []);
}

async function loadLatestZVectorsFromDrive(auth, sheets) {
  try {
    const drive = google.drive({ version: "v3", auth });
    const listRes = await drive.files.list({
      q: "(name = 'z_vectors_recent' or name = 'z_vectors_recent.csv' or name contains 'z_vectors_recent') and trashed = false and (mimeType = 'application/vnd.google-apps.spreadsheet' or mimeType = 'text/csv' or mimeType = 'application/csv' or mimeType = 'application/vnd.ms-excel')",
      orderBy: "modifiedTime desc",
      pageSize: 5,
      fields: "files(id, name, mimeType, modifiedTime)"
    });

    const files = listRes.data.files || [];
    for (const file of files) {
      try {
        let entries = [];
        if (file.mimeType === "application/vnd.google-apps.spreadsheet") {
          entries = await readSheetVectors(sheets, file.id);
        } else {
          const dl = await drive.files.get(
            { fileId: file.id, alt: "media" },
            { responseType: "arraybuffer" }
          );
          const csvText = Buffer.from(dl.data).toString("utf8");
          entries = parseVectorRows(parseCsvRows(csvText));
        }

        if (entries.length > 0) {
          return {
            entries,
            sourceLabel: `Drive: ${file.name} (${file.modifiedTime})`
          };
        }
      } catch (fileErr) {
        console.warn(`⚠️ [VECTORS DRIVE] Nu am putut citi ${file.name}: ${fileErr.message}`);
      }
    }
  } catch (driveErr) {
    console.warn(
      `⚠️ [VECTORS DRIVE] Nu pot căuta „z_vectors_recent” după nume (${driveErr.message}) — folosesc VECTORS_SHEET_ID.`
    );
  }

  const vId = process.env.VECTORS_SHEET_ID;
  const entries = await readSheetVectors(sheets, vId);
  return { entries, sourceLabel: "VECTORS_SHEET_ID" };
}

async function refreshKnowledge(auth) {
  const sheets = google.sheets({ version: "v4", auth });

  const { entries, sourceLabel } = await loadLatestZVectorsFromDrive(auth, sheets);
  cachedEntries = entries;

  const tId = process.env.TEMPLATES_SHEET_ID;
  const tMeta = await sheets.spreadsheets.get({ spreadsheetId: tId });
  const tabNames = tMeta.data.sheets.map((s) => s.properties.title);

  const blocks = [];
  for (const tab of tabNames) {
    const tRes = await sheets.spreadsheets.values.get({
      spreadsheetId: tId,
      range: `'${tab.replace(/'/g, "''")}'!A1:F200`
    });
    for (const r of tRes.data.values || []) {
      const line = r.filter(Boolean).join(" | ").trim();
      if (line) blocks.push({ tab, text: line });
    }
  }
  cachedTemplateBlocks = blocks;

  console.log(
    `✅ [CUNOȘTINȚE] ${cachedEntries.length} articole Vectors (${sourceLabel}) și ${cachedTemplateBlocks.length} rânduri Șabloane (${tabNames.length} foi) încărcate.`
  );
}

function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3);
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

  const scoredTemplates = cachedTemplateBlocks.map((b) => {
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
