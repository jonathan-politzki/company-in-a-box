import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtOnDisclosure, escapeHtml, forOwnDomain, renderNotice, renderPage, themeFor, type PageCopy } from './page-template';

const sampleCopy: PageCopy = {
  productName: 'Ledgerline',
  headline: 'Close the month without chasing receipts',
  subheadline: 'A tool that would collect missing receipts from your team before month end. For finance leads at small agencies.',
  benefits: [
    { title: 'No more reminder emails', detail: 'It would ask each person for exactly what is missing.' },
    { title: 'One place to look', detail: 'Every open item would sit in one list.' },
    { title: 'A calmer close', detail: 'You would see what is outstanding days earlier.' },
  ],
  howItWorks: [
    { title: 'Connect your card feed', detail: 'It would read transactions as they post.' },
    { title: 'Let it ask', detail: 'It would message the spender for the receipt.' },
  ],
  faq: [
    { question: 'Does this exist yet?', answer: 'No. It is an idea being explored.' },
    { question: 'What will it cost?', answer: 'Not decided yet.' },
  ],
  ctaLabel: 'Request early access',
  formQuestion: 'How do you collect receipts today?',
};

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('every string in the copy is escaped', () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(1)>"\'';
  const copy: PageCopy = {
    productName: evil,
    headline: evil,
    subheadline: evil,
    benefits: [{ title: evil, detail: evil }],
    howItWorks: [{ title: evil, detail: evil }],
    faq: [{ question: evil, answer: evil }],
    ctaLabel: evil,
    formQuestion: evil,
  };
  const html = renderPage(copy, { testSlug: 't', pageSlug: 't-v1', operator: evil });
  assert.equal(html.match(/<script/g)?.length, 1, 'only the template script');
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('alert(1)</script>'));
  assert.ok(!/onerror=alert\(1\)>/.test(html.replace(/&[a-z0-9#]+;/g, '')) || !html.includes('<img'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  // A quote can never close an attribute.
  assert.ok(!/content="[^"]*"[^>]*onerror/.test(html));
  assert.equal(escapeHtml(`&<>"'\``), '&amp;&lt;&gt;&quot;&#39;&#96;');
});

test('the page is one self-contained document with a labelled form', () => {
  const html = renderPage(sampleCopy, { testSlug: 'receipts', pageSlug: 'receipts-v1' });
  assert.match(html, /^<!doctype html>/);
  assert.ok(!/https?:\/\//.test(html), 'no absolute URLs at all');
  assert.ok(!/\b(src|href)="(?!#|data:,|\/p\/)/.test(html), 'no external resources');
  assert.ok(!/@import|url\(/.test(html));
  assert.ok(!/ style="/.test(html), 'no inline style attributes (the policy would block them)');
  assert.equal(html.match(/<style>/g)?.length, 1);
  assert.match(html, /<form id="request" method="post" action="\/p\/receipts-v1\/signup">/);
  assert.match(html, /<label for="email">/);
  assert.match(html, /<label for="answer">How do you collect receipts today\?/);
  assert.match(html, /name="ref_code_2"[^>]*tabindex="-1"/);
  assert.match(html, /noindex/);
  assert.match(html, /not built or for sale yet/);
  assert.match(html, /used only to contact you about Ledgerline/);
  assert.match(html, /prefers-color-scheme:dark/);
});

test('the look depends only on the test slug, and differs between tests', () => {
  assert.deepEqual(themeFor('receipts'), themeFor('receipts'));
  const accents = new Set(['receipts', 'dog-walker-invoices', 'ai-notes', 'fleet-fuel', 'clinic-intake'].map((s) => themeFor(s).light.accent));
  assert.ok(accents.size >= 4);
});

test('text contrast holds for every hue in light and dark', () => {
  // themeFor hashes the slug; walk enough slugs to cover the hue wheel.
  const seen = new Set<number>();
  for (let i = 0; i < 4000 && seen.size < 360; i++) {
    const th = themeFor(`slug-${i}`);
    if (seen.has(th.hue)) continue;
    seen.add(th.hue);
    for (const p of [th.light, th.dark]) {
      assert.ok(contrast(p.ink, p.paper) >= 7, `ink on paper, hue ${th.hue}`);
      assert.ok(contrast(p.muted, p.paper) >= 4.5, `muted on paper, hue ${th.hue}`);
      assert.ok(contrast(p.muted, p.panel) >= 4.5, `muted on panel, hue ${th.hue}`);
      assert.ok(contrast(p.onAccent, p.accent) >= 4.5, `text on accent, hue ${th.hue}: ${contrast(p.onAccent, p.accent)}`);
      assert.ok(contrast(p.accent, p.paper) >= 4.5, `accent on paper, hue ${th.hue}: ${contrast(p.accent, p.paper)}`);
      assert.ok(contrast(th.button, p.accent) >= 3, `button edge on accent, hue ${th.hue}: ${contrast(th.button, p.accent)}`);
    }
    assert.ok(contrast(th.fieldInk, th.field) >= 7);
    assert.ok(contrast(th.buttonInk, th.button) >= 7);
  }
  assert.ok(seen.size > 300);
});

test('the notice page escapes its text too', () => {
  const html = renderNotice({ testSlug: 't', productName: '<b>x</b>', heading: '<script>1</script>', message: '"><script>', backHref: '/p/t', backLabel: 'Back' });
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('<b>'));
});

test('on its own domain the form posts to /signup and nothing else changes', () => {
  const html = renderPage(sampleCopy, { testSlug: 'receipts', pageSlug: 'receipts-v1' });
  const own = forOwnDomain(html, 'receipts-v1');
  assert.match(own, /<form id="request" method="post" action="\/signup">/);
  assert.ok(!own.includes('/p/receipts-v1'));
  assert.equal(own.replace('action="/signup"', 'action="/p/receipts-v1/signup"'), html);
  const block = (doc: string, tag: string) => doc.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))![1];
  assert.equal(block(own, 'style'), block(html, 'style'));
  assert.equal(block(own, 'script'), block(html, 'script'));
  // A page that is not ours to rewrite, or another page's slug, is left as it is.
  assert.equal(forOwnDomain('<p>x</p>', 'receipts-v1'), '<p>x</p>');
  assert.equal(forOwnDomain(html, 'other-v1'), html);
});

test('only the first form is rewritten, so copy can never smuggle a second one in', () => {
  const copy = { ...sampleCopy, headline: '<form id="request" method="post" action="/p/t-v1/signup">' };
  const own = forOwnDomain(renderPage(copy, { testSlug: 't', pageSlug: 't-v1' }), 't-v1');
  assert.equal(own.match(/<form/g)?.length, 1);
});

test('builtOn adds the open-source disclosure with an escaped link, and only for a github.com address', () => {
  const base = { productName: 'Steady<vec>', headline: 'h', subheadline: 's', benefits: [], howItWorks: [], faq: [], ctaLabel: 'Request early access', formQuestion: '' };
  const html = renderPage(base, { testSlug: 't', pageSlug: 't-v1', builtOn: { name: 'acme/vector-base', url: 'https://github.com/acme/vector-base' } });
  assert.ok(html.includes('<p class="built" id="built-on">Steady&lt;vec&gt; is built on the open-source project <a href="https://github.com/acme/vector-base" rel="noopener noreferrer nofollow">acme/vector-base</a>. It is an independent offering: it is not affiliated with, sponsored by or endorsed by the vector-base project or its maintainers.</p>'));
  assert.ok(html.indexOf('id="built-on"') < html.indexOf('<form'), 'it is said before the form, not only in the small print');
  assert.equal(builtOnDisclosure('X', 'a/b').before, 'X is built on the open-source project ');
  for (const url of ['http://github.com/a/b', 'https://github.com.evil.example/a/b', 'https://github.com/a/b"onmouseover="x', 'javascript:alert(1)', 'https://github.com/a']) {
    assert.throws(() => renderPage(base, { testSlug: 't', pageSlug: 't-v1', builtOn: { name: 'a/b', url } }), /github\.com URL/, url);
  }
  assert.ok(!renderPage(base, { testSlug: 't', pageSlug: 't-v1' }).includes('built-on'));
});
