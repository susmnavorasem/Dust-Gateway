import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const keytar = require("keytar");

const baseDir = path.dirname(fileURLToPath(import.meta.url));
const statePath = path.join(baseDir, "state.json");
const modelsPath = path.join(baseDir, "models.json");
const host = process.env.DUST_GATEWAY_HOST || "127.0.0.1";
const port = Number(process.env.DUST_GATEWAY_PORT || "8792");
const workdir = path.resolve(process.env.DUST_GATEWAY_WORKDIR || process.cwd());
const maxThreads = Number(process.env.DUST_GATEWAY_MAX_THREADS || "200");
const answerTimeoutMs = Number(process.env.DUST_GATEWAY_ANSWER_TIMEOUT_MS || "300000");
const pollIntervalMs = Number(process.env.DUST_GATEWAY_POLL_INTERVAL_MS || "1200");

// Dust auth + web API (same path the website uses; counts as human usage, not programmatic).
const SERVICE_NAME = "dust-cli";
const WORKOS_CLIENT_ID = "client_01JGCT55T7FVDG9XF74925R1KT";
const dustRegionUrl = process.env.DUST_GATEWAY_REGION_URL || "https://dust.tt";
let cachedAccessToken = null;
let cachedTokenExp = 0;

const models = JSON.parse(fs.readFileSync(modelsPath, "utf8"));
const modelMap = new Map(models.map((model) => [model.id, model]));

let state = await loadState();

function log(message, extra) {
  const line = `[dust-cli-gateway] ${message}`;
  if (extra) {
    console.error(line, extra);
    return;
  }
  console.error(line);
}

async function loadState() {
  try {
    const raw = await fsp.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.threads && typeof parsed.threads === "object") {
      return parsed;
    }
  } catch {
  }
  return { threads: {} };
}

async function saveState() {
  await fsp.writeFile(statePath, JSON.stringify(state, null, 2));
}

function trimState() {
  const entries = Object.entries(state.threads);
  if (entries.length <= maxThreads) {
    return;
  }
  entries.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
  state.threads = Object.fromEntries(entries.slice(entries.length - maxThreads));
}

function createId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function hashMessages(messages) {
  return crypto.createHash("sha256").update(stableStringify(messages)).digest("hex");
}

function toTextContent(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content.map((part) => {
    if (!part || typeof part !== "object") {
      return "";
    }
    if (typeof part.text === "string") {
      return part.text;
    }
    if (typeof part.input_text === "string") {
      return part.input_text;
    }
    if (part.type === "image_url") {
      return "[image omitted]";
    }
    return "";
  }).filter(Boolean).join("\n");
}

function serializeHistory(messages) {
  const system = [];
  const conversation = [];
  for (const message of messages) {
    const content = toTextContent(message.content).trim();
    if (!content) {
      continue;
    }
    if (message.role === "system") {
      system.push(content);
      continue;
    }
    const label = message.role === "assistant" ? "Assistant" : message.role === "tool" ? "Tool" : "User";
    conversation.push(`${label}:\n${content}`);
  }
  const parts = [];
  if (system.length > 0) {
    parts.push(`System instructions:\n${system.join("\n\n")}`);
  }
  if (conversation.length > 0) {
    parts.push(`Conversation so far:\n${conversation.join("\n\n")}`);
  }
  parts.push("Respond to the latest user request. If local tools are available, use them when needed.");
  return parts.join("\n\n");
}

function maybeConversationId(messages) {
  if (!Array.isArray(messages) || messages.length < 2) {
    return null;
  }
  const prefix = messages.slice(0, -1);
  const entry = state.threads[hashMessages(prefix)];
  return entry?.conversationId || null;
}

// ---------------------------------------------------------------------------
// Tool calling bridge (OpenAI-compatible).
//
// Dust web API has no native function-calling protocol, so the gateway emulates
// it: tools are described to Dust in the prompt, Dust replies with a strict
// envelope, and the gateway converts that into OpenAI `tool_calls`. OpenCode
// then executes its own local tools and sends results back as role:"tool"
// messages, which we feed to Dust on the next turn.
// ---------------------------------------------------------------------------

