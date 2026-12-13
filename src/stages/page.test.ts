import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getActiveHypothesis, getTest, insert, newId, now, run, update } from '../core/db';
import type { PageCopy } from '../market/page-template';
import type { Page, Test } from '../core/types';
import { draft, newTest, pick, stageCtx } from './desk-testkit';
import { insertHypothesis } from './hypothesize';
import { honestyProblems, makePage, projectNameProblems, type PageDeps } from './page';

const copy = (over: Partial<PageCopy> = {}): PageCopy => ({
  productName: 'Ledgerline',
  headline: 'Close the month without chasing receipts',
  subheadline: 'A tool that would collect missing receipts before month end.',
  benefits: [
    { title: 'No reminder emails', detail: 'It would ask each person for what is missing.' },
    { title: 'One list', detail: 'Every open item would sit in one place.' },
    { title: 'A calmer close', detail: 'You would see what is outstanding earlier.' },
  ],
  howItWorks: [
    { title: 'Connect your card feed', detail: 'It would read transactions.' },
    { title: 'Let it ask', detail: 'It would message the spender.' },
  ],
  faq: [
    { question: 'Does this exist yet?', answer: 'No. It is an idea being explored.' },
    { question: 'What will it cost?', answer: 'Not decided yet.' },
  ],
  ctaLabel: 'Request early access',
  formQuestion: 'How do you collect receipts today?',
  ...over,
});

after(() => closeDb());

let seq = 0;
const setup = async (pain = 'Chasing receipts at month end') => (await getTest(await newTest('page', { hypothesis: draft({ pain }) })))!;
/** Retire the active hypothesis and write v2 in its place. */
const pivot = async (testId: string) => {
  await update('hypotheses', (await getActiveHypothesis(testId))!.id, { status: 'pivoted' });
  await insertHypothesis({ testId, parentId: null, draft: draft({ pain: 'A different pain' }) });
};
const ctxFor = (t: Test) => stageCtx(t.id);

function fake(...answers: (PageCopy | (() => Promise<PageCopy> | PageCopy))[]) {
  const calls: any[] = [];
  const deps: PageDeps = {
    generateJson: (async (opts: any) => {
      calls.push(opts);
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      return opts.schema.parse(typeof answer === 'function' ? await answer() : answer);
    }) as PageDeps['generateJson'],
  };
  return { deps, calls };
}

const pagesOf = (testId: string) => all<Page>('SELECT * FROM pages WHERE test_id = ? ORDER BY created_at, slug', testId);
const shape = async (testId: string) => (await pagesOf(testId)).map((p) => [p.slug, p.status]);

test('writes a draft page for the active hypothesis and moves on to prospects', async () => {
  const t = await setup();
  const { deps, calls } = fake(copy());
  const result = await makePage(deps)(await ctxFor(t));
  assert.equal(result.next, 'prospects');
  assert.deepEqual(calls.map((c) => [c.playbook, c.input.hypothesis.pain]), [['page', 'Chasing receipts at month end']]);
  const [p] = await pagesOf(t.id);
  assert.deepEqual(pick(p, 'status', 'slug', 'title', 'hypothesis_id'), { status: 'draft', slug: `${t.slug}-v1`, title: 'Ledgerline', hypothesis_id: (await getActiveHypothesis(t.id))!.id });
  assert.match(p.html, /Close the month without chasing receipts/);
  assert.match(p.html, new RegExp(`action="/p/${t.slug}-v1/signup"`));
});

test('markup in the hypothesis or the copy never becomes a tag', async () => {
  const t = await setup('<script>alert("pain")</script>');
  const evil = '<script>alert(1)</script>';
  const { deps } = fake(copy({ productName: evil, headline: `Stop ${evil}`, formQuestion: `"><img src=x onerror=alert(1)>` }));
  await makePage(deps)(await ctxFor(t));
  const [p] = await pagesOf(t.id);
  assert.equal(p.html.match(/<script/g)?.length, 1, 'only the template script');
  assert.ok(!p.html.includes('onerror=alert(1)>') && !p.html.includes('<img'));
  assert.ok(p.html.includes('&lt;script&gt;'));
});

