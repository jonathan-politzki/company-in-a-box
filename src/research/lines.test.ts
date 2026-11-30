import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planTeam, TEAM, type BudgetPolicy } from './lines';

const policy: BudgetPolicy = { shareOfTestBudget: 0.45, maxUsd: 2.5, keepForLaterUsd: 1, synthesisUsd: 0.25, minTeamUsd: 1 };
const sum = (xs: { budgetUsd: number }[]) => Math.round(xs.reduce((s, x) => s + x.budgetUsd, 0) * 100) / 100;

test('the shares of the team lines add up to one', () => {
  assert.equal(Math.round(TEAM.reduce((s, l) => s + l.share, 0) * 1000) / 1000, 1);
});

test('a $5 test: the pass may use 45%, the brief is held back, the four lines share the rest', () => {
  const p = planTeam({ budgetUsd: 5, remainingUsd: 5, policy });
  assert.equal(p.mode, 'team');
  assert.equal(p.synthesisUsd, 0.25);
  assert.equal(p.linesUsd, 2);
  assert.deepEqual(p.lines.map((l) => [l.spec.line, l.budgetUsd]), [['market_map', 0.6], ['buyers', 0.6], ['changes', 0.4], ['building_blocks', 0.4]]);
});

test('the cap holds on a large budget, and the reserve for later stages is never touched', () => {
  assert.equal(planTeam({ budgetUsd: 100, remainingUsd: 100, policy }).linesUsd, 2.25);
  const low = planTeam({ budgetUsd: 5, remainingUsd: 2.2, policy });
  assert.ok(sum(low.lines) + low.synthesisUsd <= 1.2 + 1e-9);
});

test('too little for a team: one general line', () => {
  const p = planTeam({ budgetUsd: 2, remainingUsd: 2, policy });
  assert.equal(p.mode, 'single');
  assert.deepEqual(p.lines.map((l) => l.spec.line), ['general']);
  assert.equal(p.lines[0].spec.playbook, 'research');
});

test('a rerun keeps its mode, runs only the missing lines and never gives a line more than its first share', () => {
  const p = planTeam({ budgetUsd: 5, remainingUsd: 3.8, policy, spentByPassUsd: 1.2, mode: 'team', done: ['market_map', 'buyers'] });
  assert.equal(p.mode, 'team');
  assert.deepEqual(p.lines.map((l) => l.spec.line), ['changes', 'building_blocks']);
  for (const l of p.lines) assert.ok(l.budgetUsd <= 0.4 + 1e-9);
  // A pass that started as a single agent stays one, even with more money now.
  assert.equal(planTeam({ budgetUsd: 50, remainingUsd: 50, policy, mode: 'single' }).mode, 'single');
  assert.deepEqual(planTeam({ budgetUsd: 2, remainingUsd: 2, policy, mode: 'single', done: ['general'] }).lines, []);
});
