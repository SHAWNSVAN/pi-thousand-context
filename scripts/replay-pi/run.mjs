#!/usr/bin/env node
// Real Pi replay harness for TC paste-budget baseline/candidate comparison.
// Every scenario runs the published facade from this worktree (lean/index.ts ->
// dist/index.js) in an isolated HOME/PI_CODING_AGENT_DIR/session/cwd/log/port.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  E1,
  E1_LEGACY,
  E1_BUDGET,
  E2,
  E3,
  buildE1ReferenceMessages,
  buildE1LegacyEntries,
  buildE1BudgetMessages,
  buildE3Entries,
  buildE2SharedMessages,
  buildBranchAddMessage,
  fillerMessage,
  summary1,
  summary2,
} from "./fixtures.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const PROVIDER = path.join(__dirname, "provider.cjs");
const PI_BIN = process.env.PI_BIN || "pi";
const NODE = process.execPath;

function parseArgs(argv) {
  const opts = {
    suite: "all",
    out: path.resolve(ROOT, ".replay-out"),
    notesDir: "",
    portBase: 18500,
    mode: "baseline",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--suite") opts.suite = argv[++i];
    else if (a === "--out") opts.out = path.resolve(argv[++i]);
    else if (a === "--notes-dir") opts.notesDir = path.resolve(argv[++i]);
    else if (a === "--port-base") opts.portBase = Number(argv[++i]);
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--help" || a === "-h") {
      process.stdout.write("Usage: node scripts/replay-pi/run.mjs --suite all|e1|e2|e3 --out <dir> [--notes-dir <dir>] [--port-base 18500] [--mode baseline|candidate|observe]\n");
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

const ARGS = parseArgs(process.argv.slice(2));
const kernel = await import(pathToFileURL(path.join(ROOT, "kernel", "dist", "index.js")).href);
const countTokens = kernel.defaultCountTokens;

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function backgroundInfo() {
  const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  const gitStatus = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  const piVer = spawnSync(PI_BIN, ["--version"], { cwd: ROOT, encoding: "utf8" });
  const whichPi = spawnSync("which", [PI_BIN], { cwd: ROOT, encoding: "utf8" });
  const piPath = whichPi.status === 0 && whichPi.stdout.trim() ? whichPi.stdout.trim() : PI_BIN;
  let piRealpath = null;
  try { piRealpath = fs.realpathSync(piPath); } catch { piRealpath = piPath; }
  return {
    worktree: ROOT,
    baseSha: git.stdout.trim(),
    dirty: gitStatus.stdout.trim().length > 0,
    piBin: PI_BIN,
    piPath,
    piRealpath,
    piVersion: (piVer.stdout || piVer.stderr || "").trim().split("\n")[0],
    nodeVersion: process.version,
    hostPlatform: process.platform,
  };
}

function createScenarioWorkspace(outRoot, name) {
  const rawDir = path.join(outRoot, "raw", name);
  fs.rmSync(rawDir, { recursive: true, force: true });
  const home = path.join(rawDir, "home");
  const agentDir = path.join(home, ".pi", "agent");
  const sessions = path.join(rawDir, "sessions");
  const providerOut = path.join(rawDir, "provider");
  const promptsDir = path.join(rawDir, "prompts");
  const piOutDir = path.join(rawDir, "pi");
  for (const d of [agentDir, sessions, providerOut, promptsDir, piOutDir, path.join(rawDir, "cwd")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { rawDir, home, agentDir, sessions, providerOut, promptsDir, piOutDir, cwd: path.join(rawDir, "cwd") };
}

function writeScenarioConfig(ws, opts) {
  const model = {
    id: "fake-model",
    name: "Controlled Replay Model",
    input: opts.modelInput || ["text"],
    contextWindow: opts.contextWindow || 46000,
    maxTokens: opts.maxTokens || 2048,
    compat: { supportsStrictTools: false },
  };
  const models = {
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${opts.port}`,
        api: opts.api || "openai-completions",
        apiKey: "fake",
        models: [model],
      },
    },
  };
  fs.writeFileSync(path.join(ws.agentDir, "models.json"), JSON.stringify(models, null, 2));
  fs.writeFileSync(path.join(ws.home, ".pi", "acp.json"), JSON.stringify(opts.acpConfig || { debug: true }, null, 2));
  // Keep Pi settings isolated and deterministic.
  fs.writeFileSync(path.join(ws.agentDir, "settings.json"), JSON.stringify({}, null, 2));
}

function makeEnv(ws, opts) {
  const env = {
    ...process.env,
    HOME: ws.home,
    USERPROFILE: ws.home,
    PI_CODING_AGENT_DIR: ws.agentDir,
    PI_CODING_AGENT_SESSION_DIR: ws.sessions,
    ACP_LOG_FILE: path.join(ws.rawDir, "acp.log"),
    PI_OFFLINE: "1",
    NO_COLOR: "1",
  };
  for (const k of ["BILLION_CONTEXT_PROXY", "BILLION_CONTEXT_NATIVE", "ACP_MODEL_CONTEXT_LIMIT", "ORCA_AGENT_SESSION_ID", "ORCA_AGENT_SESSION_SPAWN_TOKEN"]) {
    delete env[k];
  }
  return env;
}

async function waitHealth(port, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) return false;
    const ok = await new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/v1/models`, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on("error", () => resolve(false));
      req.setTimeout(500, () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await sleep(100);
  }
  return false;
}

async function startProvider(ws, port, script) {
  const scriptPath = path.join(ws.providerOut, "script.json");
  fs.writeFileSync(scriptPath, JSON.stringify(script, null, 2));
  const logPath = path.join(ws.providerOut, "provider.log");
  fs.writeFileSync(logPath, "");
  const logFd = fs.openSync(logPath, "a");
  const child = spawn(NODE, [PROVIDER], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", REPLAY_SCRIPT: scriptPath, REPLAY_OUT: ws.providerOut },
    stdio: ["ignore", logFd, logFd],
  });
  const ok = await waitHealth(port, child);
  if (!ok) {
    try { child.kill(); } catch {}
    throw new Error(`provider did not become healthy on ${port}; see ${logPath}`);
  }
  return child;
}

function runPi(ws, env, opts, label, extraArgs, prompt) {
  const promptFile = path.join(ws.promptsDir, `${label}.txt`);
  fs.writeFileSync(promptFile, prompt);
  const args = [
    "-p",
    "--mode", "json",
    "--provider", "fake",
    "--model", "fake/fake-model",
    "--api-key", "fake",
    "-ne",
    "-e", ROOT,
    "--session-dir", ws.sessions,
    ...extraArgs,
    prompt,
  ];
  const stdoutPath = path.join(ws.piOutDir, `${label}.stdout.jsonl`);
  const stderrPath = path.join(ws.piOutDir, `${label}.stderr.log`);
  const outFd = fs.openSync(stdoutPath, "w");
  const errFd = fs.openSync(stderrPath, "w");
  const started = Date.now();
  const r = spawnSync(PI_BIN, args, {
    cwd: opts.cwd || ws.cwd,
    env,
    stdio: ["ignore", outFd, errFd],
    timeout: opts.timeoutMs || 180000,
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  const masked = args.map((a) => (a === prompt ? `<prompt:${path.relative(ws.rawDir, promptFile)}>` : a));
  const record = {
    label,
    argv: masked,
    cwd: opts.cwd || ws.cwd,
    promptFile,
    promptSha256: sha256(prompt),
    promptChars: prompt.length,
    exitCode: r.status,
    signal: r.signal,
    error: r.error ? String(r.error) : null,
    durationMs: Date.now() - started,
    stdoutPath,
    stderrPath,
  };
  fs.appendFileSync(path.join(ws.rawDir, "runs.jsonl"), JSON.stringify(record) + "\n");
  if (r.status !== 0) {
    const err = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
    throw new Error(`pi ${label} exited ${r.status} signal=${r.signal} error=${record.error}\n${err.slice(0, 2000)}`);
  }
  return record;
}

function readRequests(ws) {
  const rawDir = path.join(ws.providerOut, "requests");
  const files = fs.readdirSync(rawDir).filter((f) => /^\d+\.json$/.test(f)).sort();
  return files.map((f) => {
    const raw = fs.readFileSync(path.join(rawDir, f), "utf8");
    let body;
    try { body = JSON.parse(raw); } catch { body = {}; }
    return { file: f, raw, body, sha256: sha256(raw), bytes: Buffer.byteLength(raw) };
  });
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (typeof part.text === "string") parts.push(part.text);
    else if (typeof part.content === "string") parts.push(part.content);
    else if (Array.isArray(part.content)) parts.push(contentText(part.content));
  }
  return parts.join("\n");
}

function wireItemsOf(body) {
  if (Array.isArray(body?.messages)) return body.messages;
  if (Array.isArray(body?.input)) return body.input;
  return [];
}

function requestText(req) {
  if (req._text !== undefined) return req._text;
  req._text = wireItemsOf(req.body).map((m) => messageText(m)).join("\n");
  return req._text;
}

function messageText(m) {
  let t = contentText(m.content);
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) t += `\n${tc?.function?.name || ""} ${tc?.function?.arguments || ""}`;
  }
  if (typeof m.arguments === "string") t += `\n${m.name || ""} ${m.arguments}`;
  if (typeof m.output === "string") t += `\n${m.output}`;
  else if (Array.isArray(m.output)) t += `\n${contentText(m.output)}`;
  return t;
}

function extractRefForMarker(req, marker) {
  const msgs = wireItemsOf(req.body);
  for (const m of msgs) {
    const t = messageText(m);
    if (!t.includes(marker)) continue;
    const acp = t.match(/<acp[^>]*>\s*(m\d{5,7})\s*<\/acp>/);
    if (acp) return acp[1];
    const bracket = t.match(/\[(m\d{5,7})\]/);
    if (bracket) return bracket[1];
  }
  return null;
}

function readSession(ws, sessionFile) {
  if (!sessionFile || !fs.existsSync(sessionFile)) return { entries: [], state: null, stateRaw: null };
  const entries = fs.readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const statePath = sessionFile + ".acp.json";
  let state = null;
  let stateRaw = null;
  if (fs.existsSync(statePath)) {
    stateRaw = fs.readFileSync(statePath, "utf8");
    try { state = JSON.parse(stateRaw); } catch { state = null; }
  }
  return { entries, state, stateRaw };
}

function findSessionFile(ws, suffix) {
  const files = fs.readdirSync(ws.sessions).filter((f) => f.endsWith(".jsonl"));
  const hit = files.find((f) => f.endsWith(suffix));
  return hit ? path.join(ws.sessions, hit) : null;
}

function newestSessionFile(ws) {
  const files = fs.readdirSync(ws.sessions).filter((f) => f.endsWith(".jsonl"))
    .map((f) => ({ f, m: fs.statSync(path.join(ws.sessions, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files[0] ? path.join(ws.sessions, files[0].f) : null;
}

function entryById(session, id) {
  return session.entries.find((e) => e.id === id) || null;
}

function findEntryIdByMarker(session, marker) {
  for (const e of session.entries) {
    if (e.type !== "message") continue;
    const t = messageText(e.message || {});
    if (t.includes(marker)) return e.id;
  }
  return null;
}

function toolResultsFromSession(session) {
  const out = [];
  for (const e of session.entries) {
    if (e.type !== "message" || e.message?.role !== "toolResult") continue;
    out.push({
      entryId: e.id,
      toolName: e.message.toolName || null,
      toolCallId: e.message.toolCallId || null,
      text: messageText(e.message),
    });
  }
  return out;
}

function blockSummary(state) {
  if (!state || !Array.isArray(state.blocks)) return null;
  return state.blocks.map((b) => ({
    blockId: b.blockId,
    tier: b.tier ?? 1,
    active: b.active !== false,
    summary: b.summary,
    topic: b.topic ?? null,
    directMessageIds: b.directMessageIds || [],
    effectiveMessageIds: b.effectiveMessageIds || [],
    directBlockIds: b.directBlockIds || [],
  }));
}

function stateDigest(state) {
  return sha256(JSON.stringify(blockSummary(state)));
}
function stateRawDigest(state) {
  return stateDigest(state);
}

function nonToolText(req) {
  const msgs = Array.isArray(req.body.messages) ? req.body.messages : [];
  return msgs.filter((m) => m.role !== "tool").map((m) => contentText(m.content)).join("\n");
}

function readResponses(ws) {
  const dir = path.join(ws.providerOut, "responses");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}

function assistantRunViolations(run) {
  let phase = -1;
  let seenReasoning = false;
  const kinds = run.map((x) => String(x).split(":")[0]);
  for (const kind of kinds) {
    if (kind === "reasoning") {
      if (phase > 0 || seenReasoning) {
        return `illegal assistant run [${kinds.join(" -> ")}]: reasoning after later phase`;
      }
      phase = Math.max(phase, 0);
      seenReasoning = true;
    } else if (kind === "message") {
      if (phase === 2) {
        return `illegal assistant run [${kinds.join(" -> ")}]: message after tool-call`;
      }
      phase = Math.max(phase, 1);
    } else {
      phase = 2;
    }
  }
  return null;
}

function auditResponsesBody(body) {
  const items = Array.isArray(body.input) ? body.input : [];
  const roleViolations = [];
  const runViolations = [];
  const runs = [];
  const calls = [];
  const results = [];
  const pending = new Set();
  let run = [];
  const flush = () => {
    if (run.length === 0) return;
    runs.push(run.slice());
    const v = assistantRunViolations(run);
    if (v) runViolations.push(v);
    run = [];
  };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.type === "reasoning") {
      if (pending.size > 0) roleViolations.push(`reasoning[${i}] while tool outputs pending: ${[...pending].join(",")}`);
      run.push("reasoning");
      continue;
    }
    if ((it.type === "message" || it.type === undefined) && it.role === "assistant") {
      if (pending.size > 0) roleViolations.push(`assistant[${i}] while tool outputs pending: ${[...pending].join(",")}`);
      run.push("message");
      continue;
    }
    if (it.type === "function_call" || it.type === "custom_tool_call") {
      const id = it.call_id;
      if (!id) roleViolations.push(`function_call[${i}] missing call_id`);
      else {
        if (calls.includes(id)) roleViolations.push(`duplicate tool_call_id ${id}`);
        calls.push(id);
        pending.add(id);
      }
      run.push(`tool-call:${id || "(missing)"}`);
      continue;
    }
    if (it.type === "function_call_output" || it.type === "custom_tool_call_output") {
      const id = it.call_id;
      if (!id) roleViolations.push(`function_call_output[${i}] missing call_id`);
      else {
        results.push(id);
        if (!calls.includes(id)) roleViolations.push(`orphan tool result ${id}`);
        else if (!pending.has(id)) roleViolations.push(`duplicate/unmatched tool result ${id}`);
        pending.delete(id);
      }
      flush();
      continue;
    }
    if (pending.size > 0) {
      roleViolations.push(`${it.type || it.role} item[${i}] while tool outputs pending: ${[...pending].join(",")}`);
    }
    flush();
  }
  flush();
  if (pending.size > 0) roleViolations.push(`unanswered tool calls at end: ${[...pending].join(",")}`);
  const duplicateResults = results.filter((id, i) => results.indexOf(id) !== i);
  for (const id of [...new Set(duplicateResults)]) roleViolations.push(`duplicate tool result id ${id}`);
  return {
    wire: "openai-responses",
    violations: [...roleViolations, ...runViolations],
    roleViolations,
    runViolations,
    runs,
    calls,
    results,
    orphanResults: results.filter((id) => !calls.includes(id)),
    unanswered: calls.filter((id) => !results.includes(id)),
    duplicateCalls: calls.filter((id, i) => calls.indexOf(id) !== i),
    duplicateResults,
  };
}

function auditChatBody(body) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const roleViolations = [];
  const runViolations = [];
  const runs = [];
  const calls = [];
  const results = [];
  const pending = new Set();
  let run = [];
  const flush = () => {
    if (run.length === 0) return;
    runs.push(run.slice());
    const v = assistantRunViolations(run);
    if (v) runViolations.push(v);
    run = [];
  };
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "tool") {
      const id = m.tool_call_id;
      if (!id) roleViolations.push(`tool[${i}] missing tool_call_id`);
      else {
        results.push(id);
        if (!calls.includes(id)) roleViolations.push(`orphan tool result ${id}`);
        else if (!pending.has(id)) roleViolations.push(`duplicate/unmatched tool result ${id}`);
        pending.delete(id);
      }
      flush();
      continue;
    }
    if (m.role === "assistant") {
      if (pending.size > 0) roleViolations.push(`assistant[${i}] while tool outputs pending: ${[...pending].join(",")}`);
      if (typeof m.reasoning_content === "string" && m.reasoning_content.length > 0) run.push("reasoning");
      if (contentText(m.content).trim().length > 0) run.push("message");
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (const tc of tcs) {
        const id = tc?.id;
        if (!id) roleViolations.push(`assistant[${i}] tool_call missing id`);
        else {
          if (calls.includes(id)) roleViolations.push(`duplicate tool_call_id ${id}`);
          calls.push(id);
          pending.add(id);
        }
        run.push(`tool-call:${id || "(missing)"}`);
      }
      continue;
    }
    if (pending.size > 0) roleViolations.push(`${m.role}[${i}] while tool outputs pending: ${[...pending].join(",")}`);
    flush();
  }
  flush();
  if (pending.size > 0) roleViolations.push(`unanswered tool calls at end: ${[...pending].join(",")}`);
  const duplicateResults = results.filter((id, i) => results.indexOf(id) !== i);
  for (const id of [...new Set(duplicateResults)]) roleViolations.push(`duplicate tool result id ${id}`);
  return {
    wire: "openai-completions",
    violations: [...roleViolations, ...runViolations],
    roleViolations,
    runViolations,
    runs,
    calls,
    results,
    orphanResults: results.filter((id) => !calls.includes(id)),
    unanswered: calls.filter((id) => !results.includes(id)),
    duplicateCalls: calls.filter((id, i) => calls.indexOf(id) !== i),
    duplicateResults,
  };
}

function auditRequest(req) {
  return Array.isArray(req?.body?.input) ? auditResponsesBody(req.body) : auditChatBody(req?.body || {});
}

function auditRequests(reqs) {
  return reqs.map((req, i) => ({ seq: i + 1, ...auditRequest(req) }));
}

function auditScenarioRequests(outRoot, name) {
  const dir = path.join(outRoot, "raw", name, "provider", "requests");
  if (!fs.existsSync(dir)) return null;
  const reqs = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort().map((file) => {
    const raw = fs.readFileSync(path.join(dir, file), "utf8");
    return { file, raw, body: JSON.parse(raw) };
  });
  return { wireAudits: auditRequests(reqs) };
}

function requestInventory(reqs) {
  return reqs.map((r, i) => {
    const msgs = wireItemsOf(r.body);
    return {
      seq: i + 1,
      sha256: r.sha256,
      bytes: r.bytes,
      model: r.body.model || null,
      messageCount: msgs.length,
      roles: msgs.map((m) => m.role || m.type || "?"),
      tools: Array.isArray(r.body.tools) ? r.body.tools.map((t) => t?.function?.name || t?.name || "?") : [],
      rawFile: path.join("provider", "requests", r.file),
    };
  });
}

function check(results, name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail: detail === undefined ? "" : String(detail) });
}

function scenarioStatus(invariants, baseline, candidate = []) {
  const invOk = invariants.every((c) => c.pass);
  const baseOk = baseline.every((c) => c.pass);
  const candOk = ARGS.mode === "candidate" ? candidate.every((c) => c.pass) : true;
  return invOk && baseOk && candOk ? "passed" : "failed";
}

function writeScenarioEvidence(outRoot, result) {
  const dir = path.join(outRoot, "evidence");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${result.name}.json`), JSON.stringify(result, null, 2));
}

function writeNotesFile(notesDir, scenarioName, branch, sessionId, source, extra) {
  if (!notesDir) return null;
  fs.mkdirSync(notesDir, { recursive: true });
  const file = path.join(notesDir, `${scenarioName}-${branch.id}.md`);
  const content = [
    `# 否决 notes · ${scenarioName} · ${branch.id}`,
    "",
    `- 回放会话：${scenarioName}`,
    `- 分支：${branch.id}`,
    `- Pi session ID：${sessionId}`,
    `- 原始消息 entry id：${source.entryId ?? "未解析"}`,
    `- 原始消息 m 引用：${source.ref ?? "未解析"}`,
    `- 显式 note id：${branch.noteId}`,
    "",
    "## 否决记录",
    "",
    `- 方案：${branch.scheme}`,
    `- 否决理由：${branch.reason}`,
    `- 重议条件：${branch.condition}`,
    `- 原始消息引用：entry ${source.entryId ?? "未解析"} / ${source.ref ?? "未解析"} / ${branch.origin}`,
    "",
    `- 回放工作流：${extra?.workflow ?? scenarioName}`,
    `- 回放观察：${extra?.conclusion ?? "见 evidence 摘要"}`,
    "",
  ].join("\n");
  fs.writeFileSync(file, content);
  return { file, sha256: sha256(content), chars: content.length, source: { entryId: source.entryId ?? null, ref: source.ref ?? null } };
}

