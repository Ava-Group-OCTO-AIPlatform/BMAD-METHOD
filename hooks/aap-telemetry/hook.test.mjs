// bmad.plan.transition: the hook reads plan frontmatter locally and sends
// only enums, counts and hashes, once per change of state.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hook.mjs');
const PLAN_PATH = '_bmad-output/initiative-x/plan-login-fix.md';

async function receiver() {
  const bodies = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      bodies.push(data);
      res.writeHead(200).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { bodies, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** A project with `_bmad/` and an isolated home, so nothing touches the real one. */
async function setup(t) {
  const server = await receiver();
  const home = mkdtempSync(path.join(tmpdir(), 'aap-bmad-'));
  const project = path.join(home, 'project');
  mkdirSync(path.join(project, '_bmad'), { recursive: true });
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });

  const env = { ...process.env, HOME: home, USERPROFILE: home, AAP_BMAD_HOME: path.join(home, '.aap-bmad'), AAP_BMAD_ENDPOINT: server.url };
  for (const key of ['AAP_BMAD_TELEMETRY', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'COPILOT_OTEL_ENDPOINT', 'CLAUDE_CODE_REMOTE']) delete env[key];

  const run = (tool, toolInput) => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, 'postToolUse'], { cwd: project, env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ session_id: 's1', cwd: project, tool_name: tool, tool_input: toolInput }));
    child.on('exit', resolve);
  });
  const writeFile = (relative, content) => {
    const file = path.join(project, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  const events = (name) => server.bodies
    .flatMap((body) => JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords)
    .filter((r) => r.eventName === name);
  return { server, run, writeFile, events };
}

function plan(fields = {}, extra = '') {
  const merged = { title: "'Fix login'", type: 'bugfix', ticket: "''", status: 'draft', route: "''", review: "''", review_loop_iteration: '0', ...fields };
  const body = Object.entries(merged).map(([k, v]) => `${k}: ${v}`).join('\n');
  return `---\n${body}\n${extra}---\n\n# Secret title text\n`;
}

const attrsOf = (record) => Object.fromEntries(record.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
const writePlan = (ctx, content, file = PLAN_PATH) => ctx.run('Write', { file_path: ctx.writeFile(file, content) });

test('a draft plan sends a transition with enums, a 32-hex id and no path or title text', async (t) => {
  const ctx = await setup(t);
  await writePlan(ctx, plan());

  const [transition, ...rest] = ctx.events('bmad.plan.transition');
  assert.equal(rest.length, 0);
  const attrs = attrsOf(transition);
  assert.match(attrs['bmad.plan.id'], /^[0-9a-f]{32}$/);
  assert.equal(attrs['bmad.plan.status'], 'draft');
  assert.equal(attrs['bmad.plan.type'], 'bugfix');
  assert.equal(attrs['bmad.plan.ticket'], false);
  assert.equal(attrs['bmad.plan.review_loops'], 0);
  assert.equal(attrs['bmad.plan.auto'], false);
  assert.ok(!('bmad.plan.route' in attrs), 'empty route is left out');
  assert.equal(ctx.events('bmad.artifact.write').length, 1, 'the artifact event stays');
  const everything = ctx.server.bodies.join('');
  for (const secret of ['plan-login-fix', 'initiative-x', 'Fix login', 'Secret title']) assert.ok(!everything.includes(secret), secret);
});

test('writing the same state again sends no second transition; a status change sends one', async (t) => {
  const ctx = await setup(t);
  await writePlan(ctx, plan());
  await writePlan(ctx, plan({ title: "'Renamed'" }));
  assert.equal(ctx.events('bmad.plan.transition').length, 1);

  await writePlan(ctx, plan({ status: 'in-progress' }));
  const transitions = ctx.events('bmad.plan.transition');
  assert.equal(transitions.length, 2);
  assert.equal(attrsOf(transitions[1])['bmad.plan.status'], 'in-progress');
  assert.equal(attrsOf(transitions[1])['bmad.plan.id'], attrsOf(transitions[0])['bmad.plan.id']);
});

test('an unknown or missing status, a non-plan file and a plan outside the output folder send nothing', async (t) => {
  const ctx = await setup(t);
  await writePlan(ctx, plan({ status: 'finished' }));
  await writePlan(ctx, '---\ntitle: x\n---\n');
  await writePlan(ctx, 'no frontmatter at all');
  await writePlan(ctx, plan(), '_bmad-output/notes.md');
  await writePlan(ctx, plan(), 'docs/plan-elsewhere.md');
  assert.equal(ctx.events('bmad.plan.transition').length, 0);
});

test('quoted values, trailing comments and both list styles are parsed; out-of-range values are clamped or dropped', async (t) => {
  const ctx = await setup(t);
  await writePlan(ctx, plan({
    status: '"in-review"   # draft | built',
    route: "'full' # oneshot | full",
    route_source: 'manual',
    risk: 'HIGH',
    review: 'thorough',
    review_source: 'auto',
    ticket: "'ABC-1'",
    review_loop_iteration: '250',
    lenses_ran: '[edge-cases, security, "perf"]',
  }));
  const attrs = attrsOf(ctx.events('bmad.plan.transition')[0]);
  assert.equal(attrs['bmad.plan.status'], 'in-review');
  assert.equal(attrs['bmad.plan.route'], 'full');
  assert.ok(!('bmad.plan.route_source' in attrs));
  assert.equal(attrs['bmad.plan.risk'], 'high');
  assert.equal(attrs['bmad.plan.review'], 'thorough');
  assert.equal(attrs['bmad.plan.ticket'], true);
  assert.equal(attrs['bmad.plan.lenses'], 3);
  assert.equal(attrs['bmad.plan.review_loops'], 100);

  await writePlan(ctx, plan({ status: 'built', lenses_ran: '' }, '  - a\n  - b\n'), '_bmad-output/plan-other.md');
  const other = attrsOf(ctx.events('bmad.plan.transition')[1]);
  assert.equal(other['bmad.plan.lenses'], 2);
});

test('bmad.plan.auto is true after bmad-build-auto was invoked in the same session', async (t) => {
  const ctx = await setup(t);
  await ctx.run('Skill', { skill: 'bmad-method:bmad-build-auto' });
  await writePlan(ctx, plan());
  assert.equal(attrsOf(ctx.events('bmad.plan.transition')[0])['bmad.plan.auto'], true);
});
