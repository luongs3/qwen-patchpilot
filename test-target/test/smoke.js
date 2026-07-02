// Smoke test for the demo target — exercises the vulnerable deps' surfaces so
// upgrades that break APIs are actually caught by PatchPilot's sandbox run.
import assert from 'node:assert';

const _ = (await import('lodash')).default;
assert.equal(_.chunk([1, 2, 3, 4], 2).length, 2, 'lodash chunk');

const semver = (await import('semver')).default;
assert.ok(semver.gt('2.0.0', '1.9.9'), 'semver gt');

const minimist = (await import('minimist')).default;
assert.equal(minimist(['--port', '8080']).port, 8080, 'minimist parse');

const JSON5 = (await import('json5')).default;
assert.equal(JSON5.parse('{a:1}').a, 1, 'json5 parse');

// axios / node-fetch: constructor-level sanity only (no network in tests).
const axios = (await import('axios')).default;
assert.equal(typeof axios.get, 'function', 'axios importable');
const fetch2 = (await import('node-fetch')).default;
assert.equal(typeof fetch2, 'function', 'node-fetch importable');

console.log('smoke: all deps functional');