const TOOL_OPEN = "<opencode_tool_calls>";
const TOOL_CLOSE = "</opencode_tool_calls>";

function hasTools(payload) {
  return Array.isArray(payload.tools) && payload.tools.length > 0
    && payload.tool_choice !== "none";
}

function normalizeTools(tools) {
  const out = [];
  for (const tool of tools) {
    const fn = tool?.function || tool;
    if (!fn || typeof fn.name !== "string") {
      continue;
    }
    out.push({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} }
    });
  }
  return out;
}

function buildToolProtocol(tools, toolChoice) {
  const catalogue = tools
    .map((t) => `- ${t.name}: ${t.description || "(no description)"}\n  parameters: ${JSON.stringify(t.parameters)}`)
    .join("\n");

  const mustUse = toolChoice === "required" || (toolChoice && typeof toolChoice === "object");
  const forced = typeof toolChoice === "object" && toolChoice?.function?.name
    ? toolChoice.function.name
    : null;

  return [
    "You are operating inside OpenCode as an autonomous coding agent.",
    "The tool-call interface IS ACTIVE right now. OpenCode will execute any tool you request and return its result to you.",
    "You do NOT execute tools yourself and you do NOT have direct shell/filesystem access. The ONLY way to act on the environment is to emit a tool-call envelope; OpenCode performs the real execution (apply_patch, bash, read, etc.) on your behalf.",
    "",
    "Available tools:",
    catalogue,
    "",
    "RULES:",
    `1. When you need to act on the user's environment (read/edit files, run commands, search, fetch), respond with ONLY a tool-call envelope and no other text:`,
    `${TOOL_OPEN}`,
    `{"calls":[{"name":"<tool_name>","arguments":{ ... }}]}`,
    `${TOOL_CLOSE}`,
    "2. Request only ONE tool call per turn unless absolutely necessary.",
    "3. `arguments` MUST be a valid JSON object matching the tool's parameters. Use real values, never placeholders.",
    "4. Do not wrap the envelope in markdown code fences. Output the raw envelope.",
    "5. After OpenCode returns the tool result (as a `Tool result` block), continue: either request the next tool call or, when the task is complete, reply normally to the user with no envelope.",
    "6. If no tool is needed, just answer the user in plain text.",
    "7. NEVER refuse a task by claiming you lack tools, lack a tool-call interface, lack apply_patch/bash, or cannot access files. That is false: the interface is active. If you need information first (e.g. file contents), request the appropriate tool (such as `read` or `grep`) via an envelope instead of refusing.",
    "8. If you are missing the exact text needed for an edit, FIRST request a `read` tool call to obtain it, then issue the edit on the next turn. Do not ask the user to paste file contents if a read/grep tool exists.",
    mustUse ? `9. You MUST respond with a tool-call envelope this turn${forced ? ` calling \`${forced}\`` : ""}.` : "",
    ""
  ].filter((line) => line !== undefined).join("\n");
}

function serializeForTools(messages, tools, toolChoice) {
  const system = [];
  const conversation = [];

  for (const message of messages) {
    if (message.role === "system") {
      const content = toTextContent(message.content).trim();
      if (content) {
        system.push(content);
      }
      continue;
    }

    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const calls = message.tool_calls.map((call) => ({
        id: call.id,
        name: call.function?.name,
        arguments: safeParseJson(call.function?.arguments)
      }));
      const text = toTextContent(message.content).trim();
      const block = [
        text ? `Assistant:\n${text}` : null,
        `Assistant tool calls:\n${TOOL_OPEN}\n${JSON.stringify({ calls: calls.map((c) => ({ name: c.name, arguments: c.arguments })) })}\n${TOOL_CLOSE}`
      ].filter(Boolean).join("\n");
      conversation.push({ block, ids: calls.map((c) => c.id) });
      continue;
    }

    if (message.role === "tool") {
      const content = toTextContent(message.content).trim();
      const id = message.tool_call_id || "unknown";
      const name = findToolName(conversation, id);
      conversation.push({
        block: `Tool result (call_id=${id}${name ? `, tool=${name}` : ""}):\n${content || "(empty result)"}`,
        ids: []
      });
      continue;
    }

    const content = toTextContent(message.content).trim();
    if (!content) {
      continue;
    }
    const label = message.role === "assistant" ? "Assistant" : "User";
    conversation.push({ block: `${label}:\n${content}`, ids: [] });
  }

  const parts = [buildToolProtocol(tools, toolChoice)];
  if (system.length > 0) {
    parts.push(`System instructions from the user/app:\n${system.join("\n\n")}`);
  }
  if (conversation.length > 0) {
    parts.push(`Conversation so far:\n${conversation.map((c) => c.block).join("\n\n")}`);
  }
  parts.push(
    [
      "Respond now. The OpenCode tool-call interface is ACTIVE.",
      "If acting on files or the system is needed, emit exactly one tool-call envelope:",
      `${TOOL_OPEN}{"calls":[{"name":"<tool>","arguments":{...}}]}${TOOL_CLOSE}`,
      "Need file contents first? Request a `read` or `grep` tool call. Do NOT refuse and do NOT claim you lack tools or a tool interface. Otherwise, give the final answer in plain text."
    ].join("\n")
  );
  return parts.join("\n\n");
}

function findToolName(conversation, id) {
  for (let i = conversation.length - 1; i >= 0; i -= 1) {
    if (conversation[i].ids && conversation[i].ids.includes(id)) {
      const m = conversation[i].block.match(/"name":"([^"]+)"/);
      return m ? m[1] : null;
    }
  }
  return null;
}

function safeParseJson(value) {
  if (value === null || value === undefined) {
    return {};
  }
  if (typeof value === "object") {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function extractToolEnvelope(answer) {
  if (typeof answer !== "string") {
    return null;
  }
  const match = answer.match(/<\s*opencode_tool_calls\s*>\s*([\s\S]*?)\s*<\s*\/\s*opencode_tool_calls\s*>/i);
  return match ? match[1].trim() : null;
}

function coerceToolArguments(value) {
  if (value === null || value === undefined) {
    return {};
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return {};
    }
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      throw new Error("MALFORMED_TOOL_ARGUMENTS");
    }
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  throw new Error("MALFORMED_TOOL_ARGUMENTS");
}

function parseToolCalls(answer, tools) {
  let raw = extractToolEnvelope(answer);
  if (!raw) {
    return null;
  }
  // Strip accidental markdown fences inside the envelope.
  raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MALFORMED_TOOL_JSON");
  }
  const calls = Array.isArray(parsed?.calls) ? parsed.calls : null;
  if (!calls || calls.length === 0) {
    throw new Error("MALFORMED_TOOL_JSON");
  }

  const validNames = new Set(tools.map((t) => t.name));
  return calls.map((call) => {
    if (!call || typeof call.name !== "string" || !validNames.has(call.name)) {
      throw new Error(`UNKNOWN_TOOL:${call?.name ?? "?"}`);
    }
    const args = coerceToolArguments(call.arguments);
    return {
      id: createId("call").replace(/-/g, "").slice(0, 32),
      type: "function",
      function: {
        name: call.name,
        arguments: JSON.stringify(args)
      }
    };
  });
}

function stripToolEnvelope(answer) {
  if (typeof answer !== "string") {
    return answer;
  }
  const start = answer.indexOf(TOOL_OPEN);
  if (start === -1) {
    return answer;
  }
  const end = answer.indexOf(TOOL_CLOSE, start);
  if (end === -1) {
    return answer.slice(0, start).trim();
  }
  return (answer.slice(0, start) + answer.slice(end + TOOL_CLOSE.length)).trim();
}

function looksLikeToolRefusal(answer) {
  if (typeof answer !== "string") {
    return false;
  }
  return /no active local tool-call interface|do not have an active local tool-call interface|don't have (?:access to )?(?:the )?(?:tools|tool interface)|cannot access (?:your )?(?:files|filesystem|disk)|can't access (?:your )?(?:files|filesystem|disk)|cannot (?:use|run) (?:apply_patch|bash|shell)|can't (?:use|run) (?:apply_patch|bash|shell)|provide (?:the )?(?:file contents|exact text)/i.test(answer);
}

function buildRefusalRepairPrompt(prompt, answer) {
  return [
    prompt,
    "Your previous reply was invalid because it claimed tools or local access were unavailable.",
    "That is false in this OpenCode session: the tool-call interface is active, and OpenCode will execute requested tools.",
    "If you need file contents or exact text before editing, request `read` or `grep`. If you need to run a command, request `bash`. If you need to edit, request `edit` after reading the file if needed.",
    "Previous invalid reply:",
    answer,
    "Now output ONLY one valid tool-call envelope, or a final plain-text answer only if no tool is needed."
  ].join("\n\n");
}

function buildToolCallResponse({ modelId, toolCalls }) {
  return {
    id: createId("chatcmpl"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: toolCalls
        },
        finish_reason: "tool_calls"
      }
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  };
}

function buildToolCallStreamChunks({ modelId, toolCalls }) {
  const id = createId("chatcmpl");
  const created = Math.floor(Date.now() / 1000);
  const chunks = [
    {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
    }
  ];
  toolCalls.forEach((call, index) => {
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id: call.id,
                type: "function",
                function: { name: call.function.name, arguments: call.function.arguments }
              }
            ]
          },
          finish_reason: null
        }
      ]
    });
  });
  chunks.push({
    id,
    object: "chat.completion.chunk",
    created,
    model: modelId,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
  });
  return chunks;
}


function decodeJwtExp(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp : 0;
  } catch {
    return 0;
  }
}

async function refreshAccessToken() {
  const refreshToken = await keytar.getPassword(SERVICE_NAME, "refresh_token");
  if (!refreshToken) {
    throw new Error("Not authenticated. Run `dust login` in the gateway directory first.");
  }
  const res = await fetch("https://api.workos.com/user_management/authenticate", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: WORKOS_CLIENT_ID,
      refresh_token: refreshToken
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error("Failed to refresh Dust token. Run `dust login --force` in the gateway directory.");
  }
  await keytar.setPassword(SERVICE_NAME, "access_token", data.access_token);
  if (data.refresh_token) {
    await keytar.setPassword(SERVICE_NAME, "refresh_token", data.refresh_token);
  }
  cachedAccessToken = data.access_token;
  cachedTokenExp = decodeJwtExp(data.access_token);
  return cachedAccessToken;
}

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && cachedTokenExp - now > 60) {
    return cachedAccessToken;
  }
  const stored = await keytar.getPassword(SERVICE_NAME, "access_token");
  if (stored) {
    const exp = decodeJwtExp(stored);
    if (exp - now > 60) {
      cachedAccessToken = stored;
      cachedTokenExp = exp;
      return stored;
    }
  }
  return refreshAccessToken();
}

async function getWorkspaceId() {
  const ws = process.env.DUST_GATEWAY_WORKSPACE_ID || (await keytar.getPassword(SERVICE_NAME, "workspace_sid"));
  if (!ws) {
    throw new Error("No Dust workspace selected. Run `dust login` in the gateway directory first.");
  }
  return ws;
}

async function dustFetch(method, urlPath, body) {
  let token = await getAccessToken();
  const doFetch = (bearer) =>
    fetch(`${dustRegionUrl}${urlPath}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        "User-Agent": "Mozilla/5.0"
      },
      body: body ? JSON.stringify(body) : undefined
    });
  let res = await doFetch(token);
  if (res.status === 401) {
    token = await refreshAccessToken();
    res = await doFetch(token);
  }
  return res;
}

