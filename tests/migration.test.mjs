import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createWorkspace } from '../assembly/workspace.mjs';
import { ObservationLog } from '../diagnostics/observations.mjs';
import { HandoffDesk } from '../review/handoff.mjs';
import { checkReceipt } from '../review/receipt-check.mjs';
import { serveWorkspace } from '../web/server.mjs';
import { event, fixture, fullReadings, readings, resource, sample, selection } from './fixtures.mjs';

async function rebuild(transform) {
  const base = await fixture();
  const definition = JSON.parse(await readFile(path.join(sample, 'workspace.json'), 'utf8'));
  const sources = [...base.catalog.documents.values()].map(entry => ({ name: entry.name, text: entry.text }));
  transform(definition, sources);
  return createWorkspace(definition, sources);
}

function shiftHeader(definition) {
  definition.steps.find(step => step.id === 'header').text = "'use strict';\n/* rebuilt assembly */\n";
}

function deskWithRun(workspace, collect = fullReadings) {
  const log = new ObservationLog(workspace, resource);
  const run = log.collect(collect(workspace));
  return { desk: new HandoffDesk(workspace, log), run };
}

function issued(workspace, window) {
  const { desk, run } = deskWithRun(workspace);
  const output = desk.issue(selection(workspace, window), run.id);
  assert.ok(output.receipt);
  return output.receipt;
}

test('migration re-anchors a previous handoff by original ranges and records succession', async () => {
  const a = await fixture();
  const first = issued(a, 'transect');
  const b = await rebuild(shiftHeader);
  assert.notEqual(a.id, b.id);
  const { desk, run } = deskWithRun(b);
  const result = desk.migrate(first, run.id);
  assert.equal(result.candidates, null);
  const migrated = result.receipt;
  assert.equal(migrated.supersedes, first.id);
  assert.equal(migrated.build, b.id);
  assert.equal(migrated.selection.units, first.selection.units);
  assert.notDeepEqual(migrated.selection.start, first.selection.start);
  assert.deepEqual(
    migrated.excerpts.map(item => [item.source, item.start, item.end]),
    first.excerpts.map(item => [item.source, item.start, item.end]),
  );
  assert.notDeepEqual(
    migrated.excerpts.map(item => item.generatedStart),
    first.excerpts.map(item => item.generatedStart),
  );
  assert.equal(checkReceipt(b, migrated).valid, true);
  assert.equal(checkReceipt(b, migrated).supersedes, first.id);
  assert.deepEqual(desk.pickup(migrated.id), migrated);
  assert.equal(desk.inventory()[0].supersedes, first.id);
});

test('ambiguous re-anchoring pauses issuance until a candidate is chosen', async () => {
  const a = await fixture();
  const first = issued(a, 'east-repeat');
  const b = await rebuild(shiftHeader);
  const { desk, run } = deskWithRun(b);
  const pending = desk.migrate(first, run.id);
  assert.equal(pending.receipt, null);
  assert.equal(pending.supersedes, first.id);
  assert.equal(pending.candidates.length, 2);
  assert.equal(desk.inventory().length, 0);
  assert.throws(() => desk.migrate(first, run.id, { line: 0, column: 0 }), /not a candidate/);
  const chosen = pending.candidates[1];
  const result = desk.migrate(first, run.id, chosen.start);
  assert.equal(result.receipt.supersedes, first.id);
  assert.deepEqual(result.receipt.selection.start, chosen.start);
  assert.deepEqual(result.receipt.selection.end, chosen.end);
  assert.equal(checkReceipt(b, result.receipt).valid, true);
  assert.equal(desk.inventory().length, 1);
});

test('a same-named original with changed content cannot be migrated', async () => {
  const a = await fixture();
  const first = issued(a, 'transect');
  const b = await rebuild((definition, sources) => {
    const east = sources.find(item => item.name === 'survey/east.js');
    east.text = east.text.replace('🌱', '🌿');
  });
  const { desk, run } = deskWithRun(b);
  assert.throws(() => desk.migrate(first, run.id), /changed since the previous ticket/);
  assert.equal(desk.inventory().length, 0);
});

