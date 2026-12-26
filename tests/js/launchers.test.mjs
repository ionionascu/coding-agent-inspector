// The launchers (claude-with-inspector.sh, codex-with-inspector.sh): what they start their agent
// with. A script named as the agent, first on PATH, prints it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skip = process.platform === 'win32' && 'the .sh launchers are for macOS and Linux';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-launch-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const a of ['claude', 'codex']) fs.writeFileSync(path.join(dir, a), '#!/bin/sh\necho "base=${ANTHROPIC_BASE_URL-none}"\nprintf "arg=%s\\n" "$@"\n', { mode: 0o755 });

function run(agent, env = {}, args = ['-p', 'two words']) {
  const script = fileURLToPath(new URL(`../../${agent}-with-inspector.sh`, import.meta.url));
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, INSPECTOR_DATA_DIR: path.join(dir, 'data'), ...env } });
  return { ...r, lines: r.stdout.trim().split('\n') };
}

test('without INSPECTOR_PROXY no model call is sent elsewhere', { skip }, () => {
  for (const env of [{}, { INSPECTOR_PROXY: '' }, { INSPECTOR_PROXY: '0' }]) {
    assert.deepEqual(run('claude', env).lines, ['base=none', 'arg=-p', 'arg=two words']);
    assert.ok(!run('codex', env).stdout.includes('openai_base_url'));
  }
  assert.equal(run('claude', { ANTHROPIC_BASE_URL: 'https://gw.example' }).lines[0], 'base=https://gw.example');
});

test('INSPECTOR_PROXY sends them through the proxy, or the base URL it names', { skip }, () => {
  assert.equal(run('claude', { INSPECTOR_PROXY: '1' }).lines[0], 'base=http://127.0.0.1:4320/anthropic');
  assert.equal(run('claude', { INSPECTOR_PROXY: '1', ANTHROPIC_BASE_URL: 'https://api.anthropic.com/' }).lines[0], 'base=http://127.0.0.1:4320/anthropic');
  const named = 'http://127.0.0.1:9/s/run/gw';
  assert.equal(run('claude', { INSPECTOR_PROXY: named, ANTHROPIC_BASE_URL: 'https://gw.example' }).lines[0], `base=${named}`);
  const c = run('codex', { INSPECTOR_PROXY: '1' });
  assert.ok(c.lines.includes('arg=openai_base_url="http://127.0.0.1:4320/codex"'));
  assert.deepEqual(c.lines.slice(-2), ['arg=-p', 'arg=two words']);
  assert.ok(run('codex', { INSPECTOR_PROXY: named }).lines.includes(`arg=openai_base_url="${named}"`));
});

test('Claude Code writes its bodies where the inspector looks for them, or where you say', { skip }, () => {
  const home = path.join(dir, 'home'), bin = path.join(dir, 'bin');
  for (const d of [home, bin]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "bodies=$OTEL_LOG_RAW_API_BODIES"\n', { mode: 0o755 });
  const bodies = env => run('claude', { PATH: `${bin}:${process.env.PATH}`, HOME: home, INSPECTOR_DATA_DIR: '', ...env }).lines.at(-1);
  const real = fs.realpathSync(dir);
  assert.equal(bodies({}), `bodies=file:${path.join(home, '.coding-agent-inspector', 'raw-bodies')}`);
  assert.ok(fs.statSync(path.join(home, '.coding-agent-inspector', 'raw-bodies')).isDirectory());
  assert.equal(bodies({ INSPECTOR_DATA_DIR: path.join(real, 'mine') }), `bodies=file:${path.join(real, 'mine', 'raw-bodies')}`);
});

test('a gateway you already use is not replaced by Anthropic, which its key is not for', { skip }, () => {
  const r = run('claude', { INSPECTOR_PROXY: '1', ANTHROPIC_BASE_URL: 'https://gw.example' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /--proxy-upstream NAME=/);
});
