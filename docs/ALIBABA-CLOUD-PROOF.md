# Proof of Alibaba Cloud usage

**Code file (the required link):** [`src/qwen.js`](../src/qwen.js) — PatchPilot's model client. Every reasoning step in the pipeline calls **DashScope International** (`https://dashscope-intl.aliyuncs.com/compatible-mode/v1`), Alibaba Cloud's model-serving infrastructure, using Qwen Cloud API keys:

- `qwen-plus` — remediation planning (`src/planner.js` → `buildPlan`)
- `qwen-flash` — human-readable approval briefs (`src/planner.js` → `explainAction`)

**Where it's invoked in the pipeline:** `src/run.js` `PLAN` phase (planning) and `EXECUTE` phase (gate briefs). Without the Qwen call the pipeline cannot produce a plan — the model is load-bearing, not decorative.

**Runtime accounting:** every completed run's report includes `qwen_usage` (calls, prompt/completion tokens, per-model counts), visible in the cockpit KPI bar and in the signed `verified` receipt in `.patchpilot/receipts.jsonl`.

**Recording:** the separate proof recording shows a live run: the Qwen Cloud console (account + API-key page) → a `PLAN` phase network call to `dashscope-intl.aliyuncs.com` → the resulting plan appearing in the cockpit → the `qwen_usage` token counts in the final report matching the Qwen Cloud usage dashboard.

Example receipt (real run `f8a77da1`, 2026-07-03, verbatim from `.patchpilot/receipts.jsonl`):

```json
{"type":"verified","payload":{"run":"f8a77da1","vulns_before":32,"vulns_after":9,"fixed":23,
 "batches_applied":4,"batches_rejected":1,"batches_failed":0,
 "manual_minutes_saved_estimate":175,
 "qwen_usage":{"calls":3,"prompt_tokens":13002,"completion_tokens":2484,
   "by_model":{"qwen-plus":1,"qwen-flash":2}}}}
```
