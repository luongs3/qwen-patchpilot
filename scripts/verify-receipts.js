#!/usr/bin/env node
// Standalone receipt-chain verifier — run against any .patchpilot/receipts.jsonl
// to prove the audit trail hasn't been altered.
import { ReceiptChain } from '../src/receipts.js';

const file = process.argv[2] || 'test-target/.patchpilot/receipts.jsonl';
const secret = process.env.PATCHPILOT_RECEIPT_KEY;
const v = ReceiptChain.verify(file, secret);
console.log(`receipts: ${v.count}`);
console.log(`integrity: ${v.ok ? 'VERIFIED ✔' : 'BROKEN ✘'}`);
for (const p of v.problems) console.log(`  - ${p}`);
process.exit(v.ok ? 0 : 1);
