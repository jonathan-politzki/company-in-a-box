import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTest } from '../../core/engine';
import { graduate } from './graduate';
import { closeDb, insert, newId, now } from '../../core/db';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

test('graduating exports a self-contained company workspace', async () => {
  const t = await createTest('Scheduling for mobile dog groomers');
  const h = newId('h');
  await insert('hypotheses', {
    id: h, test_id: t.id, version: 1, status: 'active',
    icp_json: JSON.stringify({ summary: 'Owners of mobile grooming vans', titles: ['Owner'], seniorities: ['founder'], industries: ['pet services'], companySizes: ['1,10'], locations: ['United States'], keywords: [] }),
    pain: 'Double bookings', offer: 'A route-aware calendar', angles_json: JSON.stringify([{ name: 'time', pitch: 'Save an hour a day' }]),
    success_criteria: '3 positive replies in 30', kill_criteria: '0 in 40', rationale: 'First guess', created_at: now(),
  });
  await insert('research_notes', { id: newId('n'), test_id: t.id, kind: 'competitor', claim: 'X charges $49', source_url: 'https://example.com', source_title: 'X pricing', confidence: 'sourced', created_at: now() });
  await insert('research_notes', { id: newId('n'), test_id: t.id, kind: 'pain', claim: 'Owners hate phones', confidence: 'guess', created_at: now() });
  await insert('pages', { id: newId('p'), test_id: t.id, hypothesis_id: h, slug: 'groomers-v1', title: 'Groomers', html: '<!doctype html><title>Groomers</title>', status: 'draft', created_at: now() });
  const p = newId('pr');
  await insert('prospects', { id: p, test_id: t.id, name: '=cmd() Pat', company: 'Suds, Inc', email: 'pat@suds.example', source: 'manual', source_id: '1', status: 'replied', created_at: now() });
  await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: p, direction: 'in', channel: 'email', body: 'Yes, tell me more', status: 'received', classification: 'positive', created_at: now() });

  const out = mkdtempSync(join(tmpdir(), 'pivot-grad-'));
  const r = await graduate(t.id, { outDir: out });
  const read = (f: string) => readFileSync(join(out, f), 'utf8');

  assert.ok(r.files.includes('site/index.html'));
  for (const re of [/No emails have been sent/, /Owners of mobile grooming vans/]) assert.match(read('README.md'), re);
  for (const re of [/\(guess, no source\)/, /\[X pricing\]\(https:\/\/example.com\)/]) assert.match(read('research.md'), re);
  assert.equal(read('.gitignore'), 'private/\n');
  // Personal data stays in private/, and formula cells are neutralised.
  assert.match(read('private/contacts.csv'), /'=cmd\(\) Pat,,"Suds, Inc"/);
  assert.match(read('private/replies.md'), /Yes, tell me more/);
  for (const f of ['company.json', 'README.md']) assert.ok(!read(f).includes('pat@suds.example'), f);
  // It will not overwrite an existing workspace.
  await assert.rejects(graduate(t.id, { outDir: out }), /not empty/);
});

