# PatchPilot 🛠 — CVE-remediation autopilot on Qwen Cloud

**Track 4: Autopilot Agent** — Global AI Hackathon Series with Qwen Cloud.

PatchPilot automates a real, universally-hated business workflow end-to-end: **keeping a production service's dependencies patched against CVEs** — the job engineers postpone until an auditor or an incident forces it.

Point it at a repo and it: scans installed versions against **OSV.dev** → has **Qwen reason over the ambiguous parts** (CVE prose, changelogs, semver drift, breaking-change likelihood) → produces a risk-batched remediation plan → **proves every batch in a sandboxed copy of your repo with your own test suite** → auto-applies safe security patches → **stops at a human-in-the-loop gate for anything risky** (majors ALWAYS gate, by policy, independent of the model) → re-scans to verify the vulnerabilities are actually gone → emits a **hash-chained, HMAC-signed audit receipt for every action** that a compliance reviewer can verify offline.

> Dependabot opens PRs. PatchPilot ships **decisions**: tested, explained, gated, receipted.

## Real run, real numbers (not a mock)

Against the included deliberately-stale `test-target/` (lodash 4.17.20, axios 0.21.0, node-fetch 2.6.6…):

| | |
|---|---|
| Vulnerabilities found (OSV.dev, live) | **32** |
| Fixed after one run | **23** (every remaining one traceable to the single human-rejected batch) |
| Remediation batches planned by Qwen | 5 (3 auto-approved safe patches, 2 human-gated) |
| Human decisions | **approved** axios 0.21→1.15.2 (security-critical major), **rejected** node-fetch v2→v3 (ESM breaking change) |
| Residual risk | 9 vulns — all in node-fetch, exactly the upgrade the human rejected; honestly reported, never silently applied |
| Target test suite after apply | ✅ passing |
| Audit receipts emitted | 23, chain integrity **VERIFIED** |
| Qwen usage (accounted per run) | 3 calls, 15,486 tokens (qwen-plus ×1, qwen-flash ×2) |
| Est. manual minutes saved | ~175 |

## Why this hits the track's mandate

- **Ambiguous inputs**: CVE advisories and changelogs are prose; Qwen (qwen-plus) turns them into a machine-executable, risk-ranked plan and writes the approval briefs an engineer actually reads.
- **External tools**: OSV.dev vulnerability DB, npm registry, git, sandboxed `npm install`/`npm test`.
- **Human-in-the-loop checkpoints**: gates are first-class pipeline states — the run *pauses*, exposes Qwen-written briefs, and resumes on decision. A hard guardrail (majors always gate) binds the model.
- **Production-readiness over toy demos**: checkpointed resumable state machine (crash mid-run, resume exactly where it stopped), retry-with-backoff on the model API, sandbox isolation, tamper-evident audit log, zero runtime dependencies.

## Architecture

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the diagram.

```
repo ──► SCAN (OSV.dev + npm registry)
           │ findings + version drift
           ▼
        PLAN (Qwen on Alibaba Cloud: qwen-plus reasons, qwen-flash briefs)
           │ risk-batched plan, auto/gate per action
           ▼
        EXECUTE ── per batch ──► sandbox copy ► npm install ► npm test
           │                        pass │  fail ► batch FAILED (never applied)
           │  safe batch ► AUTO_APPLY    ▼
           │  risky batch ► 🔒 GATE (human approves/rejects w/ Qwen brief)
           ▼
        VERIFY (re-scan: vulns actually gone?) ──► signed report
           every step ► hash-chained HMAC receipt (.patchpilot/receipts.jsonl)
```

## Qwen Cloud / Alibaba Cloud proof

Every reasoning step calls **DashScope International** (`dashscope-intl.aliyuncs.com`) — Alibaba Cloud's model serving — from [`src/qwen.js`](src/qwen.js). Model routing: `qwen-plus` for remediation planning, `qwen-flash` for approval briefs. Usage (tokens per model) is accounted per run and shown in the cockpit. See [`docs/ALIBABA-CLOUD-PROOF.md`](docs/ALIBABA-CLOUD-PROOF.md).

## MCP-native

PatchPilot is also an **MCP server** ([`src/mcp-server.js`](src/mcp-server.js)) — any MCP-capable agent (Claude, Qwen-Agent, Cline…) can drive the whole pipeline as native tools:

`patchpilot_scan` · `patchpilot_run` · `patchpilot_pending_gates` · `patchpilot_decide` · `patchpilot_receipts`

```json
{ "mcpServers": { "patchpilot": { "command": "node", "args": ["src/mcp-server.js"] } } }
```

The `patchpilot_decide` tool is deliberately documented as *relaying a human decision* — the agent can operate everything **except** the approval itself. That's the point.

## Run it

```bash
# needs Node >= 20 and a Qwen Cloud API key
export QWEN_API_KEY=sk-...
npm test                      # 9 offline unit tests, no network
node src/server.js            # cockpit on http://localhost:8801
# open the cockpit, press ▶ Run autopilot, approve/reject gates live
npm run verify-receipts       # offline audit-chain verification
```

## Repo tour

| Path | What |
|---|---|
| `src/qwen.js` | Qwen Cloud client (Alibaba Cloud proof lives here) |
| `src/scanner.js` | OSV.dev + npm registry scanner |
| `src/planner.js` | Qwen remediation planner + policy guardrails |
| `src/executor.js` | Sandboxed apply-and-test |
| `src/run.js` | Checkpointed resumable state machine + HITL gates |
| `src/receipts.js` | Hash-chained signed audit receipts |
| `src/server.js` + `src/cockpit.html` | SSE cockpit (live judge-facing UI) |
| `src/mcp-server.js` | MCP stdio server |
| `test-target/` | Deliberately vulnerable demo service |
| `scripts/test.js` | Offline unit tests (9) |

## Honest provenance

All code in this repo was written fresh for this hackathon (July 2026). The *patterns* — sandbox-verified deploys, signed attestation trails, SSE cockpits — are our own internal know-how from prior projects, re-authored here for this submission.

MIT © 2026
