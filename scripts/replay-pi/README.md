# Real Pi replay harness

Reusable baseline/candidate replay entry for the TC paste-budget work. It runs the real `pi` executable loaded with this worktree's published facade (`-e <worktree>` -> `package.json` `pi.extensions` -> `lean/index.ts` -> `dist/index.js`) against a controlled local OpenAI-compatible provider. It does not use `scripts/e2e/e2e-extension.js` and does not zero `preserveRecentMessages`, `preserveRecentTokens`, or `preserveLastUserMessage`.

## Command

```bash
node scripts/replay-pi/run.mjs \
  --suite all \
  --out <raw output root> \
  --notes-dir <optional E2 notes directory> \
  --port-base 18500 \
  --mode baseline
```

- `--suite e1|e2|all`: E1 baseline (reference/malformed/budget/multimodal/Affix/Orca/old history) or E2 fork/two-fold/reload/notes.
- `--out`: raw evidence root. Put raw logs, sessions, and request bodies under `.tmp/` (not committed).
- `--notes-dir`: writes one Markdown notes file per E2 replay session and branch.
- `--port-base`: starting local port; each scenario increments it.
- `--mode baseline|candidate|observe`: informational mode for comparisons; observations are always written.

Requires the candidate worktree dependencies (`kernel/dist/index.js` is imported for TC token estimates) and a real `pi` binary on `PATH` or via `PI_BIN=/path/to/pi`.

## Isolation

Every scenario creates a fresh `raw/<scenario>/` sandbox and sets explicit `HOME`, `USERPROFILE`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `ACP_LOG_FILE`, a private working directory, and a dedicated loopback port. It never reads or writes the production `~/.pi` session/config paths. The provider records every request body verbatim under `raw/<scenario>/provider/requests/NNNN.json`, and responses/route steps under `provider/responses/`. Pi stdout/stderr, session JSONL, `.acp.json` compression sidecar state, prompts, and per-command records stay in the same raw root.

## Evidence

- `raw/<scenario>/provider/requests/*.json`: full model request bodies (system, tools, messages, tags).
- `raw/<scenario>/provider/responses/*.json`: scripted provider response for each request.
- `raw/<scenario>/sessions/*.jsonl` and `*.jsonl.acp.json`: Pi session transcript and TC block state.
- `evidence/<scenario>.json` and `summary.json`: compact yields, invariant/baseline checks, tool results, token estimates, refs/entry ids, and raw file paths.

## E2 notes workflow boundary

The harness writes external explicit notes Markdown per replay session and branch. S1 baseline observes that summary-carried rejection fields can be recovered through `search_context`/`decompress` after two folds and reload, while the external notes file is stable but is not indexed by existing `search_context` (queries for note-only ids return no matches). That gap is recorded as an independent persistence requirement instead of being reported as available.