test('a graduated company gets foundation.md: its projects, their licences in plain words, and the fork command (printed, never run)', async () => {
  const { upsertRepo, attachRepo } = await import('../../repos/store');
  const gh = (fullName: string, licenseSpdx: string | null) => ({
    fullName, url: `https://github.com/${fullName}`, description: 'Memory\nfor agents', homepage: null, language: 'Python', topics: [], stars: 41000, forks: 1, openIssues: 1,
    licenseSpdx, ownerType: 'Organization', createdAt: '2023-01-01T00:00:00Z', pushedAt: '2026-11-01T00:00:00Z', archived: false, isFork: false,
  });
  const subject = await upsertRepo(gh('Mem0ai/Mem0', 'Apache-2.0'));
  const t = await createTest('A hosted version of mem0', { kind: 'repo', repoId: subject.id });
  const copyleft = await upsertRepo(gh('acme/agpl-store', 'AGPL-3.0'));
  const bare = await upsertRepo(gh('acme/no-licence', null));
  await attachRepo(t.id, copyleft.id, 'foundation', 'It already stores vectors.');
  await attachRepo(t.id, bare.id, 'foundation', 'Close, but unlicensed.');

  const out = mkdtempSync(join(tmpdir(), 'pivot-grad-'));
  const r = await graduate(t.id, { outDir: out });
  assert.ok(r.files.includes('foundation.md'));
  const doc = readFileSync(join(out, 'foundation.md'), 'utf8');

  // The subject is listed although the study never attached it, and comes first.
  assert.ok(doc.indexOf('## mem0ai/mem0') < doc.indexOf('## acme/agpl-store'));
  assert.match(doc, /\*\*Role:\*\* the project this company sells a hosted, managed or supported version of/);
  assert.match(doc, /\*\*Licence:\*\* Apache-2\.0 \(permissive\)/);
  assert.match(doc, /Keep the licence text and the copyright and NOTICE files/);
  assert.match(doc, /```sh\ngh repo fork mem0ai\/mem0 --clone\n```/);
  assert.match(doc, /\*\*What it is:\*\* Memory for agents/);

  assert.match(doc, /\*\*Licence:\*\* AGPL-3\.0 \(restricted\)/);
  assert.match(doc, /Have a person confirm the licence allows what you intend[^]*gh repo fork acme\/agpl-store --clone/);
  assert.match(doc, /\*\*Why it fits:\*\* It already stores vectors\./);

  assert.match(doc, /\*\*Licence:\*\* none \(none\)/);
  assert.match(doc, /Do not fork or build on this project: it has no licence\./);
  assert.ok(!doc.includes('gh repo fork acme/no-licence'), 'no fork command for an unlicensed project');
  assert.match(doc, /Company in a Box only read them; it did not fork, clone or change anything/);

  assert.match(readFileSync(join(out, 'README.md'), 'utf8'), /- `foundation\.md`: the open-source projects/);
  assert.equal(JSON.parse(readFileSync(join(out, 'company.json'), 'utf8')).repos.length, 3);
});

test('a test with no projects gets no foundation.md', async () => {
  const t = await createTest('Plain idea with nothing to build on');
  const out = mkdtempSync(join(tmpdir(), 'pivot-grad-'));
  const r = await graduate(t.id, { outDir: out });
  assert.ok(!r.files.includes('foundation.md'));
  assert.ok(!readFileSync(join(out, 'README.md'), 'utf8').includes('foundation.md'));
});

test('the exported company records the mailbox and domain it sent from', async () => {
  const { assignSender, releaseSender } = await import('../../sending/senders');
  const t = await createTest('Invoicing for solo electricians');
  const email = `ops@sparks-${Date.now().toString(36)}.test`;
  await insert('sending_identities', { id: newId('si'), workspace_id: t.workspace_id, provider: 'instantly', email, domain: email.split('@')[1], status: 'ready', daily_limit: 20, warmup_score: 95, created_at: now() });
  assert.ok((await assignSender(t.id)).ok);
  const held = mkdtempSync(join(tmpdir(), 'pivot-grad-'));
  await graduate(t.id, { outDir: held });
  const { sendingIdentity: id } = JSON.parse(readFileSync(join(held, 'company.json'), 'utf8'));
  assert.deepEqual([id.email, id.domain, id.heldNow], [email, email.split('@')[1], true]);
  assert.match(readFileSync(join(held, 'README.md'), 'utf8'), new RegExp(`## Sending identity[\\s\\S]*${email.replace(/\./g, '\\.')}`));

  // Once it let the mailbox go, the record is still there.
  await releaseSender(t.id, 'test over');
  const later = mkdtempSync(join(tmpdir(), 'pivot-grad-'));
  await graduate(t.id, { outDir: later });
  const again = JSON.parse(readFileSync(join(later, 'company.json'), 'utf8')).sendingIdentity;
  assert.deepEqual([again.email, again.heldNow], [email, false]);
});
