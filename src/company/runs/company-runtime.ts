import { config } from '../../core/config';
import { now, one } from '../../core/db';
import { escapeHtml } from '../../market/page-template';
import type { Page } from '../../core/types';

export const expired = async (testId: string) => !!(await one('SELECT 1 FROM company_runs WHERE test_id=? AND ends_at<=?', testId, now()));

export async function companySendBlock(testId: string, pageId: string | null) {
  const run = await one<{ ends_at: string; published_page: string | null; status: string }>(
    'SELECT ends_at,published_page,status FROM company_runs JOIN tests ON tests.id=test_id WHERE test_id=?',
    testId,
  );
  if (!run) return null;
  if (run.ends_at <= now() || run.status !== 'active') return 'This company run has stopped.';
  if (!pageId || run.published_page !== pageId) return 'Publish the reviewed page in Companies before sending this batch.';
  return null;
}

// A self-contained prototype. Visitor inputs never leave the browser.
const estimator = `<section class="wrap band"><h2>How much time goes into this work?</h2>
<div class="again" id="estimate">
<label>Tasks per week <input type="number" min="0" max="100000" value="40"></label>
<label>Minutes per task <input type="number" min="0" max="1440" value="15" step="any"></label>
<label>Share you could automate (%) <input type="number" min="0" max="100" value="30"></label>
<p><output aria-live="polite">3 hours per week</output></p>
<small>Your estimate of time you might recover. These inputs stay on this device.</small>
</div></section>
<script>(function(){
  const box=document.getElementById('estimate'), fields=Array.from(box.querySelectorAll('input'));
  function calculate(){
    const [tasks,minutes,percent]=fields.map(f=>f.valueAsNumber);
    box.querySelector('output').textContent=fields.every(f=>f.value!=='' && f.validity.valid)
      ? (tasks*minutes*percent/6000).toLocaleString(undefined,{maximumFractionDigits:2})+' hours per week'
      : 'Check all three values.';
  }
  box.addEventListener('input',calculate); calculate();
})();</script>`;

// A generated revision is private until the operator publishes that exact page.
// Legacy tests keep their original behavior. Both slug and custom domains use this check.
export async function companyPage(page: Page | undefined, preview = false): Promise<Page | undefined> {
  if (!page) return;
  const row = await one<{
    pay_token: string;
    published_page: string | null;
    booking_url: string | null;
    checkout_url: string | null;
    prototype: string;
    ends_at: string;
    status: string;
  }>(
    `SELECT pay_token,published_page,booking_url,checkout_url,plan_json::json->>'prototype' AS prototype,ends_at,status
     FROM company_runs JOIN tests ON tests.id=test_id WHERE test_id=?`,
    page.test_id,
  );
  if (!row) return page;
  const live = row.published_page === page.id && row.ends_at > now() && row.status !== 'concluded';
  if (!preview && !live) return;
  const link = (url: string, label: string) => `<a class="back" href="${escapeHtml(url)}" rel="noopener noreferrer nofollow">${label}</a>`;
  const book = row.booking_url
    ? link(row.booking_url.startsWith('/') ? config.publicBaseUrl + row.booking_url : row.booking_url, 'Book a discovery call')
    : '<b>Book a discovery call · Preview</b>';
  const paid = row.checkout_url ? link(config.publicBaseUrl + '/pay/' + row.pay_token, 'View paid consultation on Stripe') : '';
  let html = page.html.replace('</div>\n<div class="slip">', () => `<p>${book}</p>${paid ? '<p>' + paid + '</p>' : ''}</div>\n<div class="slip">`);
  if (row.prototype === 'time-estimator') html = html.replace('</section>', () => '</section>' + estimator);
  return { ...page, html };
}