async function runDustWeb({ agentSid, prompt, conversationId }) {
  const ws = await getWorkspaceId();
  let cId = conversationId;
  let createdConversationId = null;
  let userMessageId = null;

  if (cId) {
    const res = await dustFetch("POST", `/api/w/${ws}/assistant/conversations/${cId}/messages`, {
      content: prompt,
      mentions: [{ configurationId: agentSid }],
      context: {
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        profilePictureUrl: null,
        selectedMCPServerViewIds: [],
        origin: "web"
      }
    });
    if (!res.ok) {
      throw new Error(await describeError(res));
    }
    const data = await res.json().catch(() => ({}));
    userMessageId = data?.sId || data?.message?.sId || null;
  } else {
    const res = await dustFetch("POST", `/api/w/${ws}/assistant/conversations`, {
      title: null,
      visibility: "unlisted",
      spaceId: null,
      skipToolsValidation: false,
      message: {
        content: prompt,
        mentions: [{ configurationId: agentSid }],
        context: {
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          profilePictureUrl: null,
          selectedMCPServerViewIds: [],
          origin: "web"
        }
      },
      contentFragments: []
    });
    if (!res.ok) {
      throw new Error(await describeError(res));
    }
    const data = await res.json();
    cId = data.conversation?.sId;
    createdConversationId = cId;
    userMessageId = data?.message?.sId || null;
  }
  if (!cId) {
    throw new Error("Dust did not return a conversation id");
  }

  const answer = await pollAnswer(ws, cId, userMessageId);
  return { agentAnswer: answer, conversationId: cId, createdConversationId };
}

