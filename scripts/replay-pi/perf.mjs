// E4 performance fixture for issue #9398 (scoped integrity gate).
//
// Fixed input: a deterministic long Pi session (cycles x 10 messages mirroring
// the #3406/#5337 turn-shape family: user pairs, reasoning, tool-call,
// tool-result, assistant filler). A single new user prompt runs one real-Pi
// turn with the plugin loaded via `-e <root>`, backed by the controlled replay
// provider.
//
// Measurement contract:
//   - end-to-end: wall time of the `pi -p --mode json` process (spawn->exit).
//   - integrity check time: sum of wall time inside computeIntegrityWithdrawals
//     (and, on a build that has it, computeIntegrityWithdrawalsScoped), sampled
//     by a timing wrapper injected identically into each root's *copied*
//     dist/index.js in the run workspace (source/dist in the checkouts are
//     untouched). The wrapper reports {integrityMs, integrityCalls} at exit via
//     PERF_TIMING_OUT.
//   - request structure: SHA-256 of the provider-captured request body per run;
//     baseline and candidate runs must be byte-identical.
//
// Runs warmup (one per side), then `pairs` alternating baseline/candidate
// pairs (even pairs B->C, odd pairs C->B) in fresh isolated workspaces, all on
// one fixed port. Prints/writes raw values and medians plus threshold checks.
//
// Usage:
//   node scripts/replay-pi/perf.mjs \
//     --baseline-src <path> --candidate-src <path> --out <dir> [--pairs 10]

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER = path.join(__dirname, "provider.cjs");
const PI_BIN = process.env.PI_BIN || "pi";
const NODE = process.execPath;
const CYCLES = 1200;
const SESSION_ID = "77777777-7777-4777-8777-777777777777";
const FIXED_NOW = "2026-12-29T00:00:00.000Z";
const PROMPT = "E4_PERF_PROMPT final turn for integrity cost comparison";