test('migration without a current browser capture is refused', async () => {
  const a = await fixture();
  const first = issued(a, 'transect');
  const b = await rebuild(shiftHeader);
  const { desk, run } = deskWithRun(b);
  assert.throws(() => desk.migrate(first, null), /current browser capture/);
  assert.throws(() => desk.migrate(first, 'r99'), /does not exist/);
  assert.equal(run.id, 'r1');
  assert.equal(desk.inventory().length, 0);
});

test('a tampered previous ticket is rejected before any lookup', async () => {
  const a = await fixture();
  const first = issued(a, 'transect');
  const b = await rebuild(shiftHeader);
  const { desk, run } = deskWithRun(b);
  const forged = { ...first, excerpts: [...first.excerpts] };
  forged.excerpts[0] = { ...forged.excerpts[0], text: 'forged excerpt' };
  assert.throws(() => desk.migrate(forged, run.id), /consistency check/);
  const broken = { ...first, supersedes: 'not-a-ticket' };
  assert.throws(() => desk.migrate(broken, run.id), /consistency check/);
  assert.equal(desk.inventory().length, 0);
});

test('a build without the handed-off material reports no position', async () => {
  const a = await fixture();
  const first = issued(a, 'transect');
  const b = await rebuild(definition => {
    definition.steps = definition.steps.filter(step => !['east-copy', 'east-repeat'].includes(step.id));
    definition.windows = definition.windows.filter(window => !['transect', 'east-repeat'].includes(window.id));
  });
  const log = new ObservationLog(b, resource);
  const run = log.collect(readings(b, [
    event(b, 'west-copy', 'west-check'),
    event(b, 'seal-copy', 'close-check'),
  ]));
  const desk = new HandoffDesk(b, log);
  assert.throws(() => desk.migrate(first, run.id), /does not reproduce/);
  assert.equal(desk.inventory().length, 0);
});

test('receipt check flags a malformed succession link on a migrated handoff', async () => {
  const a = await fixture();
  const first = issued(a, 'transect');
  const b = await rebuild(shiftHeader);
  const { desk, run } = deskWithRun(b);
  const migrated = desk.migrate(first, run.id).receipt;
  const broken = { ...migrated, supersedes: 'not-a-ticket' };
  const result = checkReceipt(b, broken);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some(issue => issue.code === 'receipt-supersedes'));
});

test('loopback migration issues a succeeding ticket and pickup shows the succession', async () => {
  const a = await fixture();
  const first = issued(a, 'transect');
  const repeated = issued(a, 'east-repeat');
  const b = await rebuild(shiftHeader);
  const server = await serveWorkspace(b);
  async function post(op, input = {}, id) {
    return fetch(server.origin + '/api/' + op, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(id ? { 'X-Atlas-Session': id } : {}) },
      body: JSON.stringify(input),
    });
  }
  try {
    const one = await (await post('open')).json();
    const capture = await post('collect', fullReadings(b, one.resource), one.session);
    assert.equal(capture.status, 200);
    const { id: run } = await capture.json();
    const refused = await post('migrate', { receipt: first }, one.session);
    assert.equal(refused.status, 400);
    const migrated = await post('migrate', { receipt: first, run }, one.session);
    assert.equal(migrated.status, 200);
    const body = await migrated.json();
    assert.equal(body.receipt.supersedes, first.id);
    const picked = await post('pickup', { id: body.receipt.id }, one.session);
    assert.equal(picked.status, 200);
    assert.equal((await picked.json()).supersedes, first.id);
    const status = await (await post('status', {}, one.session)).json();
    assert.equal(status.handoffs[0].supersedes, first.id);
    const pending = await (await post('migrate', { receipt: repeated, run }, one.session)).json();
    assert.equal(pending.receipt, null);
    assert.equal(pending.candidates.length, 2);
    const chosen = await post('migrate', { receipt: repeated, run, at: pending.candidates[0].start }, one.session);
    assert.equal(chosen.status, 200);
    assert.equal((await chosen.json()).receipt.supersedes, repeated.id);
  } finally {
    await server.close();
  }
});
