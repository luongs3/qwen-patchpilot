// Dependency + vulnerability scanner.
// Reads a repo's package.json / package-lock.json, queries the OSV.dev
// public vulnerability database (Google's Open Source Vulnerabilities API)
// and the npm registry for latest versions. No API keys needed.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const OSV_BATCH = 'https://api.osv.dev/v1/querybatch';
const OSV_VULN = 'https://api.osv.dev/v1/vulns';

export function readManifest(repoDir) {
  const pkgPath = join(repoDir, 'package.json');
  if (!existsSync(pkgPath)) throw new Error(`No package.json in ${repoDir}`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

  // Prefer lockfile-resolved versions when available (what's ACTUALLY installed).
  const lockPath = join(repoDir, 'package-lock.json');
  const resolved = {};
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    for (const [path, info] of Object.entries(lock.packages || {})) {
      if (!path.startsWith('node_modules/')) continue;
      const name = path.replace(/^node_modules\//, '');
      if (deps[name] && info.version && !name.includes('node_modules'))
        resolved[name] = info.version;
    }
  }

  return Object.entries(deps).map(([name, range]) => ({
    name,
    range,
    version: resolved[name] || range.replace(/^[\^~>=<\s]+/, ''),
    dev: !!(pkg.devDependencies || {})[name],
  }));
}

/** Query OSV for known vulnerabilities affecting the exact installed versions. */
export async function scanVulns(deps) {
  const queries = deps.map((d) => ({
    package: { name: d.name, ecosystem: 'npm' },
    version: d.version,
  }));
  const res = await fetch(OSV_BATCH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queries }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`OSV ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();

  const findings = [];
  for (let i = 0; i < deps.length; i++) {
    const vulns = data.results?.[i]?.vulns || [];
    for (const v of vulns) {
      findings.push({ dep: deps[i], id: v.id, modified: v.modified });
    }
  }

  // Hydrate details (severity, summary, fixed version) for each unique vuln id.
  const detailed = [];
  for (const f of findings) {
    try {
      const res2 = await fetch(`${OSV_VULN}/${f.id}`, { signal: AbortSignal.timeout(20_000) });
      if (!res2.ok) throw new Error(`OSV vuln ${res2.status}`);
      const v = await res2.json();
      const affected = (v.affected || []).find(
        (a) => a.package?.name === f.dep.name && a.package?.ecosystem === 'npm'
      );
      let fixedVersion = null;
      for (const r of affected?.ranges || []) {
        for (const ev of r.events || []) if (ev.fixed) fixedVersion = ev.fixed;
      }
      const cvss = (v.severity || []).find((s) => s.type?.startsWith('CVSS'));
      detailed.push({
        id: v.id,
        aliases: v.aliases || [],
        summary: v.summary || v.details?.slice(0, 200) || '',
        severityScore: cvss?.score || null,
        databaseSeverity:
          affected?.database_specific?.severity ||
          v.database_specific?.severity ||
          null,
        package: f.dep.name,
        installedVersion: f.dep.version,
        fixedVersion,
        dev: f.dep.dev,
        references: (v.references || []).slice(0, 3).map((r) => r.url),
      });
    } catch {
      detailed.push({
        id: f.id,
        package: f.dep.name,
        installedVersion: f.dep.version,
        summary: '(detail fetch failed)',
        fixedVersion: null,
        dev: f.dep.dev,
        references: [],
      });
    }
  }
  return detailed;
}

/** Latest published version of each dep from the npm registry. */
export async function latestVersions(deps) {
  const out = {};
  for (const d of deps) {
    try {
      const res = await fetch(
        `https://registry.npmjs.org/${encodeURIComponent(d.name)}/latest`,
        { signal: AbortSignal.timeout(15_000) }
      );
      if (res.ok) out[d.name] = (await res.json()).version;
    } catch {
      /* skip */
    }
  }
  return out;
}