function parseArgs(argv) {
  const args = { pairs: 10, port: 19740 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const value = argv[++i];
    if (key === "pairs" || key === "port") args[key] = Number(value);
    else args[key] = value;
  }
  for (const required of ["baseline-src", "candidate-src", "out"]) {
    if (!args[required]) throw new Error(`missing --${required}`);
  }
  args["baseline-src"] = path.resolve(args["baseline-src"]);
  args["candidate-src"] = path.resolve(args["candidate-src"]);
  args.out = path.resolve(args.out);
  return args;
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSessionEntries(cycles) {
  const cwd = "/tmp";
  const t0 = Date.parse(FIXED_NOW);
  let ts = t0;
  let seq = 0;
  let parent = null;
  const entries = [];
  const add = (type, id, payload) => {
    const entry = {
      type,
      id,
      parentId: parent,
      timestamp: new Date((ts += 1000)).toISOString(),
      ...payload,
    };
    entries.push(entry);
    parent = id;
    return entry;
  };
  const nid = () => `m${String(++seq).padStart(8, "0")}`;
  const usage = () => ({
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  const header = {
    type: "session",
    version: 3,
    id: SESSION_ID,
    timestamp: new Date(t0).toISOString(),
    cwd,
  };
  add("model_change", "mc000001", { provider: "fake", modelId: "fake-model" });
  add("thinking_level_change", "tl000001", { thinkingLevel: "off" });
  for (let c = 0; c < cycles; c++) {
    for (let slot = 0; slot < 10; slot++) {
      const i = c * 10 + slot;
      const id = nid();
      const timestamp = (ts += 500);
      let message;
      if (slot === 0 || slot === 1) {
        message = {
          role: "user",
          content: [
            {
              type: "text",
              text: `cycle ${c} user ${slot} ` + "u".repeat(750),
            },
          ],
          timestamp,
        };
      } else if (slot === 2) {
        message = {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "r".repeat(500), thinkingSignature: "" },
            { type: "text", text: "" },
          ],
          api: "openai-completions",
          provider: "fake",
          model: "fake-model",
          usage: usage(),
          stopReason: "stop",
          timestamp,
        };
      } else if (slot === 3) {
        message = {
          role: "assistant",
          content: [
            { type: "text", text: "call " + "c".repeat(300) },
            { type: "toolCall", id: `call_${i}`, name: "read", arguments: { path: "x" } },
          ],
          api: "openai-completions",
          provider: "fake",
          model: "fake-model",
          usage: usage(),
          stopReason: "toolUse",
          timestamp,
        };
      } else if (slot === 4) {
        message = {
          role: "toolResult",
          toolCallId: `call_${i - 1}`,
          toolName: "read",
          content: [{ type: "text", text: "x".repeat(1200) }],
          isError: false,
          timestamp,
        };
      } else {
        message = {
          role: "assistant",
          content: [{ type: "text", text: "a".repeat(700) }],
          api: "openai-completions",
          provider: "fake",
          model: "fake-model",
          usage: usage(),
          stopReason: "stop",
          timestamp,
        };
      }
      add("message", id, { message });
    }
  }
  return [header, ...entries];
}

function prepareRoot(srcRoot, destRoot, outDir) {
  fs.rmSync(destRoot, { recursive: true, force: true });
  fs.mkdirSync(destRoot, { recursive: true });
  for (const name of ["package.json", "lean", "dist"]) {
    const src = path.join(srcRoot, name);
    if (!fs.existsSync(src)) throw new Error(`missing ${src}`);
    fs.cpSync(src, path.join(destRoot, name), { recursive: true });
  }
  const nodeModules = path.join(srcRoot, "node_modules");
  if (fs.existsSync(nodeModules)) {
    fs.symlinkSync(nodeModules, path.join(destRoot, "node_modules"));
  }
  instrumentDist(path.join(destRoot, "dist", "index.js"));
  return destRoot;
}

function instrumentDist(distPath) {
  let src = fs.readFileSync(distPath, "utf8");
  const impls = ["computeIntegrityWithdrawals"];
  if (src.includes("function computeIntegrityWithdrawalsScoped(")) {
    impls.push("computeIntegrityWithdrawalsScoped");
  }
  for (const name of impls) {
    if (!src.includes(`function ${name}(`)) {
      throw new Error(`instrumentation target not found: ${name}`);
    }
    src = src.replace(`function ${name}(`, `function __raw_${name}(`);
    src += `\nfunction ${name}(...__a){const __t0=performance.now();try{return __raw_${name}(...__a);}finally{globalThis.__perfIntegrityMs=(globalThis.__perfIntegrityMs||0)+(performance.now()-__t0);globalThis.__perfIntegrityCalls=(globalThis.__perfIntegrityCalls||0)+1;}}\n`;
  }
  src += `\nimport { writeFileSync as __perfWriteTiming } from "node:fs";\nprocess.on("exit",()=>{const p=process.env.PERF_TIMING_OUT;if(p)__perfWriteTiming(p,JSON.stringify({integrityMs:globalThis.__perfIntegrityMs||0,integrityCalls:globalThis.__perfIntegrityCalls||0}));});\n`;
  fs.writeFileSync(distPath, src);
}

function writeFixture(outDir) {
  const fixtureDir = path.join(outDir, "fixture");
  fs.mkdirSync(path.join(fixtureDir, "cwd"), { recursive: true });
  const entries = buildSessionEntries(CYCLES);
  const file = path.join(fixtureDir, "session.jsonl");
  const raw = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(file, raw);
  return {
    file,
    entries: entries.length,
    chars: raw.length,
    sha256: sha256(raw),
  };
}

async function waitHealth(port, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error("provider exited early");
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
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`provider did not become healthy on port ${port}`);
}

async function startProvider(ws, port) {
  const scriptPath = path.join(ws.providerOut, "script.json");
  fs.writeFileSync(
    scriptPath,
    JSON.stringify({
      routes: [
        {
          id: "E4-PERF",
          match: "*",
          steps: [{ respond: "text", text: "E4_PERF_REPLY ok" }],
        },
      ],
    }),
  );
  const logPath = path.join(ws.providerOut, "provider.log");
  fs.writeFileSync(logPath, "");
  const logFd = fs.openSync(logPath, "a");
  const child = spawn(NODE, [PROVIDER], {
    cwd: ws.cwd,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      REPLAY_SCRIPT: scriptPath,
      REPLAY_OUT: ws.providerOut,
    },
    stdio: ["ignore", logFd, logFd],
  });
  await waitHealth(port, child);
  return child;
}