test('running again does nothing when the active hypothesis already has a page', async () => {
  const t = await setup();
  const { deps, calls } = fake(copy());
  await makePage(deps)(await ctxFor(t));
  const before = await pagesOf(t.id);
  const again = await makePage(deps)(await ctxFor(t));
  assert.equal(again.next, 'prospects');
  assert.equal(calls.length, 1, 'the model is not called again');
  assert.deepEqual(await pagesOf(t.id), before);
});

test('a new hypothesis retires the earlier page and gets its own slug', async () => {
  const t = await setup();
  const { deps } = fake(copy());
  await makePage(deps)(await ctxFor(t));
  await update('pages', (await pagesOf(t.id))[0].id, { status: 'live' });
  await pivot(t.id);
  const result = await makePage(deps)(await ctxFor(t));
  assert.match(result.summary, /Retired 1 earlier page\./);
  assert.deepEqual(await shape(t.id), [[`${t.slug}-v1`, 'retired'], [`${t.slug}-v2`, 'draft']]);
});

test('a retired page for the same hypothesis is replaced under a fresh slug', async () => {
  const t = await setup();
  const { deps } = fake(copy());
  await makePage(deps)(await ctxFor(t));
  await update('pages', (await pagesOf(t.id))[0].id, { status: 'retired' });
  await makePage(deps)(await ctxFor(t));
  const pages = await pagesOf(t.id);
  assert.deepEqual(pages.map((p) => [p.slug, p.status]), [[`${t.slug}-v1`, 'retired'], [`${t.slug}-v1-2`, 'draft']]);
  assert.match(pages[1].html, new RegExp(`action="/p/${t.slug}-v1-2/signup"`), 'the form posts to the slug the page was stored under');
});

test('a failure in the model call leaves the old page serving, and the retry finishes the job', async () => {
  const t = await setup();
  await makePage(fake(copy()).deps)(await ctxFor(t));
  await update('pages', (await pagesOf(t.id))[0].id, { status: 'live' });
  await pivot(t.id);

  const broken = fake(() => {
    throw new Error('model unavailable');
  });
  await assert.rejects(makePage(broken.deps)(await ctxFor(t)), /model unavailable/);
  assert.deepEqual(await shape(t.id), [[`${t.slug}-v1`, 'live']], 'nothing was retired or written');

  const retry = fake(copy());
  await makePage(retry.deps)(await ctxFor(t));
  assert.deepEqual(await shape(t.id), [[`${t.slug}-v1`, 'retired'], [`${t.slug}-v2`, 'draft']]);
  // And a third run, after the crash-and-retry, changes nothing.
  await makePage(retry.deps)(await ctxFor(t));
  assert.equal(retry.calls.length, 1);
  assert.equal((await pagesOf(t.id)).length, 2);
});

test('nothing is written or retired while the model is being called', async () => {
  const t = await setup();
  await makePage(fake(copy()).deps)(await ctxFor(t));
  await pivot(t.id);
  let during: unknown;
  const { deps } = fake(async () => {
    during = await shape(t.id);
    return copy();
  });
  await makePage(deps)(await ctxFor(t));
  assert.deepEqual(during, [[`${t.slug}-v1`, 'draft']]);
});

test('two attempts at once end with one page', async () => {
  const t = await setup();
  const a = fake(copy());
  const b = fake(copy({ productName: 'Other name' }));
  const results = await Promise.all([makePage(a.deps)(await ctxFor(t)), makePage(b.deps)(await ctxFor(t))]);
  assert.deepEqual(results.map((r) => r.next), ['prospects', 'prospects']);
  assert.deepEqual(await shape(t.id), [[`${t.slug}-v1`, 'draft']]);
  assert.equal(results.filter((r) => /already exists/.test(r.summary)).length, 1, 'the second attempt uses the first one\'s page');
});

