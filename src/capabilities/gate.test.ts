import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideGate, productCheck, refusedByShape, shapeChecks, teamCheck, type GateRepo } from './gate';

const AT = Date.parse('2026-11-29T12:00:00Z');
const repo = (over: Partial<GateRepo> = {}): GateRepo => ({
  full_name: 'yc-software/qm', description: 'Multiplayer agent harness for teams', topics: ['ai', 'assistant', 'harness'], stars: 16053,
  license_spdx: 'MIT', license_class: 'permissive', pushed_at: '2026-11-28T00:00:00Z', stars_per_day: 130, growth_source: 'age', ...over,
});
const README = '# QM\n\nA multiplayer agent harness for teams.\n\n## Setup\n\nTell your coding agent to deploy it, or run `docker compose up`.\n\n```sh\nnpm install\n```\n'.padEnd(800, ' more text');

test('a proven, maintained, permissive team product is admitted, with every check recorded', () => {
  const d = decideGate(repo(), { readme: README, contributors: 2 }, AT);
  assert.equal(d.verdict, 'admitted');
  assert.deepEqual(d.checks.map((c) => [c.name, c.ok]), [['licence', true], ['shape', true], ['activity', true], ['adoption', true], ['team', true], ['product', true]]);
  assert.deepEqual(d.reasons, []);
  assert.equal(d.at, new Date(AT).toISOString());
});

test('an awesome list is refused on its metadata, before anything is read', () => {
  const awesome = repo({ full_name: 'sindresorhus/awesome', description: '😎 Awesome lists about all kinds of interesting topics', topics: ['awesome', 'awesome-list', 'lists'], stars: 544971, license_spdx: 'CC0-1.0', license_class: 'restricted' });
  assert.ok(refusedByShape(awesome, AT));
  const d = decideGate(awesome, {}, AT);
  assert.equal(d.verdict, 'refused');
  assert.match(d.reasons[0], /to read, not to run/);
});

test('tutorials, courses, dotfiles and curated lists are refused by name, description or topic', () => {
  for (const r of [
    repo({ full_name: 'x/python-tutorials', topics: [] }),
    repo({ full_name: 'x/tool', description: 'A curated list of resources for MLOps', topics: [] }),
    repo({ full_name: 'x/dotfiles', topics: [] }),
    repo({ full_name: 'x/thing', topics: ['course'] }),
    repo({ full_name: 'x/system-design-handbook', topics: [] }),
  ])
    assert.ok(refusedByShape(r, AT), r.full_name);
  // A product whose name happens to contain a refused word as part of a longer one is not refused.
  for (const r of [repo({ full_name: 'scikit-learn/scikit-learn' }), repo({ full_name: 'x/guidance' }), repo({ full_name: 'x/notesnook' })]) assert.ok(!refusedByShape(r, AT), r.full_name);
});

test('forks, archived projects, no licence, stale pushes and too few stars are refused, each with its reason', () => {
  const cases: [Partial<GateRepo>, RegExp][] = [
    [{ is_fork: true }, /fork/i],
    [{ archived: true }, /archived/i],
    [{ license_spdx: null, license_class: 'none' }, /no licence/i],
    [{ pushed_at: '2026-06-01T00:00:00Z' }, /not actively maintained/],
    [{ stars: 400 }, /adoption not yet shown/],
    [{ stars: 3000, stars_per_day: 0.02, growth_source: 'stargazers' }, /stalled/],
  ];
  for (const [over, why] of cases) {
    const d = decideGate(repo(over), { readme: README, contributors: 3 }, AT);
    assert.equal(d.verdict, 'refused', JSON.stringify(over));
    assert.ok(d.reasons.some((r) => why.test(r)), `${JSON.stringify(over)}: ${d.reasons.join(' | ')}`);
  }
});

test('a big project with slow recent growth is not called stalled', () => {
  assert.equal(shapeChecks(repo({ stars: 60_000, stars_per_day: 0.05 }), AT).find((c) => c.name === 'adoption')?.ok, true);
});

test('a restricted licence is admitted and marked for a person to read', () => {
  const d = decideGate(repo({ license_spdx: 'AGPL-3.0', license_class: 'restricted' }), { readme: README, contributors: 5 }, AT);
  assert.equal(d.verdict, 'admitted');
  assert.equal(d.checks.find((c) => c.name === 'licence')?.mark, 'restricted');
  assert.match(d.reasons[0], /AGPL-3.0 is restricted/);
});

test('one contributor is refused; unknown contributors and unknown growth refuse nothing', () => {
  assert.equal(teamCheck(1).ok, false);
  assert.equal(teamCheck(null).ok, null);
  assert.equal(decideGate(repo({ stars_per_day: null }), { readme: README, contributors: null }, AT).verdict, 'admitted');
  assert.equal(decideGate(repo(), { readme: README, contributors: 1 }, AT).verdict, 'refused');
});

test('without the README read, a project that passed the metadata waits; with no README at all it is refused', () => {
  assert.equal(decideGate(repo(), {}, AT).verdict, 'pending');
  assert.equal(decideGate(repo(), { readme: null }, AT).verdict, 'refused');
});

test('the product check: a README of links is a list; setup steps or code make a product', () => {
  const links = Array.from({ length: 60 }, (_, i) => `- [Thing ${i}](https://example.com/${i}) - a thing`).join('\n');
  assert.equal(productCheck(`# Awesome things\n\n${links}`).ok, false);
  assert.equal(productCheck('# Notes\n\nSome thoughts about software, at length. '.repeat(30)).ok, false);
  assert.equal(productCheck('# Tool\n\n## Installation\n\npip install tool\n'.padEnd(500, '.')).ok, true);
  // A checklist of features with doc links is not a list of links.
  const features = Array.from({ length: 30 }, (_, i) => `- [x] Feature ${i}. [Docs](https://example.com/${i})`).join('\n');
  assert.equal(productCheck(`# Platform\n\n${features}\n\n## Getting started\n\ndocker compose up`).ok, true);
});
