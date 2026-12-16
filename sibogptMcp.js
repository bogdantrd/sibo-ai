const DEFAULT_CHAT_URL = 'https://www.sibotherm.com/wp-json/sibotherm/v1/chat';
const DEFAULT_MCP_URL = 'https://www.sibotherm.com/wp-json/mcp/v1/http';
const DEFAULT_TIMEOUT_MS = 90000;

function isPingResponse(text = '') {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/^ping\s+successful\b/i.test(t)) return true;
  if (/"name"\s*:\s*"Sibotherm Supply"/i.test(t) && /"time"\s*:/i.test(t) && t.length < 300) {
    return true;
  }
  return false;
}

function extractTextFromMcpResult(result) {
  if (!result) return '';
  if (typeof result === 'string') return result.trim();

  if (Array.isArray(result.content)) {
    const parts = result.content
      .map((item) => {
        if (!item) return '';
        if (typeof item === 'string') return item;
        if (typeof item.text === 'string') return item.text;
        if (typeof item.content === 'string') return item.content;
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n').trim();
  }

  for (const key of ['reply', 'answer', 'text', 'output', 'response', 'message', 'result']) {
    if (typeof result[key] === 'string' && result[key].trim()) {
      return result[key].trim();
    }
  }

  return '';
}

function buildAuthHeaders(token) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['x-sibogpt-token'] = token;
  }
  return headers;
}

