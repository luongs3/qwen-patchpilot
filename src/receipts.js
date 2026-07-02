// Signed, hash-chained audit receipts. Every PatchPilot action emits a
// receipt whose hash includes the previous receipt's hash — a tamper-evident
// chain a reviewer can verify offline (scripts/verify-receipts.js).

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class ReceiptChain {
  constructor(file, secret) {
    this.file = file;
    this.secret = secret || process.env.PATCHPILOT_RECEIPT_KEY || randomBytes(16).toString('hex');
    this.prevHash = 'GENESIS';
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      if (lines.length) this.prevHash = JSON.parse(lines[lines.length - 1]).hash;
    }
  }

  emit(type, payload) {
    const receipt = {
      seq: undefined,
      ts: new Date().toISOString(),
      type,
      payload,
      prev: this.prevHash,
    };
    const body = JSON.stringify(receipt);
    const hash = createHash('sha256').update(body).digest('hex');
    const sig = createHmac('sha256', this.secret).update(hash).digest('hex');
    const full = { ...receipt, hash, sig };
    appendFileSync(this.file, JSON.stringify(full) + '\n');
    this.prevHash = hash;
    return full;
  }

  static verify(file, secret) {
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    let prev = 'GENESIS';
    const problems = [];
    lines.forEach((line, i) => {
      const r = JSON.parse(line);
      const { hash, sig, ...rest } = r;
      const body = JSON.stringify(rest);
      const expectHash = createHash('sha256').update(body).digest('hex');
      if (r.prev !== prev) problems.push(`#${i}: chain break (prev ${r.prev} != ${prev})`);
      if (expectHash !== hash) problems.push(`#${i}: hash mismatch (tampered payload)`);
      if (secret) {
        const expectSig = createHmac('sha256', secret).update(hash).digest('hex');
        if (expectSig !== sig) problems.push(`#${i}: bad signature`);
      }
      prev = hash;
    });
    return { count: lines.length, ok: problems.length === 0, problems };
  }
}
