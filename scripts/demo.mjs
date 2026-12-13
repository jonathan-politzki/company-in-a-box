// Isolated walkthrough. No secrets, filesystem database, worker, or provider actions.
for (const key of Object.keys(process.env)) {
  if (!['PATH','HOME','TMPDIR','SystemRoot','TEMP','TMP'].includes(key)) delete process.env[key];
}
process.env.PIVOT_ENV = 'test';
process.env.PUBLIC_BASE_URL = 'http://127.0.0.1:4749';
const { createApp, startServer } = await import('../src/server.ts');
const { closeDb, insert, now, run } = await import('../src/core/db.ts');
const { launchCompanies } = await import('../src/company/runs/companies.ts');
const { renderPage } = await import('../src/market/page-template.ts');
const { readFileSync } = await import('node:fs');
const { Hono } = await import('hono');

const plan = JSON.parse(readFileSync(new URL('../examples/chicago.json', import.meta.url)));
const [id] = await launchCompanies('ws_default', {plans:[plan], deskOnly:false, budgetUsd:5});
const slug = 'chicago-demo';
await run("UPDATE tests SET status='paused',stage='page',pause_reason=? WHERE id=?", 'Local demo. The example page is ready to preview.',id);
await run("UPDATE jobs SET status='cancelled' WHERE test_id=?",id);
const html = renderPage({
  productName:'Chicago maintenance desk',
  headline:'Which repair requests need you first?',
  subheadline:'Walk through a week of maintenance requests with us. We want to learn how Chicago property managers spot urgent issues and route the rest.',
  benefits:[], howItWorks:[], faq:[], ctaLabel:'Request a walkthrough', formQuestion:'Where do requests get stuck?',
}, {testSlug:slug,pageSlug:slug});
await insert('pages',{id:'demo_page',test_id:id,slug,title:plan.name,html,status:'draft',created_at:now()});

const app = new Hono();
const dashboard = createApp({mode:'api'});
app.all('*', async c => {
  const {method,path} = c.req;
  if (method!=='GET' && !(method==='POST' && path==='/api/companies')) {
    return c.json({error:'This action is disabled in the local demo.'},403);
  }
  const response=await dashboard.fetch(c.req.raw,c.env);
  if(path==='/api/status' && response.ok) return c.json({...await response.json(),demo:true});
  return response;
});
const server = await startServer({app,host:'127.0.0.1',port:4749});
console.log('Pivot demo · '+server.url+'/#/companies');
for(const sig of ['SIGINT','SIGTERM']) process.once(sig,async()=>{await server.close();await closeDb();});