test('a page written by another attempt during the model call is the result', async () => {
  const t = await setup();
  const hyp = (await getActiveHypothesis(t.id))!;
  const { deps } = fake(async () => {
    await insert('pages', { id: newId('pg'), test_id: t.id, hypothesis_id: hyp.id, slug: `${t.slug}-v1`, title: 'First', html: '<p>first</p>', status: 'live', created_at: now() });
    return copy();
  });
  const ctx = await ctxFor(t);
  const result = await makePage(deps)(ctx);
  assert.equal(result.next, 'prospects');
  assert.match(result.summary, new RegExp(`already exists at .*/p/${t.slug}-v1`));
  const pages = await pagesOf(t.id);
  assert.deepEqual(pages.map((p) => [p.slug, p.status, p.title]), [[`${t.slug}-v1`, 'live', 'First']], 'it was neither replaced nor retired');
  assert.ok(ctx.lines.some((l) => /another attempt/.test(l)));
});

test('a slug held by another test is left alone and the next name is used', async () => {
  const other = await setup();
  const t = await setup();
  await insert('pages', { id: newId('pg'), test_id: other.id, hypothesis_id: null, slug: `${t.slug}-v1`, title: 'Theirs', html: '<p>theirs</p>', status: 'live', created_at: now() });
  await makePage(fake(copy()).deps)(await ctxFor(t));
  assert.deepEqual(await shape(t.id), [[`${t.slug}-v1-2`, 'draft']]);
  assert.deepEqual(await shape(other.id), [[`${t.slug}-v1`, 'live']]);
});

test('dishonest copy is sent back once; a second dishonest draft pauses the test with no page', async () => {
  const bad = copy({ subheadline: 'Trusted by 500 teams. Only $49 per month.' });
  assert.ok(honestyProblems(bad).length >= 2);
  assert.deepEqual(honestyProblems(copy()), []);

  const t1 = await setup();
  const fixed = fake(bad, copy());
  await makePage(fixed.deps)(await ctxFor(t1));
  assert.equal(fixed.calls.length, 2);
  assert.ok(fixed.calls[1].input.fixTheseProblems.length >= 2);
  assert.equal((await pagesOf(t1.id)).length, 1);

  const t2 = await setup();
  const stubborn = fake(bad);
  const result = await makePage(stubborn.deps)(await ctxFor(t2));
  assert.equal(result.next, 'page');
  assert.match(result.pause ?? '', /honesty rules twice/);
  assert.equal(stubborn.calls.length, 2, 'it does not keep asking');
  assert.equal((await pagesOf(t2.id)).length, 0);
});

test('with no hypothesis it goes back to write one', async () => {
  const t = await setup();
  await update('hypotheses', (await getActiveHypothesis(t.id))!.id, { status: 'killed' });
  const { deps, calls } = fake(copy());
  const result = await makePage(deps)(await ctxFor(t));
  assert.equal(result.next, 'hypothesize');
  assert.equal(calls.length, 0);
});

// --- A repo test: the page says what it is built on and that it is independent.

async function repoSetup(fullName = `vecorg/vectorbase${++seq}`, url?: string) {
  const t = await setup('Upgrades break production');
  const repoId = newId('rp');
  await insert('repos', {
    id: repoId, full_name: fullName, url: url ?? `https://github.com/${fullName}`, description: 'A vector <b>database</b>', topics_json: '[]', stars: 9000,
    license_spdx: 'Apache-2.0', license_class: 'permissive', owner_type: 'Organization', status: 'candidate', first_seen_at: now(), fetched_at: now(),
  });
  await run("UPDATE tests SET kind = 'repo', repo_id = ? WHERE id = ?", repoId, t.id);
  return { t: (await getTest(t.id))!, fullName };
}

