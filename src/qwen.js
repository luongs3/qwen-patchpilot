// Qwen Cloud (Alibaba Cloud) client — the model brain of PatchPilot.
//
// >>> ALIBABA CLOUD PROOF <<<
// This file is the code-level proof that PatchPilot's backend runs on
// Alibaba Cloud / Qwen Cloud: every reasoning step in the pipeline calls
// the DashScope International endpoint (dashscope-intl.aliyuncs.com),
// Alibaba Cloud's model-serving infrastructure, using Qwen models.
// See docs/ALIBABA-CLOUD-PROOF.md for the recording + usage logs.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const QWEN_BASE_URL =
  process.env.QWEN_BASE_URL ||
  'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';

// Model routing: cheap+fast for extraction, strong for risk reasoning.
export const MODELS = {
  extract: process.env.QWEN_MODEL_EXTRACT || 'qwen-flash',
  reason: process.env.QWEN_MODEL_REASON || 'qwen-plus',
};

export function apiKey() {
  if (process.env.QWEN_API_KEY) return process.env.QWEN_API_KEY.trim();
  try {
    const raw = readFileSync(
      join(homedir(), '.config', 'me-secrets', 'qwencloud.txt'),
      'utf8'
    );
    const m = raw.match(/sk-[A-Za-z0-9._-]{20,}/);
    if (m) return m[0];
  } catch {
    /* fall through */
  }
  throw new Error(
    'No Qwen API key: set QWEN_API_KEY or provide ~/.config/me-secrets/qwencloud.txt'
  );
}

let _usage = { calls: 0, prompt_tokens: 0, completion_tokens: 0, by_model: {} };
export function usage() {
  return structuredClone(_usage);
}

/**
 * One chat completion against Qwen Cloud. Retries transient failures.
 * @param {object} opts {model, system, user, json=false, temperature}
 * @returns {Promise<string>} assistant text
 */
export async function qwenChat(opts) {
  const { model, system, user, json = false, temperature = 0.2 } = opts;
  const body = {
    model,
    temperature,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: user },
    ],
    ...(json ? { response_format: { type: 'json_object' } } : {}),
  };

  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${QWEN_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        const text = await res.text();
        // 4xx (except 429) will not improve on retry.
        if (res.status !== 429 && res.status < 500)
          throw Object.assign(new Error(`Qwen ${res.status}: ${text.slice(0, 300)}`), { fatal: true });
        throw new Error(`Qwen ${res.status}: ${text.slice(0, 300)}`);
      }
      const data = await res.json();
      const u = data.usage || {};
      _usage.calls++;
      _usage.prompt_tokens += u.prompt_tokens || 0;
      _usage.completion_tokens += u.completion_tokens || 0;
      _usage.by_model[model] = (_usage.by_model[model] || 0) + 1;
      return data.choices[0].message.content;
    } catch (err) {
      lastErr = err;
      if (err.fatal) break;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw lastErr;
}

/** Chat that must return parseable JSON; repairs common fence wrapping. */
export async function qwenJson(opts) {
  const text = await qwenChat({ ...opts, json: true });
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  return JSON.parse(cleaned);
}