async function describeError(res) {
  const text = await res.text().catch(() => "");
  let message = text;
  try {
    message = JSON.parse(text)?.error?.message || text;
  } catch {
  }
  message = (message || `HTTP ${res.status}`).replace(/\s+/g, " ").trim();
  if (/credit/i.test(message)) {
    return `Dust: ${message}`;
  }
  return message;
}

async function pollAnswer(ws, cId, userMessageId) {
  const deadline = Date.now() + answerTimeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    const res = await dustFetch(
      "GET",
      `/api/w/${ws}/assistant/conversations/${cId}/messages?orderDirection=desc&orderColumn=rank&limit=20`
    );
    if (!res.ok) {
      continue;
    }
    const data = await res.json().catch(() => ({}));
    const list = data.messages || [];
    const agentMessage = list.find(
      (m) =>
        m.type === "agent_message" &&
        (!userMessageId || m.parentMessageId === userMessageId)
    );
    if (!agentMessage) {
      continue;
    }
    if (agentMessage.status === "succeeded" || agentMessage.status === "completed") {
      return typeof agentMessage.content === "string" ? agentMessage.content.trim() : "";
    }
    if (agentMessage.status === "failed" || agentMessage.status === "cancelled") {
      const err = agentMessage.error?.message || `agent ${agentMessage.status}`;
      throw new Error(err);
    }
  }
  throw new Error(`Dust agent did not respond within ${answerTimeoutMs}ms`);
}