function writeConfig(ws, port) {
  const models = {
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${port}`,
        api: "openai-completions",
        apiKey: "fake",
        models: [
          {
            id: "fake-model",
            name: "Controlled Replay Model",
            input: ["text"],
            contextWindow: 2000000,
            maxTokens: 2048,
            compat: { supportsStrictTools: false },
          },
        ],
      },
    },
  };
  fs.writeFileSync(path.join(ws.agentDir, "models.json"), JSON.stringify(models, null, 2));
  fs.writeFileSync(path.join(ws.home, ".pi", "acp.json"), JSON.stringify({ debug: false }, null, 2));
  fs.writeFileSync(path.join(ws.agentDir, "settings.json"), JSON.stringify({}, null, 2));
}

function createRunWorkspace(outDir, runId) {
  const rawDir = path.join(outDir, "raw", runId);
  const ws = {
    rawDir,
    home: path.join(rawDir, "home"),
    agentDir: path.join(rawDir, "agent"),
    sessions: path.join(rawDir, "sessions"),
    providerOut: path.join(rawDir, "provider"),
    piOutDir: path.join(rawDir, "pi"),
    cwd: path.join(rawDir, "cwd"),
  };
  for (const d of [
    ws.home,
    path.join(ws.home, ".pi"),
    ws.agentDir,
    ws.sessions,
    path.join(ws.providerOut, "requests"),
    path.join(ws.providerOut, "responses"),
    ws.piOutDir,
    ws.cwd,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return ws;
}

async function runOne({ outDir, fixtureFile, rootDir, side, runId, port, warmup }) {
  const ws = createRunWorkspace(outDir, runId);
  writeConfig(ws, port);
  const sessionFile = path.join(ws.sessions, `${SESSION_ID}.jsonl`);
  fs.copyFileSync(fixtureFile, sessionFile);
  const timingOut = path.join(ws.rawDir, "integrity-timing.json");
  const env = {
    ...process.env,
    HOME: ws.home,
    USERPROFILE: ws.home,
    PI_CODING_AGENT_DIR: ws.agentDir,
    PI_CODING_AGENT_SESSION_DIR: ws.sessions,
    ACP_LOG_FILE: path.join(ws.rawDir, "acp.log"),
    PERF_TIMING_OUT: timingOut,
    PI_OFFLINE: "1",
    NO_COLOR: "1",
  };
  for (const k of [
    "BILLION_CONTEXT_PROXY",
    "BILLION_CONTEXT_NATIVE",
    "ACP_MODEL_CONTEXT_LIMIT",
    "ORCA_AGENT_SESSION_ID",
    "ORCA_AGENT_SESSION_SPAWN_TOKEN",
  ]) {
    delete env[k];
  }
  const provider = await startProvider(ws, port);
  const stdoutPath = path.join(ws.piOutDir, "stdout.jsonl");
  const stderrPath = path.join(ws.piOutDir, "stderr.log");
  const outFd = fs.openSync(stdoutPath, "w");
  const errFd = fs.openSync(stderrPath, "w");
  const args = [
    "-p",
    "--mode",
    "json",
    "--provider",
    "fake",
    "--model",
    "fake/fake-model",
    "--api-key",
    "fake",
    "-ne",
    "-e",
    rootDir,
    "--session-dir",
    ws.sessions,
    "--session",
    sessionFile,
    PROMPT,
  ];
  const started = Date.now();
  let r;
  try {
    r = spawnSync(PI_BIN, args, {
      cwd: ws.cwd,
      env,
      stdio: ["ignore", outFd, errFd],
      timeout: 180000,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    try {
      provider.kill();
    } catch {}
  }
  const wallMs = Date.now() - started;
  const requestFiles = fs
    .readdirSync(path.join(ws.providerOut, "requests"))
    .filter((f) => f.endsWith(".json"))
    .sort();
  const requestBodies = requestFiles.map((f) =>
    fs.readFileSync(path.join(ws.providerOut, "requests", f)),
  );
  const request = requestBodies.length > 0 ? requestBodies[requestBodies.length - 1] : Buffer.alloc(0);
  let parsedRequest = {};
  try {
    parsedRequest = JSON.parse(request.toString("utf8"));
  } catch {}
  const timing = fs.existsSync(timingOut)
    ? JSON.parse(fs.readFileSync(timingOut, "utf8"))
    : { integrityMs: null, integrityCalls: null };
  const stderr = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
  return {
    runId,
    side,
    warmup,
    exitCode: r.status,
    signal: r.signal,
    error: r.error ? String(r.error) : null,
    wallMs,
    integrityMs: timing.integrityMs,
    integrityCalls: timing.integrityCalls,
    requests: requestBodies.length,
    requestBytes: request.length,
    requestSha256: sha256(request),
    requestItems: Array.isArray(parsedRequest.messages)
      ? parsedRequest.messages.length
      : Array.isArray(parsedRequest.input)
        ? parsedRequest.input.length
        : null,
    requestPromptPresent: request.toString("utf8").includes(PROMPT),
    stdoutPath,
    stderrPath,
    stderrHead: stderr.slice(0, 1000),
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return null;
  return n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.out, { recursive: true });
  const fixture = writeFixture(opts.out);
  const roots = {
    baseline: prepareRoot(
      opts["baseline-src"],
      path.join(opts.out, "roots", "baseline"),
      opts.out,
    ),
    candidate: prepareRoot(
      opts["candidate-src"],
      path.join(opts.out, "roots", "candidate"),
      opts.out,
    ),
  };
  const piVersion = spawnSync(PI_BIN, ["--version"], { encoding: "utf8" }).stdout.trim();
  const nodeVersion = process.version;
  const runs = [];
  // Warm up both sides before measured pairs.
  for (const side of ["baseline", "candidate"]) {
    runs.push(
      await runOne({
        outDir: opts.out,
        fixtureFile: fixture.file,
        rootDir: roots[side],
        side,
        runId: `warmup-${side}`,
        port: opts.port,
        warmup: true,
      }),
    );
  }
  for (let pair = 0; pair < opts.pairs; pair++) {
    const order = pair % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"];
    for (let k = 0; k < order.length; k++) {
      const side = order[k];
      runs.push(
        await runOne({
          outDir: opts.out,
          fixtureFile: fixture.file,
          rootDir: roots[side],
          side,
          runId: `pair-${String(pair + 1).padStart(2, "0")}-${k + 1}-${side}`,
          port: opts.port,
          warmup: false,
        }),
      );
    }
  }
  const measured = runs.filter((r) => !r.warmup);
  const baseline = measured.filter((r) => r.side === "baseline");
  const candidate = measured.filter((r) => r.side === "candidate");
  const integrityMedian = {
    baseline: median(baseline.map((r) => r.integrityMs)),
    candidate: median(candidate.map((r) => r.integrityMs)),
  };
  const wallMedian = {
    baseline: median(baseline.map((r) => r.wallMs)),
    candidate: median(candidate.map((r) => r.wallMs)),
  };
  const integrityChangePct =
    ((integrityMedian.candidate - integrityMedian.baseline) / integrityMedian.baseline) * 100;
  const wallChangePct =
    ((wallMedian.candidate - wallMedian.baseline) / wallMedian.baseline) * 100;
  const shas = new Set(measured.map((r) => r.requestSha256));
  const failures = [];
  if (!runs.every((r) => r.exitCode === 0)) failures.push("nonzero exit");
  if (!runs.every((r) => r.requests === 1 && r.requestPromptPresent)) failures.push("request count/prompt");
  if (shas.size !== 1) failures.push(`request body differs (${shas.size} hashes)`);
  if (!(integrityChangePct <= -10)) failures.push("integrity median decrease <10%");
  if (!(wallChangePct <= 5)) failures.push("end-to-end median increase >5%");
  const result = {
    fixture: {
      cycles: CYCLES,
      entries: fixture.entries,
      chars: fixture.chars,
      sha256: fixture.sha256,
      prompt: PROMPT,
    },
    environment: {
      piVersion,
      nodeVersion,
      port: opts.port,
      baselineSrc: opts["baseline-src"],
      candidateSrc: opts["candidate-src"],
      config: { contextWindow: 2000000, maxTokens: 2048, api: "openai-completions", acpDebug: false },
    },
    pairs: opts.pairs,
    order: measured.map((r) => `${r.runId}:${r.side}`),
    runs,
    medians: { integrityMs: integrityMedian, wallMs: wallMedian },
    changesPct: { integrity: integrityChangePct, wall: wallChangePct },
    requestSha256: [...shas],
    pass: failures.length === 0,
    failures,
  };
  const resultPath = path.join(opts.out, "e4-result.json");
  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));
  console.log(
    JSON.stringify(
      {
        resultPath,
        pass: result.pass,
        failures,
        medians: result.medians,
        changesPct: result.changesPct,
        requestSha256: result.requestSha256,
      },
      null,
      2,
    ),
  );
  if (!result.pass) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
