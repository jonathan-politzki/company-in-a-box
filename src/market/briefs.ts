import { randomBytes } from 'node:crypto';
import { all, now, one, run } from '../core/db';
import { escapeHtml as esc } from './page-template';
import type { Source } from '../company/runs/explorations';
import type { Prospect, Variant } from '../core/types';
import { pageUrl } from './links';

export const briefId = () => 'm_' + randomBytes(20).toString('hex');
export const excerpt = (text: string) => text.split(/\s+/).slice(0, 12).join(' ') + (text.split(/\s+/).length > 12 ? '…' : '');
export async function evidenceFor(testId: string, p: Pick<Prospect, 'domain' | 'email'>) {
  const domain = p.domain?.toLowerCase().replace(/^www\./, '');
  const mail = p.email?.trim().toLowerCase().split('@')[1];
  if (!domain || !mail || !(mail === domain || mail.endsWith('.' + domain))) return;
  const source = await one<Source>('SELECT * FROM run_sources WHERE test_id=? AND domain=?', testId, domain);
  if (!source || Date.parse(source.published) < Date.now() - 90 * 86400000) return;
  return excerpt(source.quote);
}

// Thompson sampling with a uniform Beta(1,1) prior. Limit history to bound
// work and avoid rewarding old pitches long after buyer needs have changed.
type Arm = { id: string; wins: number; trials: number };
export function drawArm(arms: Arm[], random = Math.random) {
  const gamma = (n: number) => {
    let total = 0;
    for (let i = 0; i < n; i++) total -= Math.log(Math.max(Number.MIN_VALUE, random()));
    return total;
  };
  let best = -1,
    choice = '';
  for (const a of arms) {
    const x = gamma(a.wins + 1),
      y = gamma(a.trials - a.wins + 1);
    const score = x / (x + y);
    if (score > best) {
      choice = a.id;
      best = score;
    }
  }
  return choice;
}
export async function openingPicker(testId: string, variants: Variant[]) {
  const history = await all<Arm>(
    `WITH recent AS (
    SELECT variant_id,prospect_id,test_id,sent_at FROM messages
    WHERE test_id=? AND status='sent' AND direction='out'
    ORDER BY sent_at DESC LIMIT 500)
    SELECT variant_id AS id,COUNT(*)::int AS trials, COUNT(*) FILTER (WHERE
      EXISTS(SELECT 1 FROM company_calls c WHERE c.test_id=m.test_id AND c.prospect_id=m.prospect_id AND c.state='booked')
      OR EXISTS(SELECT 1 FROM messages r WHERE r.test_id=m.test_id AND r.prospect_id=m.prospect_id AND r.direction='in'
        AND r.classification='positive' AND r.created_at>=m.sent_at))::int AS wins
    FROM recent m GROUP BY variant_id`,
    testId,
  );
  const arms = variants.map((v) => history.find((h) => h.id === v.id) ?? { id: v.id, trials: 0, wins: 0 });
  const cold = arms.filter((a) => !a.trials);
  return () => {
    const id = cold.shift()?.id ?? drawArm(arms);
    return variants.find((v) => v.id === id)!;
  };
}

export async function publicBrief(token: string, count: boolean) {
  if (!/^m_[a-f0-9]{40}$/.test(token)) return;
  const s = await one<Source & { slug: string }>(
    `SELECT s.*,pg.slug FROM messages m
    JOIN prospects p ON p.id=m.prospect_id AND p.test_id=m.test_id
    JOIN run_sources s ON s.test_id=m.test_id AND s.domain=regexp_replace(lower(p.domain),'^www[.]','')
    JOIN company_runs c ON c.test_id=m.test_id
    JOIN tests t ON t.id=m.test_id
    JOIN pages pg ON pg.id=c.published_page AND pg.test_id=t.id
    WHERE m.id=? AND m.status='sent' AND m.direction='out' AND c.ends_at>?
      AND pg.status<>'retired' AND t.kind='population' AND t.status<>'concluded'`,
    token,
    now(),
  );
  if (!s || !s.url.startsWith('https://')) return;
  if (count) await run('UPDATE messages SET brief_viewed_at=? WHERE id=? AND brief_viewed_at IS NULL', now(), token);
  const link = pageUrl(s.slug) + '?m=' + token;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>A pilot for ${esc(s.domain)}</title>
<style>body{max-width:44rem;margin:5vh auto;padding:0 6vw;background:#f9f8f2;color:#192d27;font:1.1rem/1.5 system-ui}section{border-top:1px solid #a6b7ac;padding:1.1rem 0}h1{font:normal clamp(2rem,7vw,3.5rem)/1.1 Georgia;overflow-wrap:anywhere}h2{font-size:1.15rem}a,small{color:#086051}blockquote{font:1.4rem/1.4 Georgia;margin:1em 0;overflow-wrap:anywhere}footer a{display:inline-block;background:#12594c;color:white;padding:.8rem 1.2rem;border-radius:.4rem;text-decoration:none}</style>
<main><small>FIELD NOTE &nbsp; / &nbsp; PROPOSED PILOT</small><h1>One small test for ${esc(s.domain)}</h1>
<section><h2>01 &nbsp; What caught our attention</h2><blockquote>“${esc(s.quote)}”</blockquote><a rel="noreferrer" href="${esc(s.url)}">Original source · ${esc(s.published.slice(0, 10))}</a></section>
<section><h2>02 &nbsp; First pass</h2>${esc(s.action)}</section>
<section><h2>03 &nbsp; A small trial</h2>Pick five recent examples. Remove private details. Have one person work through each example both ways, keeping the current process as a fallback.</section>
<section><h2>04 &nbsp; How to decide</h2>Record minutes, corrections and exceptions for each pair. Continue only if the new process saves time without increasing corrections. Review every exception together.</section>
<footer><a href="${esc(link)}">See the offer and book a walkthrough →</a></footer></main></html>`;
}
