// PatchPilot's resumable state machine. Every run is a checkpointed pipeline:
//   SCAN → PLAN → (per batch) SANDBOX_TEST → GATE? → APPLY → VERIFY → DONE
// State is persisted to disk after every transition, so a crashed or
// interrupted run resumes exactly where it stopped. Human-in-the-loop
// approvals are first-class states, not an afterthought.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readManifest, scanVulns, latestVersions } from './scanner.js';
import { buildPlan, explainAction } from './planner.js';
import { makeSandbox, destroySandbox, applyAndTest, applyToRepo } from './executor.js';
import { ReceiptChain } from './receipts.js';
import { usage } from './qwen.js';

export class Run {
  constructor(repoDir, stateDir = null, emit = () => {}) {
    this.repoDir = repoDir;
    this.stateDir = stateDir || join(repoDir, '.patchpilot');
    this.stateFile = join(this.stateDir, 'run.json');
    this.emit = emit; // (event, data) → SSE/console sink
    mkdirSync(this.stateDir, { recursive: true });
    this.receipts = new ReceiptChain(join(this.stateDir, 'receipts.jsonl'));
    this.state = existsSync(this.stateFile)
      ? JSON.parse(readFileSync(this.stateFile, 'utf8'))
      : {
          id: randomUUID().slice(0, 8),
          phase: 'SCAN',
          startedAt: new Date().toISOString(),
          deps: null,
          vulns: null,
          latest: null,
          plan: null,
          batches: [],
          manualMinutesSaved: 0,
          qwenUsage: { calls: 0, prompt_tokens: 0, completion_tokens: 0, by_model: {} },
        };
    this._usageBase = usage(); // per-process baseline for delta accounting
  }

  // Usage is tracked per-process in qwen.js; persist deltas into run state so
  // token accounting survives pause/resume across processes.
  accumulateUsage() {
    const u = usage();
    const b = this._usageBase;
    const s = (this.state.qwenUsage ||= { calls: 0, prompt_tokens: 0, completion_tokens: 0, by_model: {} });
    s.calls += u.calls - b.calls;
    s.prompt_tokens += u.prompt_tokens - b.prompt_tokens;
    s.completion_tokens += u.completion_tokens - b.completion_tokens;
    for (const [m, n] of Object.entries(u.by_model))
      s.by_model[m] = (s.by_model[m] || 0) + n - (b.by_model[m] || 0);
    this._usageBase = u;
  }

