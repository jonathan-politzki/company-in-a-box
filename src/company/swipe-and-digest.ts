// Unified Morning Swipe Deck, HMAC-SHA256 two-step mobile `/os/review` page, taste-memory training
// on left-swipe skip reasons, and the 08:45 Above-the-Line daily executive digest.

import { studyModeLive } from '../market/studies';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../core/config';
import { all, count, insert, newId, now, one, run, tx, update } from '../core/db';
import { decide } from '../core/gate';
import { escapeHtml } from '../market/page-template';
import { dispatchApprovedSwipeItem } from './dispatcher';

export type SwipeDecision = 'approve' | 'skip' | 'later';

export interface UnifiedSwipeCard {
  id: string;
  source: 'swipe_item' | 'pivot_approval';
  testId: string | null;
  companyName: string;
  companySlug: string | null;
  agentSlug: string | null;
  kind: string;
  channel: string;
  recipient: string | null;
  title: string;
  body: string;
  why: string;
  evidenceUrl: string | null;
  createdAt: string;
}

export async function getUnifiedSwipeDeck(workspaceId: string, limit = 50): Promise<UnifiedSwipeCard[]> {
  const [items, approvals] = await Promise.all([
    all<any>(
      `SELECT s.*, t.slug AS company_slug, COALESCE(b.display_name, t.slug) AS company_name, a.slug AS agent_slug
         FROM swipe_items s
         JOIN tests t ON t.id = s.test_id
         LEFT JOIN company_blueprints b ON b.test_id = s.test_id
         LEFT JOIN company_agents a ON a.id = s.agent_id
        WHERE s.workspace_id = ? AND s.status = 'waiting'
        ORDER BY (s.kind = 'reply_booking') DESC, s.created_at DESC
        LIMIT ?`,
      workspaceId,
      limit,
    ),
    all<any>(
      `SELECT ap.*, t.slug AS company_slug, COALESCE(b.display_name, t.slug, 'Workspace') AS company_name
         FROM approvals ap
         LEFT JOIN tests t ON t.id = ap.test_id
         LEFT JOIN company_blueprints b ON b.test_id = ap.test_id
        WHERE ap.workspace_id = ? AND ap.status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM swipe_items s WHERE s.approval_id = ap.id AND s.status = 'waiting')
        ORDER BY ap.created_at DESC
        LIMIT ?`,
      workspaceId,
      limit,
    ),
  ]);

  const cards: UnifiedSwipeCard[] = [
    ...items.map(
      (s): UnifiedSwipeCard => ({
        id: s.id,
        source: 'swipe_item',
        testId: s.test_id,
        companyName: s.company_name,
        companySlug: s.company_slug,
        agentSlug: s.agent_slug ?? null,
        kind: s.kind,
        channel: s.channel,
        recipient: s.recipient,
        title: s.title,
        body: s.body,
        why: s.why,
        evidenceUrl: s.evidence_url,
        createdAt: s.created_at,
      }),
    ),
    ...approvals.map(
      (ap): UnifiedSwipeCard => ({
        id: `ap:${ap.id}`,
        source: 'pivot_approval',
        testId: ap.test_id,
        companyName: ap.company_name,
        companySlug: ap.company_slug ?? null,
        agentSlug: null,
        kind: ap.kind,
        channel: ap.kind === 'send_batch' ? 'email_batch' : ap.kind,
        recipient: null,
        title: `${ap.kind.replace(/_/g, ' ').toUpperCase()}`,
        body: ap.summary,
        why: 'Held by Company in a Box outbound / spend approval gate.',
        evidenceUrl: null,
        createdAt: ap.created_at,
      }),
    ),
  ];

  return cards.slice(0, limit);
}

/**
 * The same rule as the dashboard (POST /api/approvals/:id/approve), for every way a card can be approved here:
 * spending and a playbook change are shared by every workspace, so only the operator approves them, and never
 * from a phone link, a text or a call. Saying no is always allowed, as it is in the dashboard.
 */
function mayApprove(kind: string, operator: boolean): void {
  if (kind === 'send_batch') return;
  if (!operator) throw new Error(`Only the operator can approve a ${kind.replace('_', ' ')}. Approve it in the dashboard.`);
  if (kind === 'spend' && !studyModeLive()) throw new Error('Set PIVOT_STUDY_MODE=live to recruit real people.');
}

