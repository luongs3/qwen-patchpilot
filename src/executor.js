// Sandboxed executor: applies one upgrade batch in an isolated copy of the
// target repo, runs its test suite, and reports pass/fail — nothing touches
// the real working tree until a batch has proven itself (and, when gated,
// been approved by a human).

import { execFileSync } from 'node:child_process';
import { mkdtempSync, cpSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function run(cmd, args, cwd, timeoutMs = 240_000) {
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CI: 'true',
        NO_COLOR: '1',
        // Sandbox installs must include devDependencies (test runners live
        // there) regardless of the host shell's production posture.
        NODE_ENV: 'development',
        npm_config_omit: '',
        npm_config_include: 'dev',
      },
    });
    return { ok: true, out };
  } catch (err) {
    return {
      ok: false,
      out: `${err.stdout || ''}\n${err.stderr || ''}`.trim() || String(err),
    };
  }
}

/** Copy the repo into a temp sandbox (excluding node_modules/.git). */
export function makeSandbox(repoDir) {
  const dir = mkdtempSync(join(tmpdir(), 'patchpilot-'));
  cpSync(repoDir, dir, {
    recursive: true,
    filter: (src) => !/node_modules|\.git(\/|$)/.test(src),
  });
  return dir;
}

export function destroySandbox(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Apply a batch of {package, to} upgrades in the sandbox and run tests.
 * Returns {applied, install, test, passed}.
 */
export function applyAndTest(sandbox, actions) {
  const specs = actions.map((a) => `${a.package}@${a.to}`);

  // --include=dev: this machine's npm config omits devDependencies by default,
  // and the target's test suite may need them.
  const baseInstall = run('npm', ['install', '--include=dev', '--no-audit', '--no-fund'], sandbox);
  if (!baseInstall.ok)
    return { applied: [], install: baseInstall, test: null, passed: false };

  const install = run(
    'npm',
    ['install', '--save-exact', '--no-audit', '--no-fund', ...specs],
    sandbox
  );
  if (!install.ok) return { applied: specs, install, test: null, passed: false };

  const pkg = JSON.parse(readFileSync(join(sandbox, 'package.json'), 'utf8'));
  const hasTests = pkg.scripts && pkg.scripts.test && !/no test specified/.test(pkg.scripts.test);
  const test = hasTests
    ? run('npm', ['test'], sandbox)
    : { ok: true, out: '(no test script — install success used as gate)' };

  return { applied: specs, install, test, passed: install.ok && test.ok };
}

/** Apply an approved batch to the REAL repo (only called after gate approval). */
export function applyToRepo(repoDir, actions) {
  const specs = actions.map((a) => `${a.package}@${a.to}`);
  return run('npm', ['install', '--save-exact', '--no-audit', '--no-fund', ...specs], repoDir);
}
