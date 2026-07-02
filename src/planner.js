// The Qwen-powered planner: turns raw vulnerability findings + version drift
// into a risk-ranked, batched upgrade plan with per-step reasoning.
// This is where "ambiguous inputs" (CVE prose, changelogs, semver drift)
// become a concrete, machine-executable remediation plan.

import { qwenJson, MODELS } from './qwen.js';

const PLAN_SYSTEM = `You are PatchPilot's remediation planner, a cautious senior release engineer.
You receive: (1) vulnerability findings for an npm project, (2) installed vs latest versions.
Produce a JSON remediation plan. Rules:
- Prioritize by exploitability and severity, NOT just version distance.
- Group compatible upgrades into batches that can be tested together; isolate risky major bumps into their own batch.
- For each action state: package, from, to, reason (one sentence, cite the CVE/GHSA id when applicable), risk ("low"|"medium"|"high"), breaking_change_likelihood 0-1, and requires_human ("auto" for safe patch/minor security fixes, "gate" when a human must approve: major bumps, core frameworks, anything with breaking_change_likelihood > 0.4).
- If a vulnerability has NO fixed version, propose a mitigation note instead of an upgrade.
- Never invent versions. Only use versions given to you.
Return JSON: {"batches":[{"name":str,"rationale":str,"actions":[{...}]}],"summary":str,"residual_risks":[str]}`;

export async function buildPlan({ deps, vulns, latest }) {
  const user = JSON.stringify(
    {
      project_dependencies: deps.map((d) => ({
        name: d.name,
        installed: d.version,
        latest: latest[d.name] || null,
        dev: d.dev,
      })),
      vulnerability_findings: vulns,
    },
    null,
    2
  );

  const plan = await qwenJson({
    model: MODELS.reason,
    system: PLAN_SYSTEM,
    user,
  });

  // Defensive normalization — the plan is untrusted model output.
  if (!Array.isArray(plan.batches)) throw new Error('Planner returned no batches');
  for (const b of plan.batches) {
    b.actions = (b.actions || []).filter(
      (a) => a.package && a.to && typeof a.to === 'string'
    );
    for (const a of b.actions) {
      a.requires_human = a.requires_human === 'gate' ? 'gate' : 'auto';
      a.risk = ['low', 'medium', 'high'].includes(a.risk) ? a.risk : 'medium';
      // Hard guardrail independent of the model: major version bumps ALWAYS gate.
      const fromMajor = parseInt(String(a.from || '0').split('.')[0], 10);
      const toMajor = parseInt(String(a.to).split('.')[0], 10);
      if (Number.isFinite(fromMajor) && Number.isFinite(toMajor) && toMajor > fromMajor) {
        a.requires_human = 'gate';
        a.gate_reason = `major bump ${fromMajor}→${toMajor} (policy: majors always require approval)`;
      }
    }
  }
  return plan;
}

const EXPLAIN_SYSTEM = `You are PatchPilot's changelog analyst. Given a package upgrade (from→to) and vulnerability context, write a 2-3 sentence human-readable brief for the approving engineer: what the upgrade fixes, what could break, what to watch after deploy. Be concrete and cite identifiers. Return JSON {"brief": str, "watch_after_deploy": [str]}.`;

export async function explainAction(action, vulnContext) {
  return qwenJson({
    model: MODELS.extract,
    system: EXPLAIN_SYSTEM,
    user: JSON.stringify({ action, vulnerabilities: vulnContext }),
  });
}