  save() {
    this.accumulateUsage();
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  transition(phase, extra = {}) {
    this.state.phase = phase;
    Object.assign(this.state, extra);
    this.save();
    const receipt = this.receipts.emit('phase', { phase, run: this.state.id, ...summarize(extra) });
    this.emit('phase', { phase, receipt: receipt.hash.slice(0, 12) });
  }

  /** Advance the pipeline as far as possible without human input. */
  async step() {
    switch (this.state.phase) {
      case 'SCAN': {
        this.emit('log', { msg: `Scanning ${this.repoDir}` });
        const deps = readManifest(this.repoDir);
        const [vulns, latest] = await Promise.all([scanVulns(deps), latestVersions(deps)]);
        this.transition('PLAN', { deps, vulns, latest });
        this.emit('scan', { deps: deps.length, vulns: vulns.length });
        return this.step();
      }

      case 'PLAN': {
        this.emit('log', { msg: `Planning with Qwen (${this.state.vulns.length} findings)` });
        const plan = await buildPlan(this.state);
        const batches = plan.batches.map((b, i) => ({
          index: i,
          name: b.name,
          rationale: b.rationale,
          actions: b.actions,
          status: 'PENDING', // PENDING → TESTED → AWAITING_APPROVAL|AUTO_APPROVED → APPLIED|REJECTED|FAILED
          sandboxResult: null,
          briefs: {},
        }));
        this.transition('EXECUTE', { plan: { summary: plan.summary, residual_risks: plan.residual_risks }, batches });
        this.emit('plan', { summary: plan.summary, batches: batches.map(batchView) });
        return this.step();
      }

      case 'EXECUTE': {
        for (const batch of this.state.batches) {
          if (batch.status === 'PENDING') {
            this.emit('log', { msg: `Sandbox-testing batch "${batch.name}"` });
            const sandbox = makeSandbox(this.repoDir);
            try {
              batch.sandboxResult = applyAndTest(sandbox, batch.actions);
            } finally {
              destroySandbox(sandbox);
            }
            if (!batch.sandboxResult.passed) {
              batch.status = 'FAILED';
              this.receipts.emit('batch_failed', { run: this.state.id, batch: batch.name, detail: tail(batch.sandboxResult.test?.out || batch.sandboxResult.install.out) });
              this.emit('batch', batchView(batch));
              this.save();
              continue;
            }
            batch.status = 'TESTED';
            this.receipts.emit('batch_tested', { run: this.state.id, batch: batch.name, applied: batch.sandboxResult.applied });
            // Estimate: manual upgrade = read advisory + changelog + test ≈ 25 min/action
            this.state.manualMinutesSaved += batch.actions.length * 25;
            this.emit('batch', batchView(batch));
            this.save();
          }

          if (batch.status === 'TESTED') {
            const gated = batch.actions.some((a) => a.requires_human === 'gate');
            if (gated) {
              // Generate human-readable briefs for the approver (Qwen).
              for (const a of batch.actions.filter((x) => x.requires_human === 'gate')) {
                const key = `${a.package}@${a.to}`;
                if (!batch.briefs[key]) {
                  try {
                    batch.briefs[key] = await explainAction(
                      a,
                      this.state.vulns.filter((v) => v.package === a.package)
                    );
                  } catch {
                    batch.briefs[key] = { brief: a.reason, watch_after_deploy: [] };
                  }
                }
              }
              batch.status = 'AWAITING_APPROVAL';
              this.receipts.emit('gate_opened', { run: this.state.id, batch: batch.name, gated_actions: batch.actions.filter((a) => a.requires_human === 'gate').map((a) => `${a.package}@${a.to}`) });
              this.emit('gate', batchView(batch));
              this.save();
            } else {
              batch.status = 'AUTO_APPROVED';
              this.receipts.emit('auto_approved', { run: this.state.id, batch: batch.name, policy: 'all actions low-risk security patches' });
              this.save();
            }
          }

          if (batch.status === 'AUTO_APPROVED' || batch.status === 'APPROVED') {
            this.emit('log', { msg: `Applying batch "${batch.name}" to repo` });
            const result = applyToRepo(this.repoDir, batch.actions);
            batch.status = result.ok ? 'APPLIED' : 'FAILED';
            this.receipts.emit(result.ok ? 'batch_applied' : 'apply_failed', { run: this.state.id, batch: batch.name, actions: batch.actions.map((a) => `${a.package}: ${a.from} → ${a.to}`) });
            this.emit('batch', batchView(batch));
            this.save();
          }
        }

        const waiting = this.state.batches.some((b) => b.status === 'AWAITING_APPROVAL');
        if (waiting) {
          this.transition('PAUSED_FOR_HUMAN');
          return { done: false, waiting: true };
        }
        this.transition('VERIFY');
        return this.step();
      }

      case 'PAUSED_FOR_HUMAN': {
        // resume() flips approved batches; re-enter EXECUTE for the rest.
        this.transition('EXECUTE');
        return this.step();
      }

      case 'VERIFY': {
        // Re-scan: the ground-truth receipt that vulnerabilities are GONE.
        const deps = readManifest(this.repoDir);
        const vulnsAfter = await scanVulns(deps);
        const before = this.state.vulns.length;
        const after = vulnsAfter.length;
        const report = {
          run: this.state.id,
          vulns_before: before,
          vulns_after: after,
          fixed: before - after,
          batches_applied: this.state.batches.filter((b) => b.status === 'APPLIED').length,
          batches_rejected: this.state.batches.filter((b) => b.status === 'REJECTED').length,
          batches_failed: this.state.batches.filter((b) => b.status === 'FAILED').length,
          manual_minutes_saved_estimate: this.state.manualMinutesSaved,
          qwen_usage: this.state.qwenUsage,
        };
        this.receipts.emit('verified', report);
        this.transition('DONE', { report, vulnsAfter });
        this.emit('done', report);
        return { done: true, report };
      }

      case 'DONE':
        return { done: true, report: this.state.report };

      default:
        throw new Error(`Unknown phase ${this.state.phase}`);
    }
  }

  /** Human decision on a gated batch. */
  decide(batchIndex, approve, who = 'operator') {
    const batch = this.state.batches[batchIndex];
    if (!batch || batch.status !== 'AWAITING_APPROVAL')
      throw new Error(`Batch ${batchIndex} is not awaiting approval`);
    batch.status = approve ? 'APPROVED' : 'REJECTED';
    this.receipts.emit(approve ? 'gate_approved' : 'gate_rejected', {
      run: this.state.id,
      batch: batch.name,
      by: who,
    });
    this.emit('gate_decision', { batch: batch.name, approve, by: who });
    this.save();
    return batch;
  }

  pendingGates() {
    return this.state.batches
      .filter((b) => b.status === 'AWAITING_APPROVAL')
      .map(batchView);
  }
}

function batchView(b) {
  return {
    index: b.index,
    name: b.name,
    rationale: b.rationale,
    status: b.status,
    actions: b.actions,
    briefs: b.briefs,
    testOutput: b.sandboxResult ? tail(b.sandboxResult.test?.out || '') : null,
  };
}

function tail(s, n = 800) {
  return s.length > n ? '…' + s.slice(-n) : s;
}

function summarize(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) out[k] = `[${v.length} items]`;
    else if (typeof v === 'object' && v) out[k] = '[object]';
    else out[k] = v;
  }
  return out;
}
