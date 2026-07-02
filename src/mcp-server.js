#!/usr/bin/env node
// PatchPilot as an MCP server (stdio) — agents discover and drive the whole
// remediation pipeline as native tools: scan → plan → run → list gates →
// approve/reject → report. JSON-RPC 2.0 over stdio per the MCP spec;
// zero dependencies.

import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { Run } from './run.js';
import { readManifest, scanVulns } from './scanner.js';
import { ReceiptChain } from './receipts.js';

const TOOLS = [
  {
    name: 'patchpilot_scan',
    description:
      'Scan an npm repository for dependency vulnerabilities (OSV.dev). Returns findings with severity and fixed versions.',
    inputSchema: {
      type: 'object',
      properties: { repo_dir: { type: 'string', description: 'Absolute path to the repo' } },
      required: ['repo_dir'],
    },
  },
  {
    name: 'patchpilot_run',
    description:
      'Run the full autopilot pipeline on a repo: scan → Qwen-planned remediation batches → sandbox tests → auto-apply safe fixes. Risky batches stop at a human gate. Returns the run report and any pending gates.',
    inputSchema: {
      type: 'object',
      properties: { repo_dir: { type: 'string' } },
      required: ['repo_dir'],
    },
  },
  {
    name: 'patchpilot_pending_gates',
    description: 'List remediation batches awaiting human approval, with Qwen-written briefs.',
    inputSchema: {
      type: 'object',
      properties: { repo_dir: { type: 'string' } },
      required: ['repo_dir'],
    },
  },
  {
    name: 'patchpilot_decide',
    description:
      'Approve or reject a gated batch (HUMAN decision — call only when relaying an explicit human choice), then resume the pipeline.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string' },
        batch_index: { type: 'number' },
        approve: { type: 'boolean' },
        approver: { type: 'string' },
      },
      required: ['repo_dir', 'batch_index', 'approve'],
    },
  },
  {
    name: 'patchpilot_receipts',
    description:
      'Return the tamper-evident (hash-chained, HMAC-signed) audit receipt chain for a repo and verify its integrity.',
    inputSchema: {
      type: 'object',
      properties: { repo_dir: { type: 'string' } },
      required: ['repo_dir'],
    },
  },
];

async function callTool(name, args) {
  const repo = args.repo_dir;
  switch (name) {
    case 'patchpilot_scan': {
      const deps = readManifest(repo);
      const vulns = await scanVulns(deps);
      return { deps: deps.length, findings: vulns };
    }
    case 'patchpilot_run': {
      const run = new Run(repo);
      const result = await run.step();
      return { ...result, pending_gates: run.pendingGates(), phase: run.state.phase };
    }
    case 'patchpilot_pending_gates': {
      const run = new Run(repo);
      return { pending: run.pendingGates() };
    }
    case 'patchpilot_decide': {
      const run = new Run(repo);
      run.decide(args.batch_index, args.approve, args.approver || 'mcp-client');
      const result = await run.step();
      return { ...result, phase: run.state.phase };
    }
    case 'patchpilot_receipts': {
      const file = join(repo, '.patchpilot', 'receipts.jsonl');
      const verification = ReceiptChain.verify(file);
      return verification;
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

const rl = createInterface({ input: process.stdin });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

rl.on('line', async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'patchpilot', version: '1.0.0' },
        },
      });
    } else if (method === 'notifications/initialized') {
      // no response for notifications
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const result = await callTool(params.name, params.arguments || {});
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      });
    } else if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (id !== undefined)
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(err.message || err) } });
  }
});
