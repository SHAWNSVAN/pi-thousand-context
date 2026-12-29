#!/usr/bin/env node
// Controlled local OpenAI-compatible provider for the real-Pi replay harness.
// Captures every request body verbatim and answers from a route/step script.
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = parseInt(process.env.PORT || "18500", 10);
const HOST = process.env.HOST || "127.0.0.1";
const SCRIPT_PATH = process.env.REPLAY_SCRIPT;
const OUT_DIR = process.env.REPLAY_OUT;
const RAW_DIR = path.join(OUT_DIR, "requests");
const RESP_DIR = path.join(OUT_DIR, "responses");
const LOG_PATH = path.join(OUT_DIR, "provider.log");

if (!SCRIPT_PATH || !OUT_DIR) {
  process.stderr.write("[replay-provider] REPLAY_SCRIPT and REPLAY_OUT are required\n");
  process.exit(2);
}

fs.mkdirSync(RAW_DIR, { recursive: true });
fs.mkdirSync(RESP_DIR, { recursive: true });
const script = JSON.parse(fs.readFileSync(SCRIPT_PATH, "utf8"));
const routes = Array.isArray(script.routes) ? script.routes : [];
const routeIndex = new Map();
let requestSeq = 0;

function log(line) {
  fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (typeof part.text === "string") parts.push(part.text);
    else if (typeof part.content === "string") parts.push(part.content);
    else if (Array.isArray(part.content)) parts.push(extractText(part.content));
  }
  return parts.join("\n");
}

function messageText(msg) {
  if (!msg || typeof msg !== "object") return "";
  let text = extractText(msg.content);
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc?.function?.arguments) text += `\n${tc.function.name} ${tc.function.arguments}`;
    }
  }
  if (typeof msg.arguments === "string") text += `\n${msg.name || ""} ${msg.arguments}`;
  if (typeof msg.output === "string") text += `\n${msg.output}`;
  else if (Array.isArray(msg.output)) text += `\n${extractText(msg.output)}`;
  return text;
}

function requestItems(body) {
  if (Array.isArray(body.messages)) return body.messages;
  if (Array.isArray(body.input)) return body.input;
  return [];
}

function latestUserText(body) {
  const msgs = requestItems(body);
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== "user") continue;
    const text = messageText(msgs[i]);
    if (/^(⚠️ Context limit reached|This is an efficiency nudge)/.test(text)) continue;
    return text;
  }
  return "";
}

function selectRoute(body) {
  const userText = latestUserText(body);
  const allText = requestItems(body).map(messageText).join("\n");
  let best = null;
  let bestLen = -1;
  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    const needles = Array.isArray(route.match) ? route.match : [route.match];
    for (const needle of needles) {
      if (needle === "*") {
        if (bestLen < 0) { best = route; bestLen = 0; }
        continue;
      }
      const hay = route.matchAllMessages ? allText : userText;
      if (typeof needle === "string" && needle.length > 0 && hay.includes(needle)) {
        if (needle.length > bestLen) { best = route; bestLen = needle.length; }
      }
    }
  }
  return best;
}

function nextStep(route) {
  const key = route.id || (Array.isArray(route.match) ? route.match[0] : route.match);
  const idx = routeIndex.get(key) || 0;
  const steps = Array.isArray(route.steps) ? route.steps : [];
  const step = steps[Math.min(idx, steps.length - 1)] || { respond: "text", text: "Done." };
  routeIndex.set(key, idx + 1);
  return { step, idx };
}

function findRef(body, marker) {
  const msgs = requestItems(body);
  for (const msg of msgs) {
    const text = messageText(msg);
    if (!text.includes(marker)) continue;
    const acp = text.match(/<acp[^>]*>\s*(m\d{5,7})\s*<\/acp>/);
    if (acp) return acp[1];
    const bracket = text.match(/\[(m\d{5,7})\]/);
    if (bracket) return bracket[1];
  }
  return undefined;
}

function lastToolResultText(body) {
  const msgs = requestItems(body);
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "tool" || msgs[i]?.type === "function_call_output") return messageText(msgs[i]);
  }
  return "";
}

