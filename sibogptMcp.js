const MCP_ENDPOINT = process.env.SIBOGPT_MCP_URL || "https://www.sibotherm.com/wp-json/mcp/v1/http";
const MCP_AUTH_TOKEN = process.env.SIBOGPT_MCP_TOKEN || "";
const PREFERRED_TOOL = process.env.SIBOGPT_MCP_TOOL || "";

function buildHeaders() {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream"
  };
  if (MCP_AUTH_TOKEN) {
    headers.Authorization = `Bearer ${MCP_AUTH_TOKEN}`;
    headers["X-MCP-Token"] = MCP_AUTH_TOKEN;
    headers["X-API-Key"] = MCP_AUTH_TOKEN;
  }
  return headers;
}

async function rpcRequest(method, params = {}, id = 1, sessionId = "") {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  const headers = buildHeaders();
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
  }

  try {
    const res = await fetch(MCP_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params
      }),
      signal: controller.signal
    });

    const newSessionId = res.headers.get("mcp-session-id") || sessionId;
    const contentType = res.headers.get("content-type") || "";
    const rawText = await res.text();

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 300)}`);
    }

    let parsed = null;
    if (contentType.includes("text/event-stream")) {
      const dataLines = rawText
        .split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.replace(/^data:\s*/, "").trim())
        .filter(Boolean);
      for (const chunk of dataLines) {
        try {
          const obj = JSON.parse(chunk);
          if (obj.result || obj.error) parsed = obj;
        } catch (_) {}
      }
    } else {
      parsed = JSON.parse(rawText);
    }

    if (parsed?.error) {
      throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    }

    return { result: parsed?.result, sessionId: newSessionId };
  } finally {
    clearTimeout(timeout);
  }
}

function extractTextFromToolResult(toolResult) {
  if (!toolResult) return "";
  if (typeof toolResult === "string") return toolResult.trim();
  if (Array.isArray(toolResult.content)) {
    return toolResult.content
      .map(item => {
        if (typeof item === "string") return item;
        if (item?.text) return item.text;
        if (item?.uri) return item.uri;
        return JSON.stringify(item);
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (toolResult.text) return String(toolResult.text).trim();
  return JSON.stringify(toolResult);
}

async function querySiboGptMcp({ question, clientProfile, subject }) {
  const { sessionId } = await rpcRequest(
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "sibo-ai-gmail", version: "1.0.0" }
    },
    1,
    ""
  );

  const listRes = await rpcRequest("tools/list", {}, 2, sessionId);
  const tools = listRes.result?.tools || [];
  if (!tools.length) {
    throw new Error("Serverul MCP nu a expus niciun tool.");
  }

  let selectedTool = null;
  if (PREFERRED_TOOL) {
    selectedTool = tools.find(t => t.name === PREFERRED_TOOL) || null;
  }
  if (!selectedTool) {
    selectedTool =
      tools.find(t => /sibo|ask|query|search|knowledge|rag|chat/i.test(`${t.name} ${t.description || ""}`)) ||
      tools[0];
  }

  const promptPayload = `Subiect: ${subject}\nProfil beneficiar: ${clientProfile}\nÎntrebare tehnică: ${question}`;
  const props = selectedTool.inputSchema?.properties || {};
  const args = {};

  if ("query" in props) args.query = promptPayload;
  else if ("question" in props) args.question = question;
  else if ("prompt" in props) args.prompt = promptPayload;
  else if ("message" in props) args.message = question;
  else if ("input" in props) args.input = promptPayload;
  else {
    const firstKey = Object.keys(props)[0];
    if (firstKey) args[firstKey] = promptPayload;
    else args.query = promptPayload;
  }

  const callRes = await rpcRequest(
    "tools/call",
    {
      name: selectedTool.name,
      arguments: args
    },
    3,
    sessionId
  );

  const text = extractTextFromToolResult(callRes.result);
  if (!text) {
    throw new Error(`Tool-ul MCP "${selectedTool.name}" a întors răspuns gol.`);
  }

  return text;
}

module.exports = {
  querySiboGptMcp
};