test('the page of a repo test states what it is built on, links to it, and says it is independent, whatever the model wrote', async () => {
  const { t, fullName } = await repoSetup();
  // The model says nothing about the project at all.
  const { deps, calls } = fake(copy({ productName: 'Steadyvec' }));
  const result = await makePage(deps)(await ctxFor(t));
  assert.equal(result.next, 'prospects');
  assert.equal(calls[0].input.builtOnProject.full_name, fullName);
  assert.equal(calls[0].input.builtOnProject.licence, 'Apache-2.0');

  const [page] = await pagesOf(t.id);
  const name = fullName.split('/')[1];
  assert.ok(page.html.includes(`Steadyvec is built on the open-source project <a href="https://github.com/${fullName}" rel="noopener noreferrer nofollow">${fullName}</a>.`));
  assert.ok(page.html.includes(`It is an independent offering: it is not affiliated with, sponsored by or endorsed by the ${name} project or its maintainers.`));
  assert.equal(page.html.split('is not affiliated with').length - 1, 2, 'under the subheadline and again at the foot');
  assert.ok(!/<img|<svg|<picture|background-image/i.test(page.html), 'no image, so no logo');
  assert.equal(page.html.match(/href="https?:[^"]*"/g)!.every((h) => h === `href="https://github.com/${fullName}"`), true, 'the only outside link is the project');
});

test('a product named after the project is sent back; twice and the test is paused with no page', async () => {
  const { t, fullName } = await repoSetup('mem0ai/mem0');
  const first = fake(copy({ productName: 'Mem0 Cloud' }), copy({ productName: 'Recallbase' }));
  assert.equal((await makePage(first.deps)(await ctxFor(t))).next, 'prospects');
  assert.equal(first.calls.length, 2);
  assert.match(first.calls[1].input.fixTheseProblems[0], /uses the name of the open-source project \(mem0\)/);
  assert.ok((await pagesOf(t.id))[0].html.includes(`>${fullName}</a>`));

  const second = await repoSetup('mem0ai/mem0-two');
  const stuck = fake(copy({ productName: 'mem0-two hosting' }), copy({ productName: 'Mem0ai Managed' }));
  const result = await makePage(stuck.deps)(await ctxFor(second.t));
  assert.match(result.pause!, /uses the name of the open-source project/);
  assert.equal((await pagesOf(second.t.id)).length, 0);
});

test('projectNameProblems: the name in any spelling, an organisation owner, short names as whole words only', () => {
  const p = (productName: string, full_name: string, owner_type = 'Organization') => projectNameProblems({ productName }, { full_name, owner_type }).length > 0;
  assert.ok(p('Mem0', 'mem0ai/mem0'));
  assert.ok(p('Lang-Chain Hosted', 'langchain-ai/langchain'));
  assert.ok(p('HashiCorp Runner', 'hashicorp/nomad'));
  assert.ok(!p('Jane Runner', 'janedoe/nomad', 'User'), 'a person\'s handle is not a brand');
  assert.ok(p('uv cloud', 'astral-sh/uv'));
  assert.ok(!p('Juvenile', 'astral-sh/uv'), 'two letters inside another word are not the project\'s name');
  assert.ok(!p('Steadyvec', 'vecorg/vectorbase'));
});

test('a repo test whose project row is missing gets no page', async () => {
  const t = await setup();
  await run("UPDATE tests SET kind = 'repo', repo_id = 'rp_missing' WHERE id = ?", t.id);
  const { deps, calls } = fake(copy());
  const result = await makePage(deps)(await ctxFor(t));
  assert.equal(calls.length, 0);
  assert.match(result.pause!, /must say which open-source project it is built on/);
  assert.equal((await pagesOf(t.id)).length, 0);
});

test('a project whose stored URL is not a plain github.com address never becomes a link: nothing is written', async () => {
  const { t } = await repoSetup(`evil/project${++seq}`, 'javascript:alert(1)');
  const { deps } = fake(copy({ productName: 'Steadyvec' }));
  await assert.rejects(makePage(deps)(await ctxFor(t)), /needs a name and a github.com URL/);
  assert.equal((await pagesOf(t.id)).length, 0);
});

test('an ordinary test\'s page carries no project line', async () => {
  const t = await setup();
  const { deps, calls } = fake(copy());
  await makePage(deps)(await ctxFor(t));
  assert.ok(!('builtOnProject' in calls[0].input));
  assert.ok(!(await pagesOf(t.id))[0].html.includes('open-source project'));
});