function materializeArgs(args, body) {
  const out = {};
  const lastResult = lastToolResultText(body);
  for (const [k, v] of Object.entries(args || {})) {
    if (typeof v === "string" && v.startsWith("$fromLastResult:")) {
      const spec = JSON.parse(v.slice("$fromLastResult:".length));
      const m = lastResult.match(new RegExp(spec.pattern));
      out[k] = m ? (spec.group ? m[Number(spec.group)] : m[1]) : spec.fallback;
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v) && typeof v.fromLastResult === "object") {
      const spec = v.fromLastResult;
      const m = lastResult.match(new RegExp(spec.pattern));
      out[k] = m ? (spec.group ? m[Number(spec.group)] : m[1]) : spec.fallback;
      continue;
    }
    out[k] = v;
  }
  return out;
}

function sse(res, model, chunks, usage) {
  const id = `chatcmpl-replay-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const lines = [];
  for (const chunk of chunks) {
    if (chunk.type === "tool_use") {
      lines.push({
        id, object: "chat.completion.chunk", created, model,
        choices: [{
          index: 0,
          delta: {
            role: "assistant", content: null,
            tool_calls: [{ index: 0, id: chunk.callId, type: "function", function: { name: chunk.toolName, arguments: "" } }],
          },
          finish_reason: null,
        }],
      });
      lines.push({
        id, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: chunk.args } }] }, finish_reason: null }],
      });
      lines.push({
        id, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage,
      });
    } else {
      const text = chunk.content || "";
      const parts = text.length > 400 ? [text.slice(0, 200), text.slice(200, 400), text.slice(400)] : [text];
      lines.push({
        id, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: { role: "assistant", content: parts[0] || "" }, finish_reason: null }],
      });
      for (let i = 1; i < parts.length; i++) {
        lines.push({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: { content: parts[i] }, finish_reason: null }],
        });
      }
      lines.push({
        id, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage,
      });
    }
  }
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
  });
  for (const line of lines) res.write(`data: ${JSON.stringify(line)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function estimatePromptTokens(body) {
  const text = requestItems(body).map(messageText).join("\n") + JSON.stringify(body.tools || []);
  return Math.max(1, Math.ceil(text.length / 4));
}

function buildResponse(step, body) {
  if (step.respond === "tool" || step.respond === "compress" || step.respond === "acp_context") {
    let toolName;
    let args;
    if (step.respond === "compress") {
      let startId = step.startId;
      let endId = step.endId;
      if (step.startMarker) startId = findRef(body, step.startMarker);
      if (step.endMarker) endId = findRef(body, step.endMarker);
      if (step.recommended) {
        const msgs = requestItems(body);
        for (let i = msgs.length - 1; i >= 0 && (!startId || !endId); i--) {
          const t = messageText(msgs[i]);
          const section = t.match(/Compressible ranges[^\n]*\n([\s\S]*?)(?:\n\n|\n💡|$)/);
          if (!section) continue;
          const lines = section[1].split("\n").filter((l) => !/PROTECTED|NOT recommended/.test(l));
          for (const line of lines) {
            const pair = line.match(/(m\d{5,7})\s*[–-]\s*(m\d{5,7})/);
            if (pair) { startId = pair[1]; endId = pair[2]; break; }
          }
        }
      }
      if (!startId || !endId) {
        return { kind: "text", text: `REPLAY_PROVIDER_ERROR: compress markers not found start=${Boolean(startId)} end=${Boolean(endId)}` };
      }
      toolName = "compress";
      args = {
        content: [{
          startId,
          endId,
          summary: step.summary,
          ...(step.topic ? { topic: step.topic } : {}),
        }],
      };
    } else if (step.respond === "acp_context") {
      toolName = "acp_context";
      args = { op: step.op, args: materializeArgs(step.args, body) };
    } else {
      toolName = step.tool || "bash";
      args = materializeArgs(step.args, body);
    }
    return { kind: "tool", toolName, args };
  }
  return { kind: "text", text: step.text || "Done." };
}

function handleChat(req, res, rawBody) {
  requestSeq += 1;
  const seq = String(requestSeq).padStart(4, "0");
  let body = {};
  try {
    body = JSON.parse(rawBody);
  } catch {
    res.writeHead(400);
    res.end(JSON.stringify({ error: "invalid json" }));
    return;
  }
  fs.writeFileSync(path.join(RAW_DIR, `${seq}.json`), rawBody);

  const route = selectRoute(body);
  const { step, idx } = route ? nextStep(route) : { step: { respond: "text", text: "REPLAY_PROVIDER_ERROR: no route matched" }, idx: -1 };
  const response = buildResponse(step, body);
  const model = body.model || "fake-model";
  const inputTokens = estimatePromptTokens(body);
  fs.writeFileSync(path.join(RESP_DIR, `${seq}.json`), JSON.stringify({
    seq,
    route: route ? (route.id || route.match) : null,
    routeStep: idx,
    response,
  }, null, 2));

  const argsJson = response.kind === "tool" ? JSON.stringify(response.args) : "";
  const text = response.kind === "text" ? response.text : "";
  const outputChars = response.kind === "tool" ? argsJson.length : text.length;
  const outputTokens = Math.max(1, Math.ceil(outputChars / 4));
  const usage = {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  };
  log(`request ${seq} route=${route ? (route.id || route.match) : "none"} step=${idx} ${response.kind === "tool" ? `tool=${response.toolName} args=${argsJson.length}ch` : `text=${text.length}ch`}`);

  if (response.kind === "tool") {
    const callId = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    sse(res, model, [{ type: "tool_use", toolName: response.toolName, callId, args: argsJson }], usage);
  } else {
    sse(res, model, [{ type: "text", content: text }], usage);
  }
}

function sseResponses(res, model, items, usage) {
  const respId = `resp_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const createdAt = Math.floor(Date.now() / 1000);
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
  });
  const emit = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  emit("response.created", {
    type: "response.created",
    response: { id: respId, object: "response", created_at: createdAt, status: "in_progress", model, output: [] },
  });
  items.forEach((item, index) => {
    emit("response.output_item.added", { type: "response.output_item.added", output_index: index, item });
    emit("response.output_item.done", { type: "response.output_item.done", output_index: index, item });
  });
  emit("response.completed", {
    type: "response.completed",
    response: {
      id: respId,
      object: "response",
      created_at: createdAt,
      status: "completed",
      model,
      output: items,
      usage: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        total_tokens: usage.input_tokens + usage.output_tokens,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

function handleResponses(req, res, rawBody) {
  requestSeq += 1;
  const seq = String(requestSeq).padStart(4, "0");
  let body = {};
  try {
    body = JSON.parse(rawBody);
  } catch {
    res.writeHead(400);
    res.end(JSON.stringify({ error: "invalid json" }));
    return;
  }
  fs.writeFileSync(path.join(RAW_DIR, `${seq}.json`), rawBody);
  const route = selectRoute(body);
  const { step, idx } = route ? nextStep(route) : { step: { respond: "text", text: "REPLAY_PROVIDER_ERROR: no route matched" }, idx: -1 };
  const response = buildResponse(step, body);
  const model = body.model || "fake-model";
  const items = [];
  if (typeof step.reasoning === "string" && step.reasoning.length > 0) {
    items.push({
      id: `rs_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      type: "reasoning",
      summary: [{ type: "summary_text", text: step.reasoning }],
      content: [{ type: "reasoning_text", text: step.reasoning }],
      encrypted_content: `enc_${crypto.randomBytes(8).toString("hex")}`,
    });
  }
  if (response.kind === "tool") {
    items.push({
      id: `fc_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      type: "function_call",
      call_id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      name: response.toolName,
      arguments: JSON.stringify(response.args),
      status: "completed",
    });
  } else {
    items.push({
      id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: response.text, annotations: [] }],
    });
  }
  const inputTokens = estimatePromptTokens(body);
  const outputTokens = Math.max(1, Math.ceil(JSON.stringify(items).length / 4));
  const usage = { input_tokens: inputTokens, output_tokens: outputTokens };
  fs.writeFileSync(path.join(RESP_DIR, `${seq}.json`), JSON.stringify({
    seq,
    route: route ? (route.id || route.match) : null,
    routeStep: idx,
    response,
    outputItems: items.map((it) => ({ id: it.id, type: it.type, name: it.name || null, call_id: it.call_id || null })),
  }, null, 2));
  log(`request ${seq} route=${route ? (route.id || route.match) : "none"} step=${idx} responses ${response.kind === "tool" ? `tool=${response.toolName} args=${JSON.stringify(response.args).length}ch` : `text=${response.text.length}ch`}`);
  sseResponses(res, model, items, usage);
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/v1/models" || req.url === "/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    if (req.url && req.url.endsWith("/responses")) {
      handleResponses(req, res, rawBody);
      return;
    }
    if (req.url && req.url.endsWith("/chat/completions")) {
      handleChat(req, res, rawBody);
      return;
    }
    log(`ignored ${req.method} ${req.url}`);
    res.writeHead(404);
    res.end("not found");
  });
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT} script=${SCRIPT_PATH}`);
  process.stdout.write(`READY http://${HOST}:${PORT}\n`);
});