/** Execute a swipe decision (`approve`, `skip`, or `later`) and train company memory on edits or skip reasons! */
export async function decideSwipeCard(
  workspaceId: string,
  cardId: string,
  decision: SwipeDecision,
  opts: { reason?: string; editedBody?: string; /** True only for the signed-in operator of this installation. */ operator?: boolean } = {},
) {
  if (cardId.startsWith('ap:')) {
    const approvalId = cardId.slice(3);
    const ap = await one<{ id: string; workspace_id: string; test_id: string | null; status: string; kind: string }>(
      'SELECT id, workspace_id, test_id, status, kind FROM approvals WHERE id = ? AND workspace_id = ?',
      approvalId,
      workspaceId,
    );
    if (!ap) throw new Error(`No approval ${approvalId}`);
    if (decision === 'later') return { id: cardId, status: 'later' as const };
    if (decision === 'approve') mayApprove(ap.kind, opts.operator === true);
    await decide(approvalId, decision === 'approve' ? 'approved' : 'rejected', opts.reason?.trim() || undefined);
    if (decision === 'skip' && opts.reason?.trim() && ap.test_id) {
      await insert('company_memories', {
        id: newId('mem'),
        workspace_id: workspaceId,
        test_id: ap.test_id,
        agent_slug: null,
        kind: 'swipe_feedback',
        rule_text: `Operator rejected batch/spend: ${opts.reason.trim().slice(0, 400)}`,
        source: 'tinder_swipe',
        created_at: now(),
      });
    }
    return { id: cardId, status: decision === 'approve' ? ('approved' as const) : ('skipped' as const) };
  }

  const item = await one<any>('SELECT * FROM swipe_items WHERE id = ? AND workspace_id = ?', cardId, workspaceId);
  if (!item) throw new Error(`No swipe item ${cardId}`);
  if (item.status !== 'waiting' && item.status !== 'later') {
    return { id: item.id, status: item.status as 'approved' | 'skipped' | 'later' };
  }

  if (decision === 'later') {
    // Move created_at slightly earlier so it drops to the bottom of the current deck without losing waiting status.
    await update('swipe_items', item.id, { created_at: new Date(0).toISOString() });
    return { id: item.id, status: 'waiting' as const, deferred: true };
  }

  // A card tied to an approval decides that approval too, so it answers to the same rule, before anything is written.
  if (item.approval_id && decision === 'approve') {
    const linked = await one<{ kind: string }>('SELECT kind FROM approvals WHERE id = ?', item.approval_id);
    if (linked) mayApprove(linked.kind, opts.operator === true);
  }

  const agent = item.agent_id ? await one<{ id: string; slug: string }>('SELECT id, slug FROM company_agents WHERE id = ?', item.agent_id) : undefined;
  const edited = opts.editedBody?.trim() && opts.editedBody.trim() !== item.body.trim() ? opts.editedBody.trim() : null;
  const reason = opts.reason?.trim().slice(0, 400) || null;

  await tx(async () => {
    await update('swipe_items', item.id, {
      status: decision === 'approve' ? 'approved' : 'skipped',
      skip_reason: decision === 'skip' ? reason : null,
      edited_body: edited,
      decided_at: now(),
    });

    if (decision === 'approve') {
      if (agent && !edited) {
        await run(
          `UPDATE company_agents
              SET clean_approvals = clean_approvals + 1,
                  consecutive_errors = 0,
                  cadence = CASE
                    WHEN clean_approvals + 1 >= 20 AND skipped_drafts <= (clean_approvals + 1) / 4 THEN 'monthly'
                    WHEN clean_approvals + 1 >= 5 AND skipped_drafts <= (clean_approvals + 1) / 4 AND cadence = 'daily' THEN 'weekly'
                    ELSE cadence
                  END,
                  updated_at = ?
            WHERE id = ?`,
          now(),
          agent.id,
        );
      }
      if (edited) {
        await insert('company_memories', {
          id: newId('mem'),
          workspace_id: workspaceId,
          test_id: item.test_id,
          agent_slug: agent?.slug ?? null,
          kind: 'voice_rule',
          rule_text: `Operator edited ${item.kind} on ${item.channel} before approving. Prefer style closer to: "${edited.slice(0, 240)}"`,
          source: 'tinder_swipe_edit',
          created_at: now(),
        });
      }
    } else {
      if (agent) {
        await run('UPDATE company_agents SET skipped_drafts = skipped_drafts + 1, updated_at = ? WHERE id = ?', now(), agent.id);
      }
      if (reason) {
        await insert('company_memories', {
          id: newId('mem'),
          workspace_id: workspaceId,
          test_id: item.test_id,
          agent_slug: agent?.slug ?? null,
          kind: 'swipe_feedback',
          rule_text: `Avoid on ${item.channel} (${item.kind}): ${reason}`,
          source: 'tinder_swipe_skip',
          created_at: now(),
        });
      }
    }
  });

  if (item.approval_id) {
    await decide(item.approval_id, decision === 'approve' ? 'approved' : 'rejected', reason ?? undefined).catch(() => {});
  }

  let dispatch: Awaited<ReturnType<typeof dispatchApprovedSwipeItem>> | undefined;
  if (decision === 'approve' && !item.approval_id) {
    dispatch = await dispatchApprovedSwipeItem(item.id, {
      operatorApproved: opts.operator === true,
      actor: opts.operator ? 'operator' : 'swipe_link',
    }).catch(() => undefined);
  }

  return {
    id: item.id,
    status: decision === 'approve' ? ('approved' as const) : ('skipped' as const),
    ...(dispatch ? { dispatch } : {}),
  };
}