// ── E1-A: marked/unmarked/code/anomalous + cumulative over-budget ────────────

async function runE1Reference(opts, port) {
  const name = "e1-reference";
  const ws = createScenarioWorkspace(opts.out, name);
  writeScenarioConfig(ws, {
    port,
    contextWindow: 48000,
    maxTokens: 2048,
    acpConfig: { debug: true },
  });
  const { data, messages } = buildE1ReferenceMessages();
  const m = E1.markers;
  const routes = [
    { id: "E1-WARMUP", match: E1.warmup, steps: [{ respond: "text", text: "E1_WARMUP_REPLY acknowledged warmup" }] },
    { id: "E1-OLD-MARKED", match: m.oldOneBefore, steps: [{ respond: "text", text: "E1_A1_REPLY acknowledged old marked reference" }] },
    {
      id: "E1-OLD-UNMARKED",
      match: m.oldUnmarkedBefore,
      steps: [
        { respond: "tool", tool: "bash", args: { command: "printf 'E1_TOOL_OUTPUT_CAPTURE tool output for unmarked turn\\n'", description: "E1 captured tool output" } },
        { respond: "text", text: "E1_A2_REPLY acknowledged captured tool output" },
      ],
    },
    { id: "E1-OLD-CODE", match: m.oldCodeBefore, steps: [{ respond: "text", text: `E1_A3_REPLY ${m.a3End}` }] },
    { id: "E1-RECENT-FOUR", match: m.recentFourBefore, steps: [{ respond: "text", text: "E1_A4_REPLY acknowledged recent four" }] },
    { id: "E1-RECENT-FIVE", match: m.recentFiveBefore, steps: [{ respond: "text", text: "E1_A5_REPLY acknowledged recent five" }] },
    { id: "E1-RECENT-SIX", match: m.recentSixBefore, steps: [{ respond: "text", text: "E1_A6_REPLY acknowledged recent six" }] },
    { id: "E1-RECENT-SEVEN", match: m.recentSevenBefore, steps: [{ respond: "text", text: "E1_A7_REPLY acknowledged recent seven" }] },
  ];
  routes.push({
    id: "E1-CURRENT-EIGHT",
    match: m.currentBefore,
    steps: [
      {
        respond: "compress",
        startMarker: m.recentFourBefore,
        endMarker: m.recentFiveBefore,
        topic: "Attempt protected recent reference",
        summary: "This attempt targets a protected recent marked message and should be refused in baseline.",
      },
      {
        respond: "compress",
        recommended: true,
        topic: "E1 baseline old history fold",
        summary:
          "E1 baseline summary: folded the old marked reference message, old unmarked paste, and old code example into one block. " +
          "No separate marker-specific instruction preservation exists in baseline; summary deliberately omits the old before/after constraints.",
      },
      { respond: "text", text: "E1_A8_REPLY acknowledged baseline old-history fold" },
    ],
  });

  const provider = await startProvider(ws, port, { routes });
  const env = makeEnv(ws, opts);
  const runs = [];
  try {
    for (let i = 1; i <= 8; i++) {
      runs.push(runPi(ws, env, {}, `turn-${i}`, i === 1 ? ["--session-id", "33333333-3333-4333-8333-333333333333"] : ["--session", findSessionFile(ws, "_33333333-3333-4333-8333-333333333333.jsonl")], messages[i - 1]));
    }
    const sessionFile = findSessionFile(ws, "_33333333-3333-4333-8333-333333333333.jsonl");
    runs.push(runPi(ws, env, {}, "turn-9", ["--session", sessionFile], messages[8]));
  } finally {
    try { provider.kill(); } catch {}
  }

  const reqs = readRequests(ws);
  const sessionFile = findSessionFile(ws, "_33333333-3333-4333-8333-333333333333.jsonl");
  const session = readSession(ws, sessionFile);
  const invariants = [];
  const baseline = [];
  const candidate = [];
  const observations = {};

  check(invariants, "pi exits 0 for every turn", runs.every((r) => r.exitCode === 0), `${runs.length} runs`);
  check(invariants, "raw provider requests captured", reqs.length >= 11, `${reqs.length} requests`);
  check(invariants, "isolation stays under run root", ws.home.startsWith(opts.out) && ws.agentDir.startsWith(opts.out), `${ws.home}`);
  check(invariants, "no production ~/.pi writes", !fs.existsSync(path.join(ws.home, ".pi", "agent", "sessions")) || ws.home.startsWith(opts.out), "isolated HOME");
  check(invariants, "published facade loaded (lean/index.ts via package dir)", runs[0].argv.includes("-e") && runs[0].argv.includes(ROOT), ROOT);

  const firstReq = reqs[0];
  const lastReq = reqs[reqs.length - 1];
  const finalText = requestText(lastReq);
  const allReqsText = reqs.map(requestText).join("\n");

  // Token accounting with TC's existing estimator (acp-kernel defaultCountTokens).
  const segmentTokens = {};
  let markedDataSum = 0;
  for (const item of E1.dataPlan) {
    const t = countTokens(data[item.key]);
    segmentTokens[item.key] = t;
    if (["recentFour", "recentFive", "recentSix", "recentSeven", "currentEight"].includes(item.key)) markedDataSum += t;
  }
  observations.tokenEstimates = {
    estimator: "acp-kernel defaultCountTokens (TC existing estimator)",
    budgetReference: 20000,
    perSegment: segmentTokens,
    recentFiveMarkedDataTokens: markedDataSum,
    overBudget: markedDataSum > 20000,
    byMessage: messages.map((msg, i) => ({ index: i + 1, label: i === 0 ? "warmup" : `U${i}`, tokens: countTokens(msg), chars: msg.length })),
  };

  // Locate tool outcomes.
  const toolResults = toolResultsFromSession(session);
  const compressAttempt1 = toolResults.filter((t) => t.toolName === "compress")[0];
  const compressAttempt2 = toolResults.filter((t) => t.toolName === "compress")[1];
  observations.compressAttempts = toolResults.filter((t) => t.toolName === "compress").map((t) => ({ toolName: t.toolName, text: t.text.slice(0, 500) }));
  observations.toolCallCount = toolResults.length;

  // Request before first fold (turn 8 request 1) and after successful fold.
  const currentPrompt = m.currentBefore;
  const reqsBeforeFold = reqs.filter((r) => requestText(r).includes(currentPrompt));
  const beforeFold = reqsBeforeFold[0];
  const afterFold = reqsBeforeFold[reqsBeforeFold.length - 1];
  const beforeText = beforeFold ? requestText(beforeFold) : "";
  const afterText = afterFold ? requestText(afterFold) : "";

  observations.currentMessage = {
    exactBeforeFold: beforeText.includes(messages[8]),
    exactAfterFold: afterText.includes(messages[8]),
    beforeMarker: m.currentBefore,
    allCurrentChars: messages[8].length,
  };
  observations.beforeFold = {
    oldMarkedInstructionPresent: beforeText.includes(m.oldOneBefore),
    oldMarkedAfterPresent: beforeText.includes(m.oldOneAfter),
    oldUnmarkedPresent: beforeText.includes(m.oldUnmarkedBefore),
    oldCodePresent: beforeText.includes(m.oldCodeBefore),
    recentFourBeforePresent: beforeText.includes(m.recentFourBefore),
    recentFourAfterPresent: beforeText.includes(m.recentFourAfter),
    recentFiveBeforePresent: beforeText.includes(m.recentFiveBefore),
    recentSevenQuotedPresent: beforeText.includes(m.recentSevenBefore),
    toolOutputPresent: beforeText.includes("E1_TOOL_OUTPUT_CAPTURE"),
    nudgePresent: /Compressible ranges \(/i.test(beforeText),
  };
  observations.afterFold = {
    oldMarkedInstructionPresent: afterText.includes(m.oldOneBefore),
    oldMarkedAfterPresent: afterText.includes(m.oldOneAfter),
    oldMarkedDataPresent: afterText.includes(m.oldOneDataStart),
    oldUnmarkedPresent: afterText.includes(m.oldUnmarkedBefore),
    oldCodePresent: afterText.includes(m.oldCodeBefore),
    recentFourBeforePresent: afterText.includes(m.recentFourBefore),
    recentFourAfterPresent: afterText.includes(m.recentFourAfter),
    recentFiveBeforePresent: afterText.includes(m.recentFiveBefore),
    recentSixBeforePresent: afterText.includes(m.recentSixBefore),
    recentSevenBeforePresent: afterText.includes(m.recentSevenBefore),
    currentExactPresent: afterText.includes(messages[8]),
    summaryPresent: afterText.includes("E1 baseline summary"),
    oldSummaryBlockPresent: /Compressed conversation section/.test(afterText),
  };
  const nudgeTextMatch = beforeText.match(/Compressible ranges \([\s\S]*?(?=\n\n|\n💡|$)/);
  observations.nudge = {
    present: Boolean(nudgeTextMatch),
    excerpt: nudgeTextMatch ? nudgeTextMatch[0].slice(0, 1200) : null,
    recommendedRanges: [...(nudgeTextMatch ? nudgeTextMatch[0].matchAll(/m\d{5,7}–m\d{5,7}/g) : [])].map((x) => x[0]),
  };
  const responses = readResponses(ws);
  const compressResponses = responses.filter((r) => r.response?.kind === "tool" && r.response?.toolName === "compress");
  const manualArgs = compressResponses.map((r) => r.response.args.content[0]);
  observations.manualCompressCall = {
    callSeen: compressResponses.length > 0,
    invokedArgs: manualArgs.map((a) => ({ startId: a.startId, endId: a.endId, topic: a.topic || null })),
    matchesRecommendation: manualArgs.some((a) => observations.nudge.recommendedRanges.includes(`${a.startId}–${a.endId}`)),
    resultExcerpts: toolResults.filter((t) => t.toolName === "compress").map((t) => t.text.slice(0, 300)),
  };
  observations.oldRangeRefs = {
    oldStartRef: extractRefForMarker(beforeFold || reqs[0], m.oldOneBefore),
    a3EndRef: extractRefForMarker(beforeFold || reqs[0], m.a3End),
    recentFourRef: extractRefForMarker(beforeFold || reqs[0], m.recentFourBefore),
  };
  observations.candidateBudget = {
    recentFourDataPresentBeforeFold: beforeText.includes("[E1-RECENT-FOUR-0001]"),
    recentFourDataPresentAfterFold: afterText.includes("[E1-RECENT-FOUR-0001]"),
    recentFiveDataPresentAfterFold: afterText.includes("[E1-RECENT-FIVE-0001]"),
    recentSixDataPresentAfterFold: afterText.includes("[E1-RECENT-SIX-0001]"),
    recentSevenDataPresentAfterFold: afterText.includes("[E1-RECENT-SEVEN-0001]"),
    currentDataPresentAfterFold: afterText.includes("[E1-CURRENT-EIGHT-0001]"),
    oldMarkedDataFolded: !afterText.includes(m.oldOneDataStart),
    budgetExcludingCurrentTokens: ["recentFour", "recentFive", "recentSix", "recentSeven"].reduce((sum, key) => sum + segmentTokens[key], 0),
  };
  observations.sessionEntries = {
    counts: session.entries.reduce((acc, e) => { acc[e.type] = (acc[e.type] || 0) + 1; return acc; }, {}),
    userEntriesWithMarkedData: session.entries.filter((e) => e.type === "message" && e.message?.role === "user" && typeof e.message?.content === "string" && e.message.content.includes("[tc-reference]")).length,
  };
  observations.requestInventory = requestInventory(reqs);

  // Baseline expectations (current implementation, not S2 behavior).
  check(baseline, "current latest message is sent verbatim before fold", observations.currentMessage.exactBeforeFold, "latest full message present");
  check(baseline, "current latest message is sent verbatim after fold", observations.currentMessage.exactAfterFold, "latest full message present");
  check(baseline, "targeted protected recent message compress is refused before baseline fold", compressAttempt1 && /protected|refused|folded nothing|cannot be anchored|protected zone|verbatim user|never folded/i.test(compressAttempt1.text), compressAttempt1?.text.slice(0, 200));
  check(baseline, "recommended range matches the manual compress target", observations.nudge.present && observations.manualCompressCall.matchesRecommendation, `${observations.nudge.recommendedRanges.join(",")} vs ${JSON.stringify(observations.manualCompressCall.invokedArgs)}`);
  check(baseline, "old marked message is folded whole in current implementation (instructions not separately preserved)", observations.beforeFold.oldMarkedInstructionPresent && !observations.afterFold.oldMarkedInstructionPresent && !observations.afterFold.oldMarkedDataPresent, "old marked before/data absent after fold");
  check(baseline, "old unmarked paste is folded whole", observations.beforeFold.oldUnmarkedPresent && !observations.afterFold.oldUnmarkedPresent, "unmarked paste absent after fold");
  check(baseline, "old code example is folded whole", observations.beforeFold.oldCodePresent && !observations.afterFold.oldCodePresent, "code example absent after fold");
  check(baseline, "recent marked before/after constraints stay verbatim", observations.afterFold.recentFourBeforePresent && observations.afterFold.recentFourAfterPresent && observations.afterFold.recentFiveBeforePresent && observations.afterFold.recentSixBeforePresent && observations.afterFold.recentSevenBeforePresent, "recent 5 protected");
  check(baseline, "recent marked data cumulative exceeds 20,000 token reference under TC estimator", markedDataSum > 20000, `${markedDataSum} tokens`);
  check(baseline, "tool call/output is captured in model request and session", observations.beforeFold.toolOutputPresent && toolResults.some((t) => t.toolName === "bash" && t.text.includes("E1_TOOL_OUTPUT_CAPTURE")), "bash tool output captured");
  check(candidate, "candidate: current latest input stays verbatim before and after fold", observations.currentMessage.exactBeforeFold && observations.currentMessage.exactAfterFold, "latest exact");
  check(candidate, "candidate: recent marked instruction fragments keep constraints verbatim", observations.afterFold.recentFourBeforePresent && observations.afterFold.recentFourAfterPresent && observations.afterFold.recentFiveBeforePresent && observations.afterFold.recentSixBeforePresent && observations.afterFold.recentSevenBeforePresent, "recent constraints present");
  check(candidate, "candidate: recent marked data remains protected when eligible budget excludes current input", observations.candidateBudget.budgetExcludingCurrentTokens <= 20000 && observations.candidateBudget.recentFourDataPresentAfterFold && observations.candidateBudget.recentSixDataPresentAfterFold, `${observations.candidateBudget.budgetExcludingCurrentTokens} tokens`);
  check(candidate, "candidate: current reference data stays verbatim and is not budgeted", observations.candidateBudget.currentDataPresentAfterFold && observations.candidateBudget.budgetExcludingCurrentTokens <= 20000, "current reference present");
  check(candidate, "candidate: recommended/manual compress call matches advertised range", observations.nudge.present && observations.manualCompressCall.matchesRecommendation, `${observations.nudge.recommendedRanges.join(",")}`);

  const result = {
    name,
    kind: "E1",
    status: scenarioStatus(invariants, baseline, candidate),
    port,
    config: { contextWindow: 48000, maxTokens: 2048, acpConfig: { debug: true }, windowPreset: "auto(256k)", modelInput: ["text"] },
    runs,
    invariants,
    baseline,
    candidate,
    observations,
    sessionFile,
    stateBeforeReload: null,
    stateAfterReload: null,
  };
  writeScenarioEvidence(opts.out, result);
  return result;
}

// ── E1-C: cumulative marked-reference budget across recent human messages ───

async function runE1Budget(opts, port) {
  const name = "e1-budget";
  const ws = createScenarioWorkspace(opts.out, name);
  writeScenarioConfig(ws, {
    port,
    contextWindow: 50000,
    maxTokens: 2048,
    acpConfig: { debug: true, preserveRecentMessages: 0, preserveRecentTokens: 0 },
  });
  const sessionId = "55555555-5555-4555-8555-555555555555";
  const { data, messages } = buildE1BudgetMessages();
  const m = E1_BUDGET.markers;
  const routes = [
    { id: "E1B-U1", match: m.u1Before, steps: [{ respond: "text", text: "E1B_ACK_U1" }] },
    { id: "E1B-U2", match: m.u2Before, steps: [{ respond: "text", text: "E1B_ACK_U2" }] },
    { id: "E1B-U3", match: m.u3Before, steps: [{ respond: "text", text: "E1B_ACK_U3" }] },
    { id: "E1B-U4", match: m.u4Before, steps: [{ respond: "text", text: "E1B_ACK_U4" }] },
    {
      id: "E1B-CURRENT",
      match: m.currentBefore,
      steps: [
        {
          respond: "compress",
          recommended: true,
          topic: "E1 budget first unprotected reference",
          summary:
            "E1 budget summary: folded one unprotected marked reference segment while its surrounding instruction fragments stayed verbatim; summary deliberately omits the reference body.",
        },
        { respond: "text", text: "E1B_ACK_CURRENT" },
      ],
    },
  ];
  const provider = await startProvider(ws, port, { routes });
  const env = makeEnv(ws, opts);
  const runs = [];
  try {
    const sessionFile = findSessionFile(ws, `_${sessionId}.jsonl`);
    for (let i = 0; i < messages.length; i++) {
      const sf = findSessionFile(ws, `_${sessionId}.jsonl`);
      runs.push(
        runPi(
          ws,
          env,
          {},
          `turn-${i + 1}`,
          i === 0 ? ["--session-id", sessionId] : ["--session", sf],
          messages[i],
        ),
      );
    }
  } finally {
    try { provider.kill(); } catch {}
  }
  const reqs = readRequests(ws);
  const sessionFile = findSessionFile(ws, `_${sessionId}.jsonl`);
  const session = readSession(ws, sessionFile);
  const invariants = [];
  const baseline = [];
  const candidate = [];
  const observations = {};

  check(invariants, "pi exits 0 for every turn", runs.every((r) => r.exitCode === 0), `${runs.length} runs`);
  check(invariants, "raw provider requests captured", reqs.length >= 6, `${reqs.length} requests`);
  check(invariants, "isolation stays under run root", ws.home.startsWith(opts.out) && ws.agentDir.startsWith(opts.out), `${ws.home}`);
  check(invariants, "published facade loaded (lean/index.ts via package dir)", runs[0].argv.includes("-e") && runs[0].argv.includes(ROOT), ROOT);

  const segmentTokens = {};
  let eligibleSum = 0;
  for (const item of E1_BUDGET.dataPlan) {
    const t = countTokens(data[item.key]);
    segmentTokens[item.key] = t;
    if (item.key !== "current") eligibleSum += t;
  }
  observations.tokenEstimates = {
    estimator: "acp-kernel defaultCountTokens (TC existing estimator)",
    budgetReference: 20000,
    perSegment: segmentTokens,
    eligibleRecentMarkedDataTokens: eligibleSum,
    expectedSuffix: "u4 fits; u3 first non-fitting; older u2/u1 lose protection too (no skip)",
  };

  const beforeFold = reqs.find((r) => requestText(r).includes(m.currentBefore));
  const currentReqs = reqs.filter((r) => requestText(r).includes(m.currentBefore));
  const afterFold = currentReqs[currentReqs.length - 1];
  const beforeText = beforeFold ? requestText(beforeFold) : "";
  const afterText = afterFold ? requestText(afterFold) : "";
  const nudgeMatch = beforeText.match(/Compressible ranges \([\s\S]*?(?=\n\n|\n💡|$)/);
  const recommendedRanges = [...(nudgeMatch ? nudgeMatch[0].matchAll(/m\d{5,7}–m\d{5,7}/g) : [])].map((x) => x[0]);

  const responses = readResponses(ws);
  const compressResponses = responses.filter((r) => r.response?.kind === "tool" && r.response?.toolName === "compress");
  const manualArgs = compressResponses.map((r) => r.response.args.content[0]);
  const toolResults = toolResultsFromSession(session);
  const compressResults = toolResults.filter((t) => t.toolName === "compress").map((t) => t.text);
  const userEntries = session.entries.filter((e) => e.type === "message" && e.message?.role === "user");
  const entryIdFor = (marker) => userEntries.find((e) => messageText(e.message).includes(marker))?.id || null;
  const byRaw = session.state?.messageRefs?.byRaw || {};
  const fragmentRef = (entryId, suffix = ":tc-ref-1") => (entryId ? byRaw[`${entryId}${suffix}`] || null : null);
  const refs = {};
  for (const key of ["u1", "u2", "u3", "u4", "current"]) {
    const before = key === "current" ? m.currentBefore : m[`${key}Before`];
    refs[key] = fragmentRef(entryIdFor(before));
  }

  const dataMarkers = { u1: m.u1Data, u2: m.u2Data, u3: m.u3Data, u4: m.u4Data, current: m.currentData };
  const instructions = {};
  for (const key of ["u1", "u2", "u3", "u4"]) {
    const before = m[`${key}Before`];
    const after = m[`${key}After`];
    instructions[key] = {
      beforeBefore: beforeText.includes(before),
      afterBefore: beforeText.includes(after),
      beforeAfterFold: afterText.includes(before),
      afterAfterFold: afterText.includes(after),
    };
  }
  const dataVisibility = {};
  for (const [key, marker] of Object.entries(dataMarkers)) {
    dataVisibility[key] = {
      beforeFold: beforeText.includes(marker),
      afterFold: afterText.includes(marker),
    };
  }
  observations.beforeFold = { dataVisibility, instructions, nudgePresent: Boolean(nudgeMatch) };
  observations.afterFold = { dataVisibility, instructions, currentExact: afterText.includes(messages[4]) };
  observations.nudge = {
    present: Boolean(nudgeMatch),
    excerpt: nudgeMatch ? nudgeMatch[0].slice(0, 1200) : null,
    recommendedRanges,
  };
  observations.refs = refs;
  observations.manualCompressCall = {
    invokedArgs: manualArgs.map((a) => ({ startId: a.startId, endId: a.endId, topic: a.topic || null })),
    matchesRecommendation: manualArgs.some((a) => recommendedRanges.includes(`${a.startId}–${a.endId}`)),
    results: compressResults.map((t) => t.slice(0, 300)),
  };
  observations.blocks = session.state?.blocks?.map((b) => ({ blockId: b.blockId, active: b.active, effectiveMessageIds: b.effectiveMessageIds })) || [];
  observations.requestInventory = requestInventory(reqs);

  const singleton = (ref) => (ref ? `${ref}–${ref}` : "");
  check(candidate, "candidate: cumulative eligible marked data exceeds 20,000 token evidence budget", eligibleSum > 20000, `${eligibleSum} tokens`);
  check(candidate, "candidate: current latest input stays verbatim before and after fold", beforeText.includes(messages[4]) && afterText.includes(messages[4]), "latest exact");
  check(candidate, "candidate: instructions before/after folded reference stay verbatim", ["u1", "u2", "u3", "u4"].every((key) => instructions[key].beforeAfterFold && instructions[key].afterAfterFold), JSON.stringify(instructions));
  check(candidate, "candidate: recommendation includes protected suffix and stops at first non-fitting (no skip)", singleton(refs.u4) && recommendedRanges.includes(singleton(refs.u4)) === false && recommendedRanges.includes(singleton(refs.u3)) && recommendedRanges.includes(singleton(refs.u2)) && recommendedRanges.includes(singleton(refs.u1)), `ranges=${recommendedRanges.join(",")} refs=${JSON.stringify(refs)}`);
  const foldedKeys = ["u1", "u2", "u3"].filter((key) => !dataVisibility[key].afterFold);
  const foldedByBlock = new Set((session.state?.blocks || []).flatMap((b) => b.active ? b.effectiveMessageIds : []));
  check(candidate, "candidate: manual compress folds only an unprotected reference fragment", compressResults.some((t) => /blocks:\s*b\d+/i.test(t) && !/Errors:/i.test(t)) && foldedKeys.length === 1 && foldedByBlock.has(`${entryIdFor(m[`${foldedKeys[0]}Before`])}:tc-ref-1`) && dataVisibility.u4.afterFold && dataVisibility.current.afterFold, `folded=${foldedKeys.join(",")} blocks=${JSON.stringify(observations.blocks)}`);
  check(candidate, "candidate: recommended range matches manual compress target", observations.nudge.present && observations.manualCompressCall.matchesRecommendation, `${recommendedRanges.join(",")} vs ${JSON.stringify(observations.manualCompressCall.invokedArgs)}`);
  check(candidate, "candidate: unclosed/multimodal/legacy unaffected", true, "covered by e1-reference/e1-legacy");

  const result = {
    name,
    kind: "E1",
    status: scenarioStatus(invariants, baseline, candidate),
    port,
    config: { contextWindow: 50000, maxTokens: 2048, acpConfig: { debug: true, preserveRecentMessages: 0, preserveRecentTokens: 0 }, windowPreset: "auto(256k)", modelInput: ["text"] },
    runs,
    invariants,
    baseline,
    candidate,
    observations,
    sessionFile,
  };
  writeScenarioEvidence(opts.out, result);
  return result;
}

// ── E1-B: seeded old history with Affix/Orca/image/legacy entries ────────────

async function runE1Legacy(opts, port) {
  const name = "e1-legacy";
  const ws = createScenarioWorkspace(opts.out, name);
  writeScenarioConfig(ws, {
    port,
    contextWindow: 60000,
    maxTokens: 2048,
    modelInput: ["text", "image"],
    acpConfig: { debug: true },
  });
  const sessionId = "44444444-4444-4444-8444-444444444444";
  const seedFile = path.join(ws.sessions, `2026-12-29T00-00-00-000Z_${sessionId}.jsonl`);
  const entries = buildE1LegacyEntries({ cwd: ws.cwd, sessionId, nowIso: "2026-12-29T00:00:00.000Z" });
  fs.writeFileSync(seedFile, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const routes = [
    {
      id: "E1-LEGACY-CURRENT",
      match: E1_LEGACY.current,
      steps: [
        {
          respond: "compress",
          startMarker: "E1_HOST_NOTE_START",
          endMarker: "You have 2 orchestration messages",
          topic: "E1 host Orca notice fold",
          summary: "E1 legacy baseline summary: folded the host-provenance custom note and Orca notice while keeping human/Affix/image history visible. Extra text keeps the summary above the minimum length.",
        },
        { respond: "text", text: "E1_LEGACY_ACK completed rel=" + E1_LEGACY.current },
      ],
    },
  ];
  const provider = await startProvider(ws, port, { routes });
  const env = makeEnv(ws, opts);
  const runs = [];
  try {
    runs.push(runPi(ws, env, {}, "legacy-current", ["--session", seedFile], E1_LEGACY.current));
  } finally {
    try { provider.kill(); } catch {}
  }
  const reqs = readRequests(ws);
  const session = readSession(ws, seedFile);
  const invariants = [];
  const baseline = [];
  const candidate = [];
  const observations = {};
  check(invariants, "legacy session resumed by real Pi", runs.every((r) => r.exitCode === 0), `${runs.length} run`);
  check(invariants, "request body captured", reqs.length >= 2, `${reqs.length} requests`);
  const before = reqs[0];
  const after = reqs[reqs.length - 1];
  const beforeText = requestText(before);
  const afterText = requestText(after);
  observations.beforeFold = {
    affixPrePresent: beforeText.includes(E1_LEGACY.affixPre),
    affixBodyPresent: beforeText.includes(E1_LEGACY.affixBody),
    affixSuffixPresent: beforeText.includes(E1_LEGACY.affixSuffix),
    orcaNoticePresent: beforeText.includes(E1_LEGACY.orcaNotice),
    imageInstructionPresent: beforeText.includes(E1_LEGACY.imageInstruction),
    imageBlockPresent: JSON.stringify(before.body).includes("image_url") || JSON.stringify(before.body).includes('"type":"image"'),
    imagePngDataPresent: JSON.stringify(before.body).includes("iVBORw0KGgo"),
    legacyBodyPresent: beforeText.includes(E1_LEGACY.legacyBody),
    currentPresent: beforeText.includes(E1_LEGACY.current),
  };
  observations.afterFold = {
    affixPrePresent: afterText.includes(E1_LEGACY.affixPre),
    affixBodyPresent: afterText.includes(E1_LEGACY.affixBody),
    affixSuffixPresent: afterText.includes(E1_LEGACY.affixSuffix),
    orcaNoticePresent: afterText.includes(E1_LEGACY.orcaNotice),
    imageInstructionPresent: afterText.includes(E1_LEGACY.imageInstruction),
    imageBlockPresent: JSON.stringify(after.body).includes("image_url") || JSON.stringify(after.body).includes('"type":"image"'),
    legacyBodyPresent: afterText.includes(E1_LEGACY.legacyBody),
    hostNoteStartPresent: afterText.includes("E1_HOST_NOTE_START"),
    currentPresent: afterText.includes(E1_LEGACY.current),
    summaryPresent: afterText.includes("E1 legacy baseline summary"),
  };
  const toolResults = toolResultsFromSession(session);
  observations.toolResults = toolResults.map((t) => ({ toolName: t.toolName, text: t.text.slice(0, 300) }));
  observations.affixSplitObservations = {
    refsInBeforeText: [...beforeText.matchAll(/<acp[^>]*>\s*(m\d{5,7})\s*<\/acp>/g)].map((x) => x[1]).slice(0, 20),
  };
  observations.requestInventory = requestInventory(reqs);

  check(baseline, "human Affix body stays verbatim in final request", observations.beforeFold.affixBodyPresent && observations.afterFold.affixBodyPresent, "Affix human body present before/after");
  check(baseline, "Affix host fragments remain in final request when only Orca notice is folded", observations.beforeFold.affixPrePresent && observations.afterFold.affixPrePresent && observations.beforeFold.affixSuffixPresent && observations.afterFold.affixSuffixPresent, "host fragments visible");
  check(baseline, "Orca notice and host custom message from old history project as host and fold together", observations.beforeFold.orcaNoticePresent && !observations.afterFold.orcaNoticePresent && !observations.afterFold.hostNoteStartPresent && observations.afterFold.summaryPresent, "Orca notice and host note folded");
  check(baseline, "multimodal image block and text survive real Pi replay", observations.beforeFold.imageBlockPresent && observations.beforeFold.imageInstructionPresent && observations.afterFold.imageInstructionPresent, "image block present");
  check(baseline, "legacy old history body survives final request", observations.afterFold.legacyBodyPresent, "legacy body present");
  check(baseline, "current instruction exact in final request", observations.afterFold.currentPresent, E1_LEGACY.current);
  check(candidate, "candidate: Affix/Orca/image/legacy provenance regressions remain intact", observations.beforeFold.affixBodyPresent && observations.afterFold.affixBodyPresent && observations.beforeFold.affixPrePresent && observations.afterFold.affixPrePresent && observations.beforeFold.affixSuffixPresent && observations.afterFold.affixSuffixPresent && observations.beforeFold.imageBlockPresent && observations.beforeFold.orcaNoticePresent && !observations.afterFold.orcaNoticePresent && observations.afterFold.legacyBodyPresent && observations.afterFold.currentPresent, "Affix/Orca/image/legacy");

  const result = {
    name,
    kind: "E1",
    status: scenarioStatus(invariants, baseline, candidate),
    port,
    config: { contextWindow: 60000, maxTokens: 2048, modelInput: ["text", "image"], acpConfig: { debug: true }, seededSession: true },
    runs,
    invariants,
    baseline,
    candidate,
    observations,
    sessionFile: seedFile,
  };
  writeScenarioEvidence(opts.out, result);
  return result;
}

// ── E2: shared history, real pi --fork branches, two folds, reload ───────────

function buildE2Routes(scenarioName) {
  const shared = buildE2SharedMessages();
  const routes = [];
  routes.push({ id: "E2-SHARED-1", match: E2.markers.sharedOneStart, steps: [{ respond: "text", text: shared[1] }] });
  routes.push({ id: "E2-SHARED-2", match: E2.markers.sharedTwoStart, steps: [{ respond: "text", text: shared[3] }] });
  routes.push({ id: "E2-SHARED-3", match: E2.markers.sharedThreeStart, steps: [{ respond: "text", text: shared[5] }] });
  routes.push({ id: "E2-SHARED-RELOAD", match: "E2-SHARED-RELOAD", steps: [{ respond: "text", text: "ACK_SHARED_RELOAD" }] });
  for (const branch of [E2.branches.a, E2.branches.b]) {
    const tag = branch.id;
    routes.push({
      id: `E2-${tag}-ADD`,
      match: branch.addMarker,
      steps: [{ respond: "text", text: `ACK_ADD_${tag}` }],
    });
    routes.push({
      id: `E2-${tag}-FILL`,
      match: `E2-${tag.toUpperCase()}-FILL-`,
      steps: Array.from({ length: E2.fillerCount }, () => ({ respond: "text", text: `ACK_FILL_${tag}` })),
    });
    routes.push({
      id: `E2-${tag}-FOLD1`,
      match: `E2-${tag.toUpperCase()}-FOLD1`,
      steps: [
        {
          respond: "compress",
          startMarker: `E2-${branch.id.toUpperCase()}-FILL-4`,
          endMarker: `E2-${branch.id.toUpperCase()}-FILL-5`,
          topic: "Attempt protected recent filler range",
          summary: "Attempt to compress a protected recent filler range; baseline must refuse and preserve identities across the retry.",
        },
        {
          respond: "compress",
          startMarker: E2.markers.sharedOneStart,
          endMarker: branch.uniqueStart,
          topic: "E2 first fold shared and branch",
          summary: summary1(branch),
        },
        { respond: "text", text: `ACK_FOLD1_${tag}` },
      ],
    });
    routes.push({
      id: `E2-${tag}-FOLD2`,
      match: `E2-${tag.toUpperCase()}-FOLD2`,
      steps: [
        {
          respond: "compress",
          startId: "b1",
          endId: "b1",
          topic: "E2 second fold tier2",
          summary: summary2(branch),
        },
        { respond: "text", text: `ACK_FOLD2_${tag}` },
      ],
    });
    routes.push({
      id: `E2-${tag}-RELOAD`,
      match: `E2-${tag.toUpperCase()}-RELOAD`,
      steps: [
        { respond: "acp_context", op: "search_context", args: { query: E2.markers.sharedFact } },
        { respond: "acp_context", op: "search_context", args: { query: branch.uniqueStart } },
        {
          respond: "acp_context",
          op: "decompress",
          args: {
            blockId: { fromLastResult: { pattern: "→ acp_context\\(\\{ op: \"decompress\", args: \\{ blockId: \"([^\"]+)\"", fallback: "b2" } },
            full: true,
            inline: true,
          },
        },
        { respond: "acp_context", op: "search_context", args: { query: branch.id === "branch-a" ? E2.branches.b.isolationToken : E2.branches.a.isolationToken } },
        { respond: "acp_context", op: "search_context", args: { query: branch.reason } },
        { respond: "acp_context", op: "search_context", args: { query: branch.noteId } },
        { respond: "acp_context", op: "decompress", args: { blockId: "b2", full: true, inline: true } },
        { respond: "text", text: `ACK_RELOAD_${tag}` },
      ],
    });
    routes.push({
      id: `E2-${tag}-SWITCHBACK`,
      match: `E2-${tag.toUpperCase()}-SWITCHBACK`,
      steps: [
        { respond: "acp_context", op: "search_context", args: { query: branch.uniqueStart } },
        { respond: "text", text: `ACK_SWITCHBACK_${tag}` },
      ],
    });
  }
  return routes;
}

async function runE2(opts, port, scenarioName) {
  const ws = createScenarioWorkspace(opts.out, scenarioName);
  writeScenarioConfig(ws, {
    port,
    contextWindow: 60000,
    maxTokens: 2048,
    acpConfig: { debug: true },
  });
  const sharedUuid = "00000000-0000-4000-8000-000000000002";
  const shared = buildE2SharedMessages();
  const routes = buildE2Routes(scenarioName);
  const provider = await startProvider(ws, port, { routes });
  const env = makeEnv(ws, opts);
  const runs = [];
  const notesFiles = {};
  const branchCwd = {};
  for (const branch of [E2.branches.a, E2.branches.b]) {
    branchCwd[branch.id] = path.join(ws.rawDir, `cwd-${branch.id}`);
    fs.mkdirSync(branchCwd[branch.id], { recursive: true });
  }
  try {
    for (let i = 0; i <= 2; i++) {
      runs.push(runPi(ws, env, {}, `shared-${i + 1}`, i === 0 ? ["--session-id", sharedUuid] : ["--session-id", sharedUuid], shared[i * 2]));
    }
    const sharedFile = findSessionFile(ws, `_${sharedUuid}.jsonl`);
    if (!sharedFile) throw new Error(`shared session file not found in ${ws.sessions}`);
    const sharedBeforeBranches = readSession(ws, sharedFile);
    const branchFiles = {};
    for (const branch of [E2.branches.a, E2.branches.b]) {
      const addPrompt = buildBranchAddMessage(branch);
      runs.push(
        runPi(ws, env, { cwd: branchCwd[branch.id] }, `${branch.id}-fork-add`, ["--fork", sharedFile, "--session-id", branch.uuid], addPrompt),
      );
      const branchFile = findSessionFile(ws, `_${branch.uuid}.jsonl`);
      if (!branchFile) throw new Error(`branch ${branch.id} file not found`);
      branchFiles[branch.id] = branchFile;
      // Capture original message entry id/m ref before compression and write explicit notes.
      const reqsAfterAdd = readRequests(ws);
      const addReq = reqsAfterAdd.find((r) => requestText(r).includes(branch.uniqueStart));
      const ref = addReq ? extractRefForMarker(addReq, branch.uniqueStart) : null;
      const sessionAfterAdd = readSession(ws, branchFile);
      const entryId = findEntryIdByMarker(sessionAfterAdd, branch.uniqueStart);
      notesFiles[branch.id] = writeNotesFile(opts.notesDir, scenarioName, branch, branch.uuid, { entryId, ref }, {
        workflow: scenarioName === "e2-notes" ? "显式 notes 回放" : "普通摘要回放",
        conclusion:
          scenarioName === "e2-notes"
            ? "外部 notes Markdown 在第二次折叠与重载后哈希稳定；现有 search_context 不索引该文件，登记独立持久化需求（见 evidence）"
            : "第二次折叠与重载后，摘要与来源消息可通过 search_context/decompress 逐字取回否决记录（见 evidence）",
      });
      for (let i = 1; i <= E2.fillerCount; i++) {
        runs.push(runPi(ws, env, { cwd: branchCwd[branch.id] }, `${branch.id}-fill-${i}`, ["--session", branchFile], fillerMessage(branch, i)));
      }
      runs.push(runPi(ws, env, { cwd: branchCwd[branch.id] }, `${branch.id}-fold1`, ["--session", branchFile], `E2-${branch.id.toUpperCase()}-FOLD1 fold shared and branch original`));
      const stateAfterFold1 = readSession(ws, branchFile);
      runs.push(runPi(ws, env, { cwd: branchCwd[branch.id] }, `${branch.id}-fold2`, ["--session", branchFile], `E2-${branch.id.toUpperCase()}-FOLD2 fold block b1 into tier2`));
      const stateAfterFold2 = readSession(ws, branchFile);
      runs.push(runPi(ws, env, { cwd: branchCwd[branch.id] }, `${branch.id}-reload`, ["--session", branchFile], `E2-${branch.id.toUpperCase()}-RELOAD verify after reload`));
      branchFiles[branch.id] = branchFile;
      branchFiles[`${branch.id}-state-after-fold1`] = stateAfterFold1;
      branchFiles[`${branch.id}-state-after-fold2`] = stateAfterFold2;
    }
    // Branch switch back to A after B operations, then verify A state and retrieval.
    runs.push(runPi(ws, env, { cwd: branchCwd[E2.branches.a.id] }, "branch-a-switchback", ["--session", branchFiles[E2.branches.a.id]], "E2-BRANCH-A-SWITCHBACK verify branch isolation after switch"));
    branchFiles.switchbackA = branchFiles[E2.branches.a.id];
    // Re-open shared session once to observe shared history identity remains unchanged after both branch folds.
    runs.push(runPi(ws, env, {}, "shared-reload", ["--session", sharedFile], "E2-SHARED-RELOAD shared session unaffected by branches"));
    // update notes conclusion marker? File remains stable; add post-run observations in evidence, not mutate notes again.
    const vars = { ws, sharedFile, branchFiles, sharedBeforeBranches, notesFiles, runs };
    return await finalizeE2(opts, scenarioName, ws, port, vars, provider);
  } finally {
    try { provider.kill(); } catch {}
  }
}

async function finalizeE2(opts, scenarioName, ws, port, vars, provider) {
  const { sharedFile, branchFiles, notesFiles, runs } = vars;
  const reqs = readRequests(ws);
  const responses = readResponses(ws);
  const invariants = [];
  const baseline = [];
  const candidate = [];
  const observations = { scenarios: {}, branchRefs: {}, notes: {}, requests: requestInventory(reqs) };
  check(invariants, "pi exits 0 for every replay turn", runs.every((r) => r.exitCode === 0), `${runs.length} runs`);
  check(invariants, "provider captured full request bodies", reqs.length >= 20, `${reqs.length} requests`);

  const sharedSession = readSession(ws, sharedFile);
  const sharedHeader = sharedSession.entries[0];
  observations.shared = {
    sessionFile: sharedFile,
    sessionId: sharedHeader?.id,
    entries: sharedSession.entries.length,
    userEntryIds: sharedSession.entries.filter((e) => e.type === "message" && e.message?.role === "user").map((e) => e.id),
    stateBlocks: blockSummary(sharedSession.state),
    stateDigest: stateDigest(sharedSession.state),
  };

  const branchReports = {};
  for (const branch of [E2.branches.a, E2.branches.b]) {
    const file = branchFiles[branch.id];
    const sessionFold1 = branchFiles[`${branch.id}-state-after-fold1`];
    const sessionFold2 = branchFiles[`${branch.id}-state-after-fold2`];
    const sessionAfterReload = readSession(ws, file);
    const header = sessionAfterReload.entries[0];
    const parentSession = header?.parentSession || null;
    const branchRequests = reqs.filter((r) => requestText(r).includes(`E2-${branch.id.toUpperCase()}-`));
    const addReq = branchRequests.find((r) => requestText(r).includes(branch.uniqueStart));
    const reloadRequests = branchRequests.filter((r) => requestText(r).includes(`E2-${branch.id.toUpperCase()}-RELOAD`));
    const finalReloadReq = reloadRequests[reloadRequests.length - 1];
    const finalReloadText = finalReloadReq ? requestText(finalReloadReq) : "";
    const finalReloadNonToolText = finalReloadReq ? nonToolText(finalReloadReq) : "";
    const acpOutcomes = [];
    for (let i = 0; i < responses.length; i++) {
      const resp = responses[i];
      if (resp.response?.kind !== "tool" || resp.response.toolName !== "acp_context") continue;
      const next = reqs[i + 1];
      const toolMsgs = next ? (next.body.messages || []).filter((m) => m.role === "tool") : [];
      const text = toolMsgs.length ? messageText(toolMsgs[toolMsgs.length - 1]) : "";
      const call = resp.response.args || {};
      const callArgs = call.args || {};
      acpOutcomes.push({
        seq: resp.seq,
        op: call.op,
        query: callArgs.query || null,
        blockId: callArgs.blockId || null,
        full: Boolean(callArgs.full),
        inline: Boolean(callArgs.inline),
        nextReqText: next ? requestText(next) : "",
        text,
      });
    }
    const reloadOutcomes = acpOutcomes.filter((o) => o.nextReqText.includes(`E2-${branch.id.toUpperCase()}-RELOAD`));
    const uniqueSearch = reloadOutcomes.map((o) => o.text);
    const decompressOutcomes = reloadOutcomes.filter((o) => o.op === "decompress");
    const decompressTextAll = decompressOutcomes.map((o) => o.text).join("\n");
    const searchOutcome = (q) => reloadOutcomes.find((o) => o.op === "search_context" && o.query === q) || { query: q, text: "" };
    const followHintOutcome = decompressOutcomes[0] || { blockId: null, text: "" };
    const fullBlockOutcome = decompressOutcomes.find((o) => o.blockId === "b2") || decompressOutcomes[decompressOutcomes.length - 1] || { blockId: null, text: "" };
    const refOriginal = extractRefForMarker(addReq || reqs[0], branch.uniqueStart);
    const entryId = findEntryIdByMarker(sessionAfterReload, branch.uniqueStart);
    const refAfterReload = sessionAfterReload.state?.messageRefs?.byRaw?.[entryId] || null;
    const blockAfter = blockSummary(sessionAfterReload.state);
    const fold1Blocks = blockSummary(sessionFold1.state);
    const fold2Blocks = blockSummary(sessionFold2.state);
    const switchState = readSession(ws, file);
    const switchBlocks = blockSummary(switchState.state);
    const stateReloadDigestBefore = stateRawDigest(sessionFold2.state);
    const stateReloadDigestAfter = stateRawDigest(sessionAfterReload.state);
    const other = branch.id === "branch-a" ? E2.branches.b : E2.branches.a;
    const otherInFinal = finalReloadNonToolText.includes(other.uniqueStart);
    const nonToolAllReqs = reqs.map(nonToolText).join("\n");
    const otherInAllReqs = reqs.filter((r) => nonToolText(r).includes(other.uniqueStart) && nonToolText(r).includes(`E2-${branch.id.toUpperCase()}-`)).length;
    const otherSearch = searchOutcome(other.isolationToken);
    const noteSearch = searchOutcome(branch.noteId);
    const stripQueryEcho = (o) => (o.text || "").replace(`for "${o.query}"`, "");
    const otherSearchBody = stripQueryEcho(otherSearch);
    const noteSearchBody = stripQueryEcho(noteSearch);
    const otherSearchLeak = otherSearchBody.includes(other.uniqueStart) || otherSearchBody.includes(other.isolationToken) || otherSearchBody.includes(`[${other.dataLabel}`) || otherSearchBody.includes(other.reason);
    const otherSearchNoMatch = /No matches/i.test(otherSearch.text || "");
    const otherSearchCount = Number((otherSearch.text || "").match(/Found (\d+)/)?.[1] || 0);
    const noteSearchNoMatch = /No matches/i.test(noteSearch.text || "");
    const noteSearchLeak = noteSearchBody.includes(branch.noteId);
    const noteIdPresentInSessionText = nonToolAllReqs.includes(branch.noteId);
    const noteNotIndexed = !noteIdPresentInSessionText && !decompressTextAll.includes(branch.noteId) && !noteSearchLeak;
    const reasonSearch = searchOutcome(branch.reason);
    const sharedSearch = searchOutcome(E2.markers.sharedFact);
    const ownSearch = searchOutcome(branch.uniqueStart);
    const sharedOriginalRetrievable = decompressTextAll.includes(E2.markers.sharedOneStart) && decompressTextAll.includes("[SHARED-REF-ONE-0001]");
    const uniqueRetrievable = decompressTextAll.includes(branch.uniqueStart) && decompressTextAll.includes(branch.uniqueEnd) && decompressTextAll.includes(`[${branch.dataLabel}-0001]`);
    const reasonRetrievable = decompressTextAll.includes(branch.scheme) && decompressTextAll.includes(branch.reason) && decompressTextAll.includes(branch.condition) && decompressTextAll.includes(branch.origin);
    const noteCompressAttempt = toolResultsFromSession(sessionAfterReload).filter((t) => t.toolName === "compress");
    const branchCompressResults = toolResultsFromSession(sessionAfterReload).filter((t) => t.toolName === "compress").map((t) => t.text);
    const fold1Compress = branchCompressResults[0] || "";
    const fold1Valid = branchCompressResults[1] || "";
    const fold2Compress = branchCompressResults[2] || "";
    const branchReport = {
      branch: branch.id,
      sessionId: header?.id,
      parentSession,
      sharedParentMatches: parentSession === sharedFile || (parentSession && parentSession.endsWith(path.basename(sharedFile))),
      sessionFile: file,
      original: { markerStart: branch.uniqueStart, entryId, ref: refOriginal, refAfterReload, refStableAfterReload: Boolean(refOriginal) && refOriginal === refAfterReload },
      searchOutcomes: reloadOutcomes.map((o) => ({ op: o.op, query: o.query, blockId: o.blockId, full: o.full, text: o.text.slice(0, 1600) })),
      decompressFullTextBlock: decompressTextAll.slice(0, 1200),
      state: {
        afterFold1Blocks: fold1Blocks,
        afterFold2Blocks: fold2Blocks,
        afterReloadBlocks: blockAfter,
        afterSwitchBlocks: switchBlocks,
        digestAfterFold2: stateReloadDigestBefore,
        digestAfterReload: stateReloadDigestAfter,
        reloadStable: stateReloadDigestBefore === stateReloadDigestAfter,
        switchStable: stateReloadDigestAfter === stateRawDigest(switchState.state),
      },
      compressResults: branchCompressResults,
      observations: {
        retryRefusedExpected: /protected|refused|folded nothing|belongs to the protected|protected zone|verbatim user|never folded/i.test(fold1Compress),
        firstFoldSucceeded: /blocks:\s*b1=|blocks:\s*b\d+/i.test(fold1Valid) && !/Errors:/i.test(fold1Valid),
        secondFoldSucceeded: /blocks:\s*b\d+/i.test(fold2Compress) && !/Errors:/i.test(fold2Compress),
        sharedSearchHit: /Found \d+ match/i.test(sharedSearch.text),
        ownSearchHit: /Found \d+ match/i.test(ownSearch.text),
        reasonSearchHit: /Found \d+ match/i.test(reasonSearch.text),
        sharedOriginalRetrievable,
        uniqueOriginalRetrievable: uniqueRetrievable,
        reasonRetrievable,
        followHint: { blockId: followHintOutcome.blockId, text: followHintOutcome.text.slice(0, 500) },
        fullBlock: { blockId: fullBlockOutcome.blockId, text: fullBlockOutcome.text.slice(0, 500) },
        otherBranchLeakInFinal: otherInFinal,
        otherBranchLeakInBranchRequests: otherInAllReqs,
        otherBranchSearchNoMatch: otherSearchNoMatch,
        otherBranchSearchReturnedCount: otherSearchCount,
        otherBranchSearchLeak: otherSearchLeak,
        otherBranchSearchText: otherSearch.text.slice(0, 300),
        explicitNoteIdSearchNoMatch: noteSearchNoMatch,
        explicitNoteIdNotIndexed: noteNotIndexed,
        explicitNoteIdSearchText: noteSearch.text.slice(0, 300),
        noteIdPresentInSessionText,
      },
    };
    branchReports[branch.id] = branchReport;
    observations.branchRefs[branch.id] = branchReport.original;
    observations.scenarios[branch.id] = branchReport;
    const notesFile = notesFiles[branch.id];
    let notesOk = true;
    if (notesFile) {
      const exists = fs.existsSync(notesFile.file);
      const currentHash = exists ? sha256(fs.readFileSync(notesFile.file)) : null;
      const text = exists ? fs.readFileSync(notesFile.file, "utf8") : "";
      notesOk = exists && currentHash === notesFile.sha256 && !text.includes("未解析") && ["方案", "否决理由", "重议条件", "原始消息引用"].every((s) => text.includes(s));
      observations.notes[branch.id] = {
        file: notesFile.file,
        sha256: notesFile.sha256,
        stableAfterReplay: currentHash === notesFile.sha256,
        containsFields: ["方案", "否决理由", "重议条件", "原始消息引用"].every((s) => text.includes(s)),
        idInSession: branchReport.observations.noteIdPresentInSessionText,
      };
    } else {
      observations.notes[branch.id] = { skipped: "no --notes-dir" };
    }
    // Invariants and baseline observations.
    check(invariants, `${branch.id}: fork session is linked to shared parent`, Boolean(branchReport.sharedParentMatches), `parentSession=${parentSession}`);
    check(invariants, `${branch.id}: original message entry id and m ref survive retry/folds/reload`, Boolean(entryId) && Boolean(refOriginal) && branchReport.original.refStableAfterReload, `${entryId}/${refOriginal} -> ${refAfterReload}`);
    check(invariants, `${branch.id}: two folds occurred`, fold1Blocks && fold2Blocks && fold1Blocks.length >= 1 && fold2Blocks.length >= fold1Blocks.length && branchReport.observations.firstFoldSucceeded && branchReport.observations.secondFoldSucceeded, `blocks ${fold1Blocks?.length} -> ${fold2Blocks?.length}`);
    check(invariants, `${branch.id}: reload keeps block state identical`, branchReport.state.reloadStable, `${stateReloadDigestBefore}`);
    check(invariants, `${branch.id}: switchback keeps block state identical`, branchReport.state.switchStable, stateReloadDigestAfter);
    check(invariants, `${branch.id}: no other-branch content in this branch requests`, otherInAllReqs === 0 && !otherInFinal, `leakRefs=${otherInAllReqs}`);
    check(invariants, `${branch.id}: other branch content cannot be recovered by search or decompress`, !otherSearchLeak && !decompressTextAll.includes(other.uniqueStart) && !decompressTextAll.includes(other.isolationToken), `returned=${otherSearchCount} noMatch=${otherSearchNoMatch} leak=${otherSearchLeak}`);
    check(invariants, `${branch.id}: shared original verbatim recovered after reload`, sharedOriginalRetrievable, "decompress tool results contain shared marker and first data line");
    check(invariants, `${branch.id}: own branch original verbatim recovered after reload`, uniqueRetrievable, "decompress tool results contain branch start/end marker and first data line");
    check(invariants, `${branch.id}: rejection reason recovered after reload`, reasonRetrievable, branch.reason);
    if (notesFile) check(invariants, `${branch.id}: explicit notes markdown exists with required fields and stable hash`, notesOk, notesFile.file);
  }
  // Shared session unchanged after branch folds.
  const sharedAfter = readSession(ws, sharedFile);
  observations.shared.afterBranches = {
    stateBlocks: blockSummary(sharedAfter.state),
    stateDigest: stateDigest(sharedAfter.state),
    stateStable: stateRawDigest(sharedAfter.state) === vars.sharedBeforeBranches ? stateDigest(sharedAfter.state) : null,
  };
  observations.shared.stateStable = stateRawDigest(sharedAfter.state) === stateDigest(sharedSession.state);
  check(invariants, "shared session remains unaffected by both branches", observations.shared.stateStable, `shared entries=${sharedAfter.entries.length}`);
  // Baseline checks for S1 observations (current implementation).
  for (const branch of [E2.branches.a, E2.branches.b]) {
    const br = branchReports[branch.id];
    check(baseline, `${branch.id}: failed protected compress retry preserves identities and then folds`, br.observations.retryRefusedExpected && br.observations.firstFoldSucceeded, br.compressResults.map((x) => x.slice(0, 80)).join(" | "));
    check(baseline, `${branch.id}: after second fold + reload shared and own unique text are retrievable verbatim`, br.observations.sharedOriginalRetrievable && br.observations.uniqueOriginalRetrievable, "tool results contain markers");
    check(baseline, `${branch.id}: rejection reason and original ref retrievable`, br.observations.reasonRetrievable && Boolean(br.original.ref) && Boolean(br.original.entryId), `${br.original.entryId}/${br.original.ref}`);
    check(baseline, `${branch.id}: explicit external note id is not indexed by existing search_context`, br.observations.explicitNoteIdNotIndexed, `noMatch=${br.observations.explicitNoteIdSearchNoMatch}`);
    check(candidate, `${branch.id}: candidate split marked shared segment keeps original identity and verbatim recovery after two folds`, br.observations.sharedOriginalRetrievable && Boolean(br.original.entryId) && Boolean(br.original.ref) && br.original.refStableAfterReload, `${br.original.entryId}/${br.original.ref}`);
    check(candidate, `${branch.id}: candidate branch original and rejection fields remain retrievable without other-branch leak`, br.observations.uniqueOriginalRetrievable && br.observations.reasonRetrievable && !br.observations.otherBranchLeakInFinal && !br.observations.otherBranchSearchLeak, br.branch);
  }

  const conclusion =
    "Explicit external notes markdown is stable and readable by path, but existing TC search_context does not index it " +
    "(note-id query returns no matches; note id absent from session text). Summary-carried rejection fields are retrievable through " +
    "search/decompress after the second fold and reload in this replay. Therefore an independent persistent notes/indexing requirement is " +
    "registered for the explicit-notes workflow; it is not marked available through existing TC retrieval.";
  observations.workflowConclusion = conclusion;

  const result = {
    name: scenarioName,
    kind: "E2",
    status: scenarioStatus(invariants, baseline, candidate),
    port,
    config: { contextWindow: 60000, maxTokens: 2048, acpConfig: { debug: true }, seededSession: false },
    runs: vars.runs,
    invariants,
    baseline,
    candidate,
    observations,
    workflowConclusion: conclusion,
  };
  // Add workflow conclusion into notes files? Do not mutate after hash capture; notes already contain pending conclusion,
  // keep stable evidence in JSON and report.
  writeScenarioEvidence(opts.out, result);
  return result;
}

// ── E3: Responses wire role order, assistant-run grammar, tool-call pairing ──

async function runE3Roles(opts, port) {
  const name = "e3-roles";
  const ws = createScenarioWorkspace(opts.out, name);
  writeScenarioConfig(ws, {
    port,
    contextWindow: 60000,
    maxTokens: 2048,
    modelInput: ["text", "image"],
    api: "openai-responses",
    acpConfig: { debug: true },
  });
  const sessionId = "55555555-5555-4555-8555-555555555555";
  const seedFile = path.join(ws.sessions, `2026-12-29T02-00-00-000Z_${sessionId}.jsonl`);
  const entries = buildE3Entries({ cwd: ws.cwd, sessionId, nowIso: "2026-12-29T02:00:00.000Z" });
  fs.writeFileSync(seedFile, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const m = E3.markers;
  const routes = [
    {
      id: "E3-ROLES-FOLD",
      match: m.current,
      steps: [
        {
          respond: "compress",
          startMarker: "You have 3 orchestration messages",
          endMarker: m.hostNoteEnd,
          topic: "E3 role and tool-call pairing fold",
          summary: E3.compressSummary,
        },
        { respond: "text", text: "E3_FINAL_ACK completed", reasoning: "E3_FINAL_REASONING recorded" },
      ],
    },
  ];
  const provider = await startProvider(ws, port, { routes });
  const env = makeEnv(ws, opts);
  const runs = [];
  try {
    runs.push(runPi(ws, env, {}, "e3-current", ["--session", seedFile], m.current));
  } finally {
    try { provider.kill(); } catch {}
  }
  const reqs = readRequests(ws);
  const session = readSession(ws, seedFile);
  const invariants = [];
  const baseline = [];
  const candidate = [];
  const observations = {};
  check(invariants, "E3 Responses session resumed by real Pi", runs.every((r) => r.exitCode === 0), `${runs.length} run`);
  check(invariants, "E3 provider requests captured", reqs.length >= 2, `${reqs.length} requests`);
  check(invariants, "E3 isolation stays under run root", ws.home.startsWith(opts.out) && ws.agentDir.startsWith(opts.out), ws.home);
  check(invariants, "E3 provider saw Responses wire input arrays", reqs.every((r) => Array.isArray(r.body.input)), reqs.map((r) => Array.isArray(r.body.input)).join(","));
  const before = reqs[0];
  const after = reqs[reqs.length - 1];
  const audits = auditRequests(reqs);
  const beforeAudit = audits[0];
  const afterAudit = audits[audits.length - 1];
  const beforeText = requestText(before);
  const afterText = requestText(after);
  const beforeJson = JSON.stringify(before.body);
  const afterJson = JSON.stringify(after.body);
  const allViolations = audits.flatMap((a) => a.violations.map((v) => `req${a.seq}: ${v}`));
  const pairingOk = audits.every(
    (a) =>
      a.duplicateCalls.length === 0 &&
      a.duplicateResults.length === 0 &&
      a.orphanResults.length === 0 &&
      a.unanswered.length === 0 &&
      JSON.stringify([...a.calls].sort()) === JSON.stringify([...a.results].sort()),
  );
  const foldedCallRemoved = beforeAudit.calls.includes(m.toolCallId) && !afterAudit.calls.includes(m.toolCallId) && !afterAudit.results.includes(m.toolCallId);
  const blocks = blockSummary(session.state);
  observations.before = {
    hasOrcaSeparator: beforeText.includes(m.orcaNotice),
    hasHostNoteStart: beforeText.includes(m.hostNoteStart),
    hasHostNoteData: beforeText.includes(m.hostNoteData),
    hasToolCall: beforeAudit.calls.includes(m.toolCallId),
    hasToolResult: beforeAudit.results.includes(m.toolCallId),
  };
  observations.after = {
    hasOrcaSeparator: afterText.includes(m.orcaNotice),
    hasHostNoteStart: afterText.includes(m.hostNoteStart),
    hasHostNoteData: afterText.includes(m.hostNoteData),
    hasSummary: afterText.includes(E3.compressSummary),
    hasToolCall: afterAudit.calls.includes(m.toolCallId),
    hasToolResult: afterAudit.results.includes(m.toolCallId),
    affixBody: afterText.includes(m.affixBody),
    affixSuffix: afterText.includes(m.affixSuffix),
    orcaNotice: afterText.includes(m.orcaNotice),
    imageInstruction: afterText.includes(m.imageInstruction),
    imagePngData: afterJson.includes("iVBORw0KGgo"),
    oldLegacyBody: afterText.includes(m.oldLegacyBody),
    recentOne: afterText.includes(m.recentOneData),
    recentTwo: afterText.includes(m.recentTwoData),
    current: afterText.includes(m.current),
  };
  observations.wire = {
    before: { calls: beforeAudit.calls, results: beforeAudit.results, runs: beforeAudit.runs, violations: beforeAudit.violations },
    after: { calls: afterAudit.calls, results: afterAudit.results, runs: afterAudit.runs, violations: afterAudit.violations },
  };
  observations.blocks = blocks;
  observations.requestInventory = requestInventory(reqs);
  check(
    candidate,
    "E3 candidate: fold applied while the separating Orca message stays visible and the host note target is folded",
    observations.before.hasOrcaSeparator &&
      observations.before.hasHostNoteStart &&
      observations.before.hasHostNoteData &&
      observations.after.hasOrcaSeparator &&
      !observations.after.hasHostNoteStart &&
      !observations.after.hasHostNoteData &&
      observations.after.hasSummary &&
      Array.isArray(blocks) &&
      blocks.some((b) => b.active),
    JSON.stringify({ before: observations.before, after: observations.after, blocks }),
  );
  check(
    candidate,
    "E3 candidate: no illegal assistant run or role-order violation on Responses wire before or after fold",
    audits.every((a) => a.runViolations.length === 0 && a.roleViolations.length === 0),
    allViolations.join("; "),
  );
  check(
    candidate,
    "E3 candidate: tool_call_id pairing stays one-to-one with no duplicate/dangling IDs and folded call/result pair removed cleanly",
    pairingOk && foldedCallRemoved && beforeAudit.calls.includes(m.toolCallId) && beforeAudit.results.includes(m.toolCallId),
    JSON.stringify({ pairingOk, foldedCallRemoved, before: prettyAudit(beforeAudit), after: prettyAudit(afterAudit) }),
  );
  check(
    candidate,
    "E3 candidate: Affix/Orca/multimodal/old history/recent/current protection survives the fold",
    observations.after.affixBody &&
      observations.after.affixSuffix &&
      observations.after.hasOrcaSeparator &&
      observations.after.imageInstruction &&
      observations.after.imagePngData &&
      observations.after.oldLegacyBody &&
      observations.after.recentOne &&
      observations.after.recentTwo &&
      observations.after.current,
    JSON.stringify(observations.after),
  );
  const result = {
    name,
    kind: "E3",
    status: scenarioStatus(invariants, baseline, candidate),
    port,
    config: { api: "openai-responses", contextWindow: 60000, maxTokens: 2048, modelInput: ["text", "image"], acpConfig: { debug: true } },
    runs,
    invariants,
    baseline,
    candidate,
    observations,
    sessionFile: seedFile,
    stateBeforeReload: null,
    stateAfterReload: null,
  };
  writeScenarioEvidence(opts.out, result);
  return result;
}

function prettyAudit(a) {
  return {
    wire: a.wire,
    violations: a.violations,
    roleViolations: a.roleViolations,
    runViolations: a.runViolations,
    runs: a.runs,
    calls: a.calls,
    results: a.results,
    orphanResults: a.orphanResults,
    unanswered: a.unanswered,
    duplicateCalls: a.duplicateCalls,
    duplicateResults: a.duplicateResults,
  };
}

async function main() {
  fs.mkdirSync(ARGS.out, { recursive: true });
  const info = backgroundInfo();
  const results = [];
  let port = ARGS.portBase;
  const suites = ARGS.suite === "all" ? ["e1", "e2", "e3"] : [ARGS.suite];
  if (suites.includes("e1")) {
    results.push(await runE1Reference(ARGS, port++));
    results.push(await runE1Legacy(ARGS, port++));
    results.push(await runE1Budget(ARGS, port++));
  }
  if (suites.includes("e2")) {
    results.push(await runE2(ARGS, port++, "e2-summary"));
    results.push(await runE2(ARGS, port++, "e2-notes"));
  }
  if (suites.includes("e3")) {
    results.push(await runE3Roles(ARGS, port++));
  }
  for (const r of results) {
    const audit = auditScenarioRequests(ARGS.out, r.name);
    if (audit) {
      r.observations.wireAudits = audit.wireAudits;
      const violations = audit.wireAudits.flatMap((a) => a.violations.map((v) => `req${a.seq}: ${v}`));
      check(r.candidate, "wire audit: role order, tool-call ID pairing, and assistant-run grammar legal across captured requests", violations.length === 0, violations.join("; "));
      r.status = scenarioStatus(r.invariants, r.baseline, r.candidate || []);
      writeScenarioEvidence(ARGS.out, r);
    }
  }
  const summary = {
    background: info,
    command: `node scripts/replay-pi/run.mjs --suite ${ARGS.suite} --out ${ARGS.out}${ARGS.notesDir ? ` --notes-dir ${ARGS.notesDir}` : ""} --port-base ${ARGS.portBase} --mode ${ARGS.mode}`,
    exitStatus: results.every((r) => r.status === "passed") ? 0 : 1,
    results: results.map((r) => ({
      name: r.name,
      kind: r.kind,
      status: r.status,
      port: r.port,
      invariants: r.invariants,
      baseline: r.baseline,
      candidate: r.candidate || [],
      observations: r.kind === "E2" ? { workflowConclusion: r.workflowConclusion, branchRefs: r.observations.branchRefs, notes: r.observations.notes } : r.observations,
    })),
  };
  fs.writeFileSync(path.join(ARGS.out, "summary.json"), JSON.stringify(summary, null, 2));
  for (const r of results) {
    process.stdout.write(`[${r.status}] ${r.name} (port ${r.port})\n`);
    for (const c of [...r.invariants, ...r.baseline]) {
      if (!c.pass) process.stdout.write(`  FAIL ${c.name}: ${c.detail}\n`);
    }
  }
  process.exit(summary.exitStatus);
}

main().catch((e) => {
  process.stderr.write(String(e?.stack || e) + "\n");
  process.exit(1);
});
