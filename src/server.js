// PatchPilot server: HTTP API + judge-facing SSE cockpit + human approval UI.
// Zero runtime dependencies — node:http only.

import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Run } from './run.js';
import { ReceiptChain } from './receipts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || '8801', 10);
const REPO = process.env.PATCHPILOT_REPO || join(__dirname, '..', 'test-target');

// --- SSE plumbing with late-joiner replay (lesson: SSE cockpits must replay
// state to new connections, or a judge arriving mid-run sees a blank page).
const clients = new Set();
const eventTail = [];
let lastRunState = null;

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  eventTail.push({ event, data });
  if (eventTail.length > 200) eventTail.shift();
  for (const res of clients) res.write(frame);
}

let run = null;
let running = false;

function currentView() {
  if (!run) return { phase: 'IDLE' };
  return {
    phase: run.state.phase,
    id: run.state.id,
    deps: run.state.deps?.length ?? null,
    vulns: run.state.vulns?.length ?? null,
    planSummary: run.state.plan?.summary ?? null,
    batches: (run.state.batches || []).map((b) => ({
      index: b.index,
      name: b.name,
      status: b.status,
      rationale: b.rationale,
      actions: b.actions,
      briefs: b.briefs,
    })),
    report: run.state.report ?? null,
  };
}

async function startRun() {
  if (running) return { error: 'run already in progress' };
  run = new Run(REPO, null, (event, data) => broadcast(event, data));
  running = true;
  broadcast('run_started', { repo: REPO, id: run.state.id });
  try {
    const result = await run.step();
    broadcast('state', currentView());
    return result;
  } catch (err) {
    broadcast('error', { message: String(err.message || err) });
    return { error: String(err.message || err) };
  } finally {
    running = false;
    lastRunState = currentView();
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // CORS for the cockpit (same-origin anyway, but cheap).
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(readFileSync(join(__dirname, 'cockpit.html')));
    return;
  }

  if (url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: hello\ndata: {"ok":true}\n\n`);
    // Late-joiner replay: current state + recent event tail.
    res.write(`event: state\ndata: ${JSON.stringify(currentView())}\n\n`);
    for (const e of eventTail.slice(-50))
      res.write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (url.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(currentView()));
    return;
  }

  if (url.pathname === '/api/run' && req.method === 'POST') {
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ started: true }));
    startRun(); // fire and stream
    return;
  }

  if (url.pathname === '/api/receipts') {
    const file = join(REPO, '.patchpilot', 'receipts.jsonl');
    if (!existsSync(file)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ receipts: [], verification: null }));
      return;
    }
    const receipts = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const verification = ReceiptChain.verify(file);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ receipts, verification }));
    return;
  }

  if (url.pathname.startsWith('/api/gate/') && req.method === 'POST') {
    const [, , , idxStr, decision] = url.pathname.split('/');
    try {
      const batch = run.decide(parseInt(idxStr, 10), decision === 'approve', url.searchParams.get('by') || 'operator');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, batch: batch.name, status: batch.status }));
      if (!running) {
        running = true;
        run.step().then(() => broadcast('state', currentView())).catch((err) => broadcast('error', { message: String(err) })).finally(() => (running = false));
      }
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err.message || err) }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, () => {
  console.log(`PatchPilot cockpit on http://localhost:${PORT} (repo: ${REPO})`);
});