// ---------- Signed Mobile Swipe Link (GET previews safely, POST executes) ----------

function signingSecret(): string | null {
  const s = (process.env.PIVOT_SWIPE_SECRET || process.env.PIVOT_DASHBOARD_TOKEN || (config.isTest ? 'test-swipe-secret-key-0123456789' : '')).trim();
  return s.length >= 12 ? s : null;
}

export function signMobileSwipeToken(workspaceId: string, expMs: number): string | null {
  const key = signingSecret();
  if (!key) return null;
  return createHmac('sha256', key).update(`swipe:${workspaceId}:${expMs}`).digest('base64url');
}

export function verifyMobileSwipeToken(workspaceId: string, expMs: number, sig: string, nowMs = Date.now()): boolean {
  const key = signingSecret();
  if (!key || !Number.isFinite(expMs) || expMs < nowMs || !sig) return false;
  const expected = signMobileSwipeToken(workspaceId, expMs);
  if (!expected || expected.length !== sig.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

export function mobileSwipeDeckUrl(workspaceId: string, ttlMs = 7 * 86_400_000): string | null {
  const exp = Date.now() + ttlMs;
  const sig = signMobileSwipeToken(workspaceId, exp);
  if (!sig) return null;
  return `${config.publicBaseUrl}/os/review?ws=${encodeURIComponent(workspaceId)}&exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

// ---------- Above-the-Line & 08:45 Daily Executive Digest ----------

export async function buildExecutiveDigest(workspaceId: string, sinceHours = 24) {
  const sinceIso = new Date(Date.now() - sinceHours * 3_600_000).toISOString();
  const [aboveLine, companies, deck, totalCalls, paidRows] = await Promise.all([
    all<any>('SELECT * FROM above_line_alerts WHERE workspace_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 25', workspaceId, sinceIso),
    all<any>(
      `SELECT t.id, t.slug, t.status, t.stage, t.spent_usd, t.budget_usd, COALESCE(b.display_name, t.slug) AS name,
              (SELECT COUNT(*)::int FROM company_calls c WHERE c.test_id = t.id AND c.state = 'booked') AS calls,
              (SELECT COUNT(*)::int FROM messages m WHERE m.test_id = t.id AND m.direction = 'out' AND m.status = 'sent') AS sent,
              (SELECT COUNT(*)::int FROM messages m WHERE m.test_id = t.id AND m.direction = 'in' AND m.classification = 'positive') AS positive,
              (SELECT COUNT(*)::int FROM company_signals sg WHERE sg.test_id = t.id AND sg.grade = 'A') AS grade_a_signals
         FROM tests t
         LEFT JOIN company_blueprints b ON b.test_id = t.id
        WHERE t.workspace_id = ? AND t.status = 'active'
        ORDER BY calls DESC, t.updated_at DESC
        LIMIT 25`,
      workspaceId,
    ),
    getUnifiedSwipeDeck(workspaceId, 50),
    count(
      "SELECT COUNT(*)::int AS n FROM company_calls c JOIN tests t ON t.id = c.test_id WHERE t.workspace_id = ? AND c.state = 'booked'",
      workspaceId,
    ),
    all<{ amount_cents: number }>("SELECT p.amount_cents FROM payments_received p JOIN tests t ON t.id = p.test_id WHERE t.workspace_id = ? AND p.currency = 'usd'", workspaceId),
  ]);

  const totalRevenueUsd = paidRows.reduce((sum, r) => sum + Number(r.amount_cents), 0) / 100;
  const reviewUrl = mobileSwipeDeckUrl(workspaceId);

  const markdown = [
    `# Daily Portfolio Digest (08:45 America/Chicago)`,
    '',
    '## Above the Line (Immediate Human Attention)',
    aboveLine.length === 0
      ? '- Nothing above the line in the last 24h.'
      : aboveLine.map((a) => `- **[${a.kind.toUpperCase()}]** ${a.headline} — ${a.detail}`).join('\n'),
    '',
    `## Morning Swipe Queue (${deck.length} waiting)`,
    deck.length === 0
      ? '- All clear — 0 drafts waiting on you.'
      : [
          reviewUrl ? `- **Open 1-Tap Mobile Swipe Deck:** ${reviewUrl}` : '',
          ...deck.slice(0, 8).map((c) => `- **${c.companyName}** · \`${c.kind}\` (${c.channel}): ${c.title}`),
        ]
          .filter(Boolean)
          .join('\n'),
    '',
    `## Active Mini-Companies (${companies.length} running · ${totalCalls} booked calls · $${totalRevenueUsd.toFixed(2)} collected)`,
    companies.length === 0
      ? '- No active companies yet.'
      : companies
          .map(
            (c) =>
              `- **${c.name}** (\`${c.stage}\`): ${c.calls} calls · ${c.positive}/${c.sent} positive replies · ${c.grade_a_signals} Grade-A signals · $${Number(c.spent_usd).toFixed(2)}/$${Number(c.budget_usd).toFixed(2)} spent`,
          )
          .join('\n'),
  ].join('\n');

  return {
    generatedAt: now(),
    aboveTheLine: aboveLine,
    waitingSwipes: deck.length,
    mobileReviewUrl: reviewUrl,
    totals: {
      activeCompanies: companies.length,
      bookedCalls: totalCalls,
      revenueUsd: totalRevenueUsd,
    },
    companies,
    markdown,
  };
}

/** Standalone mobile-optimized Tinder-Swipe HTML page served at `GET /os/review?ws=...&exp=...&sig=...`. */
export async function renderMobileSwipePageHtml(workspaceId: string, exp: number, sig: string, flash?: string): Promise<string> {
  const cards = await getUnifiedSwipeDeck(workspaceId, 25);
  const top = cards[0];
  const hidden = `<input type="hidden" name="ws" value="${escapeHtml(workspaceId)}"><input type="hidden" name="exp" value="${exp}"><input type="hidden" name="sig" value="${escapeHtml(sig)}">`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Morning Swipe Review (${cards.length})</title>
<style>
  *{box-sizing:border-box}body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#10131a;color:#f5f6fa;min-height:100vh;padding:20px 16px 40px}
  .deck{max-width:480px;margin:0 auto}
  .top{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;font-size:13px;color:#98a2b3}
  .flash{padding:10px 14px;border-radius:10px;background:#067647;color:#fff;font-size:14px;font-weight:600;margin-bottom:12px}
  .card{background:#1b202c;border:1px solid #2d3446;border-radius:20px;padding:22px;box-shadow:0 16px 40px rgba(0,0,0,.35)}
  .pill{display:inline-block;padding:4px 10px;border-radius:99px;background:#25314d;color:#84adff;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
  h1{font-size:19px;margin:10px 0 4px}
  .meta{font-size:13px;color:#98a2b3;margin:0 0 14px}
  pre{white-space:pre-wrap;word-break:break-word;background:#121620;border:1px solid #283042;border-radius:12px;padding:14px;font:14px/1.5 ui-monospace,SFMono-Regular,monospace;color:#e4e7ec;max-height:280px;overflow-y:auto;margin:0 0 12px}
  .why{font-size:13px;color:#cbd5e1;margin:0 0 16px}
  .btns{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  button{padding:13px 14px;border:none;border-radius:12px;font:600 15px inherit;cursor:pointer}
  .approve{background:#12b76a;color:#052e16}
  .skip{background:#f04438;color:#fff}
  .later{width:100%;margin-top:8px;background:#2d3446;color:#d0d5dd;font-size:13px;padding:10px}
  input[type=text]{width:100%;padding:10px 12px;border-radius:10px;border:1px solid #344054;background:#121620;color:#fff;font:inherit;font-size:13px;margin-bottom:10px}
</style>
</head>
<body>
  <main class="deck">
    <div class="top"><span>Morning Swipe Deck</span><b>${cards.length} remaining</b></div>
    ${flash ? `<div class="flash">${escapeHtml(flash)}</div>` : ''}
    ${
      !top
        ? '<div class="card"><h1>All caught up</h1><p class="meta">Zero pending drafts across your companies. Go build or enjoy your morning.</p></div>'
        : `<div class="card">
            <span class="pill">${escapeHtml(top.companyName)} · ${escapeHtml(top.channel)}</span>
            <h1>${escapeHtml(top.title)}</h1>
            <p class="meta">${top.recipient ? `To: ${escapeHtml(top.recipient)} · ` : ''}${escapeHtml(top.kind)}</p>
            <pre>${escapeHtml(top.body)}</pre>
            <p class="why"><b>Why:</b> ${escapeHtml(top.why)}</p>
            <form method="POST" action="/os/review">
              ${hidden}
              <input type="hidden" name="cardId" value="${escapeHtml(top.id)}">
              <input type="text" name="reason" placeholder="If skipping (←), 3-word reason trains future agents">
              <div class="btns">
                <button type="submit" name="decision" value="skip" class="skip">← Skip & Train</button>
                <button type="submit" name="decision" value="approve" class="approve">Approve →</button>
              </div>
              <button type="submit" name="decision" value="later" class="later">↑ Save for Later</button>
            </form>
          </div>`
    }
  </main>
</body>
</html>`;
}