async function querySiboGptChatRest({ question, clientProfile = null, botId = 'default' }) {
  const chatUrl = (process.env.SIBOGPT_CHAT_URL || DEFAULT_CHAT_URL).trim();
  const token = (process.env.SIBOGPT_CHAT_TOKEN || process.env.SIBOGPT_MCP_TOKEN || '').trim();
  if (!chatUrl) return null;

  const controller = new AbortController();
  const timeoutMs = Number(process.env.SIBOGPT_MCP_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(chatUrl, {
      method: 'POST',
      headers: buildAuthHeaders(token),
      body: JSON.stringify({
        question,
        botId,
        clientProfile,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`REST Chat HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = await res.json().catch(() => null);
    const answer = data ? extractTextFromMcpResult(data) : '';
    if (!answer) {
      throw new Error('REST Chat a întors răspuns gol.');
    }
    if (isPingResponse(answer)) {
      throw new Error('REST Chat a întors doar răspuns de ping.');
    }

    return {
      answer,
      source: 'sibogpt-chat',
      toolName: `rest:${botId}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function pickToolArguments(tool, question, clientProfile) {
  const props = tool?.inputSchema?.properties || {};
  const keys = Object.keys(props);
  const args = {};

  const questionCandidates = ['question', 'query', 'prompt', 'message', 'input', 'text', 'topic', 'search'];
  const matchedQuestionKey = questionCandidates.find((k) => keys.includes(k));
  if (matchedQuestionKey) {
    args[matchedQuestionKey] = question;
  } else if (keys.length > 0) {
    args[keys[0]] = question;
  } else {
    args.query = question;
  }

  if (clientProfile) {
    const ctxKey = ['context', 'clientProfile', 'profile', 'userContext', 'metadata'].find((k) => keys.includes(k));
    if (ctxKey) {
      args[ctxKey] =
        typeof props[ctxKey]?.type === 'string' && props[ctxKey].type === 'string'
          ? JSON.stringify(clientProfile)
          : clientProfile;
    }
  }

  return args;
}

function selectBestTool(tools, preferredName = '') {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  if (preferredName) {
    const exact = tools.find((t) => t?.name === preferredName);
    if (exact) return exact;
  }
  const scored = tools
    .map((tool) => {
      const name = String(tool?.name || '');
      const desc = String(tool?.description || '');
      const hay = `${name} ${desc}`.toLowerCase();
      let score = 0;
      if (/sibo|ask|query|knowledge|rag|chat|search|docs|faq|ai/i.test(hay)) score += 10;
      if (/\bping\b|\bhealth\b/i.test(hay)) score -= 50;
      if (/delete|remove|update|create|write|install|plugin|theme|order|product|user/i.test(name.toLowerCase())) {
        score -= 15;
      }
      return { tool, score };
    })
    .sort((a, b) => b.score - a.score);

  return scored[0]?.score > -10 ? scored[0].tool : null;
}

async function querySiboGptMcpOnly({ question, clientProfile = null }) {
  const mcpUrl = (process.env.SIBOGPT_MCP_URL || DEFAULT_MCP_URL).trim();
  const token = (process.env.SIBOGPT_MCP_TOKEN || '').trim();
  const preferredTool = (process.env.SIBOGPT_MCP_TOOL || '').trim();

  if (!mcpUrl) {
    throw new Error('Lipsește SIBOGPT_MCP_URL.');
  }

  const controller = new AbortController();
  const timeoutMs = Number(process.env.SIBOGPT_MCP_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers = buildAuthHeaders(token);

  try {
    const rpc = async (method, params = {}, id = 1) => {
      const response = await fetch(mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params,
        }),
        signal: controller.signal,
      });

      const sessionId = response.headers.get('mcp-session-id');
      if (sessionId) {
        headers['mcp-session-id'] = sessionId;
      }

      if (!response.ok) {
        const bodySnippet = await response.text().catch(() => '');
        throw new Error(`MCP HTTP ${response.status} (${method}): ${bodySnippet.slice(0, 200)}`);
      }

      const contentType = response.headers.get('content-type') || '';
      const rawText = await response.text();

      if (contentType.includes('text/event-stream')) {
        const lines = rawText.split('\n');
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const payload = line.slice(6).trim();
            if (payload && payload !== '[DONE]') {
              const parsed = JSON.parse(payload);
              if (parsed.error) {
                throw new Error(`MCP RPC error (${method}): ${parsed.error.message || JSON.stringify(parsed.error)}`);
              }
              if (parsed.result) return parsed.result;
            }
          }
        }
        throw new Error(`MCP SSE fără rezultat valid pentru ${method}.`);
      }

      const json = JSON.parse(rawText);
      if (json.error) {
        throw new Error(`MCP RPC error (${method}): ${json.error.message || JSON.stringify(json.error)}`);
      }
      return json.result;
    };

    await rpc(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'sibo-ai', version: '1.0.0' },
      },
      1
    );

    const toolsList = await rpc('tools/list', {}, 2);
    const tools = Array.isArray(toolsList?.tools) ? toolsList.tools : [];
    const chosen = selectBestTool(tools, preferredTool);

    if (!chosen) {
      throw new Error('Nu s-a găsit un tool MCP potrivit pentru întrebări tehnice.');
    }

    const toolArgs = pickToolArguments(chosen, question, clientProfile);
    const callResult = await rpc(
      'tools/call',
      {
        name: chosen.name,
        arguments: toolArgs,
      },
      3
    );

    const answer = extractTextFromMcpResult(callResult);
    if (!answer) {
      throw new Error(`Tool-ul MCP "${chosen.name}" a întors conținut gol.`);
    }
    if (isPingResponse(answer)) {
      throw new Error(`Tool-ul MCP "${chosen.name}" a întors doar răspuns de ping.`);
    }

    return {
      answer,
      source: 'sibogpt-mcp',
      toolName: chosen.name,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function querySiboGptMcp({ question, clientProfile = null }) {
  try {
    return await querySiboGptChatRest({
      question,
      clientProfile,
      botId: (process.env.SIBOGPT_BOT_ID || 'default').trim(),
    });
  } catch (chatErr) {
    try {
      return await querySiboGptMcpOnly({ question, clientProfile });
    } catch (mcpErr) {
      const combined = new Error(`${chatErr.message} | ${mcpErr.message}`);
      combined.cause = { chatErr, mcpErr };
      throw combined;
    }
  }
}

module.exports = {
  querySiboGptMcp,
  querySiboGptChatRest,
  querySiboGptMcpOnly,
};
