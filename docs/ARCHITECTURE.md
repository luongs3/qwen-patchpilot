# PatchPilot — Architecture

```
                              ┌─────────────────────────────────────────┐
                              │        ALIBABA CLOUD / QWEN CLOUD       │
                              │   DashScope Intl (compatible-mode/v1)   │
                              │  ┌───────────┐        ┌─────────────┐   │
                              │  │ qwen-plus │        │  qwen-flash │   │
                              │  │ (planner) │        │  (briefs)   │   │
                              │  └─────▲─────┘        └──────▲──────┘   │
                              └────────┼──────────────────────┼─────────┘
                                       │ risk-batched plan    │ approval briefs
┌──────────────┐  deps+versions ┌──────┴──────────────────────┴───────┐
│  target repo │───────────────►│        PatchPilot state machine     │
│ package.json │                │  SCAN → PLAN → EXECUTE → VERIFY     │
│  lockfile    │                │  (checkpointed → .patchpilot/run.json│
└──────▲───────┘                │   crash-safe, resumable)            │
       │ APPLY (approved only)  └──┬──────────┬──────────┬────────────┘
       │                           │          │          │
       │              ┌────────────▼──┐  ┌────▼─────┐ ┌──▼───────────────┐
       │              │  OSV.dev API  │  │ sandbox  │ │ receipt chain    │
       │              │  npm registry │  │ tmp copy │ │ SHA-256 linked + │
       │              │ (vuln truth)  │  │ install+ │ │ HMAC signed      │
       │              └───────────────┘  │ npm test │ │ (offline verify) │
       │                                 └────┬─────┘ └──▲───────────────┘
       │                                 pass │          │ every action
       │      ┌───────────────────────────────▼──────────┴──┐
       └──────┤   🔒 HUMAN GATE (majors always; model can    │
              │   flag more) — approve/reject w/ Qwen brief │
              └──────────────▲───────────────▲──────────────┘
                             │               │
                   ┌─────────┴────┐   ┌──────┴────────┐
                   │ SSE cockpit  │   │  MCP server   │
                   │ (browser UI) │   │ (agent tools) │
                   └──────────────┘   └───────────────┘
```

## Flow

1. **SCAN** — read `package.json` (+ lockfile-resolved versions), query OSV.dev batch API for known vulnerabilities against the *installed* versions, and the npm registry for latest releases. Pure ground truth, no LLM.
2. **PLAN** — `qwen-plus` receives findings + version drift and returns a risk-batched remediation plan (JSON mode): batch rationale, per-action risk, breaking-change likelihood, auto vs gate. A **code-level policy guardrail** overrides the model: major version bumps always gate.
3. **EXECUTE** — per batch: copy the repo to a temp sandbox (no `node_modules`/`.git`), `npm install` the pinned upgrades, run the repo's own test suite. Fail → batch marked FAILED, never touches the real tree. Pass → auto-apply (safe) or open a human gate (risky) with `qwen-flash`-written approval briefs.
4. **PAUSED_FOR_HUMAN** — a first-class state. The run persists and resumes on decision (cockpit button or MCP `patchpilot_decide`).
5. **VERIFY** — re-scan the repo after application: the report states vulnerabilities *actually* eliminated, not assumed. Signed final report receipt.

## Trust model

- The **model plans, the sandbox proves, the human approves, the chain remembers.**
- Receipts: each entry hashes its body + the previous entry's hash (tamper-evident ordering), then HMAC-signs the hash (authenticity). `npm run verify-receipts` re-validates offline.
- The MCP surface exposes everything *except* autonomous approval — `patchpilot_decide` is documented as relaying a human decision.

## Production-readiness details

- Resumable: every transition persisted to `.patchpilot/run.json`; kill the process mid-run and re-run — it continues from the same phase, same batches.
- Qwen client: 3× retry with backoff, 429/5xx-aware, fatal-error short-circuit, JSON repair for fenced output, per-model token accounting.
- SSE cockpit replays current state + a bounded event tail to late-joining clients (a viewer connecting mid-run sees a populated dashboard, not a blank page).
- Zero runtime npm dependencies — `node:` stdlib only.