function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text)
  });
  res.end(text);
}

function writeSse(res, chunks) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function openAiError(message, type = "invalid_request_error", code = null) {
  return {
    error: {
      message,
      type,
      code
    }
  };
}

function buildCompletionResponse({ modelId, answer }) {
  return {
    id: createId("chatcmpl"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: answer
        },
        finish_reason: "stop"
      }
    ],
    usage: {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0
    }
  };
}

function buildStreamChunks({ modelId, answer }) {
  const id = createId("chatcmpl");
  const created = Math.floor(Date.now() / 1000);
  return [
    {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant"
          },
          finish_reason: null
        }
      ]
    },
    {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          delta: {
            content: answer
          },
          finish_reason: null
        }
      ]
    },
    {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: "stop"
        }
      ]
    }
  ];
}

async function handleModels(_req, res) {
  writeJson(res, 200, {
    object: "list",
    data: models.map((model) => ({
      id: model.id,
      object: "model",
      created: 0,
      owned_by: "dust-cli-gateway"
    }))
  });
}

async function handleHealth(_req, res) {
  writeJson(res, 200, {
    status: "ok",
    workdir,
    models: models.map((model) => model.id)
  });
}

async function handleChat(req, res) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk.toString();
  });
  req.on("end", async () => {
    try {
      const payload = body ? JSON.parse(body) : {};
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      if (messages.length === 0) {
        writeJson(res, 400, openAiError("messages is required"));
        return;
      }
      const modelId = typeof payload.model === "string" ? payload.model : "";
      const model = modelMap.get(modelId);
      if (!model) {
        writeJson(res, 404, openAiError(`Unknown model: ${modelId}`, "not_found_error"));
        return;
      }

      // ----- Tool-calling path -----------------------------------------
      // When OpenCode advertises tools we run a fresh Dust conversation each
      // turn with the full history serialized into the prompt (the web API has
      // no native tool protocol, so we cannot rely on its server-side thread).
      if (hasTools(payload)) {
        const tools = normalizeTools(payload.tools);
        const prompt = serializeForTools(messages, tools, payload.tool_choice);

        let answer;
        try {
          const result = await runDustWeb({ agentSid: model.agentSid, prompt, conversationId: null });
          answer = typeof result.agentAnswer === "string" ? result.agentAnswer : "";
        } catch (error) {
          throw error;
        }

        let toolCalls = null;
        let repairReason = null;
        try {
          toolCalls = parseToolCalls(answer, tools);
        } catch (err) {
          repairReason = err instanceof Error ? err.message : String(err);
        }

        if (!toolCalls && (repairReason || looksLikeToolRefusal(answer))) {
          const repairPrompt = repairReason
            ? [
                prompt,
                `Your previous reply could not be parsed (${repairReason}). Output ONLY a valid tool-call envelope using one of the available tools, or a plain-text final answer. Do not include explanations around the envelope.`
              ].join("\n\n")
            : buildRefusalRepairPrompt(prompt, answer);
          const retry = await runDustWeb({ agentSid: model.agentSid, prompt: repairPrompt, conversationId: null });
          answer = typeof retry.agentAnswer === "string" ? retry.agentAnswer : "";
          try {
            toolCalls = parseToolCalls(answer, tools);
          } catch {
            toolCalls = null; // fall through to plain text
          }
        }

        if (toolCalls && toolCalls.length > 0) {
          if (payload.stream) {
            writeSse(res, buildToolCallStreamChunks({ modelId, toolCalls }));
          } else {
            writeJson(res, 200, buildToolCallResponse({ modelId, toolCalls }));
          }
          return;
        }

        const finalText = stripToolEnvelope(answer);
        if (payload.stream) {
          writeSse(res, buildStreamChunks({ modelId, answer: finalText }));
        } else {
          writeJson(res, 200, buildCompletionResponse({ modelId, answer: finalText }));
        }
        return;
      }

      // ----- Plain chat path (unchanged) -------------------------------
      const latest = messages[messages.length - 1];
      const continuedConversationId = latest?.role === "user" ? maybeConversationId(messages) : null;
      const prompt = continuedConversationId && latest?.role === "user"
        ? toTextContent(latest.content).trim()
        : serializeHistory(messages);
      if (!prompt) {
        writeJson(res, 400, openAiError("Could not derive prompt text from messages"));
        return;
      }
      const result = await runDustWeb({
        agentSid: model.agentSid,
        prompt,
        conversationId: continuedConversationId
      });
      const answer = typeof result.agentAnswer === "string" ? result.agentAnswer : JSON.stringify(result.agentAnswer ?? "");
      const conversationId = typeof result.conversationId === "string" ? result.conversationId : null;
      if (conversationId) {
        const assistantMessage = { role: "assistant", content: answer };
        state.threads[hashMessages([...messages, assistantMessage])] = {
          conversationId,
          updatedAt: Date.now(),
          modelId
        };
        trimState();
        await saveState();
      }
      if (payload.stream) {
        writeSse(res, buildStreamChunks({ modelId, answer }));
        return;
      }
      writeJson(res, 200, buildCompletionResponse({ modelId, answer }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isAuth = /not authenticated|dust login|refresh dust token/i.test(message);
      const isCredits = /credit/i.test(message);
      const status = isAuth ? 503 : isCredits ? 402 : 500;
      writeJson(
        res,
        status,
        openAiError(
          message,
          isAuth ? "authentication_error" : isCredits ? "insufficient_quota" : "server_error"
        )
      );
    }
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${host}:${port}`);
  if (req.method === "GET" && url.pathname === "/health") {
    await handleHealth(req, res);
    return;
  }
  if (req.method === "GET" && url.pathname === "/v1/models") {
    await handleModels(req, res);
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    await handleChat(req, res);
    return;
  }
  writeJson(res, 404, openAiError(`Not found: ${url.pathname}`, "not_found_error"));
});

server.listen(port, host, () => {
  log(`listening on http://${host}:${port}/v1, workdir=${workdir}`);
});
