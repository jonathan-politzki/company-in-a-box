// Company in a Box site. No dependencies. Three small things: copy the setup prompt,
// play the product demo in the hero, and type out the terminal transcript.
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---- Copy the setup prompt ----
  const PROMPT = 'Set up https://github.com/jonathan-politzki/company-in-a-box on this computer';
  const toast = $('#toast');
  let toastTimer = 0;

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Older browsers, or a page not served over https.
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.append(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      area.remove();
      return ok;
    }
  }

  const toastSub = $('.toast-sub', toast);
  const PASTE = toastSub.textContent;
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('.js-copy');
    if (!button) return;
    const text = button.dataset.copy || PROMPT;
    if (!(await copy(text))) {
      // Nothing was copied, so do not say it was. Select the text instead.
      const code = button.dataset.copy ? button.previousElementSibling : $('#prompt-text');
      if (!code) return;
      code.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
      getSelection().selectAllChildren(code);
      return;
    }
    toastSub.textContent = button.dataset.copy ? 'Run it in your terminal.' : PASTE;
    button.classList.add('copied');
    toast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('on');
      $$('.js-copy.copied').forEach((b) => b.classList.remove('copied'));
    }, 3200);
  });

  // ---- Light and dark ----
  const themeBtn = $('#theme');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const root = document.documentElement;
      const now = root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      const next = now === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      try { localStorage.setItem('theme', next); } catch { /* private mode: the choice lasts for this page only */ }
    });
  }

  // ---- A clock that can be paused and cancelled ----
  // Each run gets a token. sleep() counts only while the run is playing and
  // throws once the token is stale, which unwinds whatever was mid-flight.
  class Cancelled extends Error {}
  function clock() {
    let token = 0;
    let paused = false;
    return {
      get paused() { return paused; },
      set paused(value) { paused = value; },
      next() { return ++token; },
      sleep(ms, mine) {
        return new Promise((resolve, reject) => {
          let left = ms;
          let last = performance.now();
          const tick = () => {
            if (mine !== token) return reject(new Cancelled());
            const now = performance.now();
            if (!paused) left -= now - last;
            last = now;
            if (left <= 0) resolve();
            else setTimeout(tick, Math.min(left, 40));
          };
          tick();
        });
      },
    };
  }

  // ---- The product pane ----
  // It plays a short story on its own. The moment a visitor touches it, the
  // story stops and the pane is theirs: type a note, split it, approve or skip
  // the drafts, read the scoreboard. Everything in it is invented sample data;
  // nothing is sent anywhere and no model is called.
  const pane = $('#pane');
  if (pane) {
    const note = $('#note');
    const NOTE = note.value;
    const SAMPLE = [
      {
        title: 'After-hours HVAC intake', who: 'Commercial HVAC contractors, Chicago',
        to: 'Dana Whitfield, operations manager, Lakeshore Mechanical',
        subject: 'Who picks up at Lakeshore after 6pm?',
        body: 'Hi Dana, your site lists 24/7 emergency service for commercial clients. I am testing a small after-hours intake desk for contractors your size. Would 15 minutes next week be worth it?',
      },
      {
        title: 'Carrier check-call desk', who: 'Freight brokerages, about 50 seats',
        to: 'Marcus Reyes, VP operations, Tri-County Freight',
        subject: 'Who makes your check calls after 5?',
        body: 'Hi Marcus, I saw Tri-County is hiring a second track-and-trace coordinator. I am testing a small back office that makes carrier check calls for brokerages your size. Worth 15 minutes?',
      },
    ];
    const REASONS = ['Too salesy', 'Wrong person', 'Not now'];

    const splitBtn = $('#split-btn');
    const warn = $('#note-warn');
    const cos = $('#cos');
    const splitHint = $('#split-hint');
    const queue = $('#queue');
    const noted = $('#noted');
    const done = $('#done');
    const doneText = $('#done-text');
    const runs = $('#runs');
    const feed = $('#feed');
    const cursor = $('#cursor');
    const sentCount = $('#sent-count');
    const sentMeter = $('#sent-meter');
    const player = $('#player');
    const playBtn = $('#play');
    const stepBtns = $$('[data-go]', player);
    const railBtns = $$('.rail-nav button', pane);
    const railCos = $('#rail-cos');
    const time = clock();
    let beat = 4;
    let offscreen = false;
    let userPaused = reduced;
    let companies = SAMPLE.map((c) => ({ ...c, decision: null }));
    let custom = false;

    const el = (tag, cls, text) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text != null) node.textContent = text;
      return node;
    };
    const scene = (n) => $(`.scene[data-scene="${n}"]`, pane);
    const reveal = (nodes, instant) => nodes.forEach((node, i) => {
      if (instant || reduced) node.classList.add('in');
      else setTimeout(() => node.classList.add('in'), 60 + i * 160);
    });

    function sent() {
      const n = companies.filter((c) => c.decision === 'approved').length * 8;
      sentCount.textContent = String(n);
      sentMeter.style.width = Math.min(100, (n / 20) * 100) + '%';
    }

    // Turn whatever was typed into company cards. This is a plain sentence
    // split, and the pane says so: the real run reads the note with a model.
    function splitNote(text) {
      if (text.trim() === NOTE.trim()) return { list: SAMPLE.map((c) => ({ ...c })), custom: false };
      const parts = text
        .split(/\band separately\b|\bseparately,?|[;\n]+|[.!?]+\s+/i)
        .map((part) => part.replace(/^\s*(and|also|then|we should|we could|i want to|let's|test|build|try)\b[\s,]*/gi, '').replace(/^\s*(test|build|try)\b\s*/i, '').replace(/[.!?\s]+$/, '').trim())
        .filter((part) => part.length > 11)
        .slice(0, 3);
      const list = parts.map((idea) => {
        const clean = idea.charAt(0).toUpperCase() + idea.slice(1);
        let title = clean;
        if (title.length > 44) title = title.slice(0, 44).replace(/\s+\S*$/, '') + '…';
        const lower = idea.charAt(0).toLowerCase() + idea.slice(1);
        return {
          title, who: clean.length > 44 ? clean : 'From your note',
          to: 'Someone who fits the customer profile',
          subject: 'A quick question',
          body: `Hi, I am testing an idea: ${lower}. Would 15 minutes next week be worth it?`,
        };
      });
      return { list, custom: true };
    }

    function renderCompanies(instant) {
      cos.replaceChildren(...companies.map((c) => {
        const card = el('article', 'co');
        card.dataset.in = '';
        card.append(el('span', 'chip', 'Review mode'), el('h4', '', c.title), el('p', '', c.who));
        const dl = el('dl');
        for (const [k, v] of [['Budget', '$5.00'], ['Deadline', '7 days'], ['Goal', '3 booked calls']]) {
          const row = el('div');
          row.append(el('dt', '', k), el('dd', '', v));
          dl.append(row);
        }
        card.append(dl);
        return card;
      }));
      cos.dataset.n = String(companies.length);
      $('#cos-title').textContent = companies.length === 1 ? '1 company in your note' : `${companies.length} companies in your note`;
      splitHint.textContent = custom
        ? 'This demo only split your sentences. A real run researches each one first.'
        : 'Each one gets its own budget, deadline and goal.';
      reveal($$('.co', cos), instant);
    }

    function renderQueue(instant) {
      const waiting = companies.filter((c) => !c.decision);
      $('#queue-count').textContent = String(waiting.length);
      queue.replaceChildren(...waiting.map((c, i) => {
        const card = el('article', i === 0 ? 'review' : 'review queued');
        card.dataset.in = '';
        const head = el('header');
        head.append(el('span', i === 0 ? 'chip amber' : 'chip', i === 0 ? 'Waiting for approval' : 'Next'), el('span', 'review-meta', `${c.title} · batch of 8`));
        card.append(head);
        if (i > 0) return card;
        const mail = el('div', 'mail');
        const to = el('p', 'mail-to');
        to.append(el('b', '', 'To'), document.createTextNode(c.to));
        mail.append(to, el('p', 'mail-subj', c.subject), el('p', 'mail-body', c.body));
        const foot = el('footer');
        const skip = el('button', 'ui-btn', 'Skip');
        const approve = el('button', 'ui-btn primary', 'Approve batch');
        skip.type = approve.type = 'button';
        approve.id = 'approve-btn';
        skip.addEventListener('click', () => askWhy(card, c));
        approve.addEventListener('click', () => decide(card, c, 'approved'));
        foot.append(el('span', 'swipe-hint', 'or drag the card'), skip, approve);
        card.append(mail, foot);
        draggable(card, c);
        return card;
      }));
      done.hidden = waiting.length > 0;
      if (!waiting.length) {
        const a = companies.filter((c) => c.decision === 'approved').length;
        const s = companies.length - a;
        doneText.textContent = `${a} approved, ${s} skipped. Nothing else is waiting.`;
      }
      reveal($$('.review', queue), instant);
    }

    function askWhy(card, c) {
      const foot = $('footer', card);
      const row = el('span', 'reasons');
      row.append(el('span', 'why', 'Why? It learns from this.'));
      for (const reason of REASONS) {
        const b = el('button', 'chip pick', reason);
        b.type = 'button';
        b.addEventListener('click', () => decide(card, c, 'skipped', reason));
        row.append(b);
      }
      foot.replaceChildren(row);
      $('button', row).focus();
    }

    function decide(card, c, decision, reason) {
      if (c.decision) return;
      c.decision = decision;
      c.reason = reason || '';
      card.classList.add(decision === 'approved' ? 'gone-right' : 'gone-left');
      noted.textContent = decision === 'approved'
        ? `Approved. 8 emails queued for ${c.title}.`
        : `Skipped${reason ? ` as "${reason.toLowerCase()}"` : ''}. Later drafts take that into account.`;
      noted.className = 'noted on ' + decision;
      pane.classList.add('is-live');
      sent();
      setTimeout(() => renderQueue(false), reduced ? 0 : 380);
    }

    // Drag the top card: right approves, left skips.
    function draggable(card, c) {
      let startX = 0, dx = 0, id = null;
      card.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button') || c.decision) return;
        id = e.pointerId; startX = e.clientX; dx = 0;
        card.setPointerCapture(id);
        card.classList.add('dragging');
      });
      card.addEventListener('pointermove', (e) => {
        if (e.pointerId !== id) return;
        dx = e.clientX - startX;
        card.style.transform = `translateX(${dx}px) rotate(${dx / 40}deg)`;
        card.dataset.lean = dx > 60 ? 'right' : dx < -60 ? 'left' : '';
      });
      const end = (e) => {
        if (e.pointerId !== id) return;
        id = null;
        card.classList.remove('dragging');
        card.style.transform = '';
        card.dataset.lean = '';
        if (dx > 110) decide(card, c, 'approved');
        else if (dx < -110) askWhy(card, c);
      };
      card.addEventListener('pointerup', end);
      card.addEventListener('pointercancel', end);
    }

    function renderResults(instant) {
      // Invented outcomes: the first approved company gets a call, the rest stay quiet.
      const firstApproved = companies.find((c) => c.decision === 'approved');
      runs.replaceChildren(...companies.map((c) => {
        const approved = c.decision === 'approved';
        const win = c === firstApproved;
        const card = el('article', 'run');
        card.dataset.in = '';
        const head = el('div', 'run-head');
        head.append(el('span', 'run-state', approved ? 'Active · ends in 4 days' : 'Waiting · nothing sent'), el('h4', '', c.title));
        const dl = el('dl');
        const cell = (k, v, cls) => {
          const d = el('div', cls || '');
          d.append(el('dt', '', k), el('dd', '', v));
          dl.append(d);
          return d;
        };
        cell('Sent', approved ? '8' : '0');
        cell('Positive', win ? '2' : '0');
        const spent = cell('Spent', approved ? (win ? '$1.84 ' : '$1.12 ') : '$0.31 ', 'hide-s');
        $('dd', spent).append(el('small', '', 'of $5.00'));
        const calls = cell('Calls booked', win ? '1 / 3' : '0 / 3', 'calls');
        if (win) {
          $('dd', calls).className = 'good';
          const meter = el('span', 'meter');
          const bar = el('i');
          bar.style.setProperty('--w', '33.3%');
          meter.append(bar);
          calls.append(meter);
        } else {
          calls.append(el('span', approved ? 'chip amber' : 'chip', approved ? '0 replies. Kill?' : c.reason ? `Skipped: ${c.reason.toLowerCase()}` : 'Not approved'));
        }
        card.append(head, dl);
        return card;
      }));
      const active = companies.filter((c) => c.decision === 'approved').length;
      $('#runs-meta').textContent = `${active} active · ${firstApproved ? 1 : 0} confirmed booking${firstApproved ? '' : 's'}`;
      const rows = [];
      if (firstApproved) {
        rows.push(['g', 'Call booked', custom ? 'one person who fit the profile' : 'Dana Whitfield, Lakeshore Mechanical', 'Tue 10:30']);
        rows.push(['g', 'Reply', '"Send me a couple of times."', 'yesterday']);
      }
      rows.push(['', 'Payments', 'none yet', '']);
      feed.replaceChildren(...rows.map(([dot, label, text, when]) => {
        const li = el('li');
        const span = el('span');
        span.append(el('b', '', label), document.createTextNode(' · ' + text));
        li.append(el('i', 'd ' + dot), span, el('time', '', when));
        return li;
      }));
      reveal([...$$('.run', runs), feed, $('.verdict', scene(4))], instant);
    }

    // Put a beat on screen, built from the current state.
    function show(n, instant) {
      beat = n;
      pane.dataset.beat = String(n);
      $$('.scene', pane).forEach((s) => { s.inert = Number(s.dataset.scene) !== n; });
      stepBtns.forEach((b) => (Number(b.dataset.go) === n ? b.setAttribute('aria-current', 'step') : b.removeAttribute('aria-current')));
      railBtns.forEach((b) => b.dataset.on.split(' ').includes(String(n)) ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
      cursor.style.opacity = '0';
      $$('[data-in]', scene(n)).forEach((node) => node.classList.remove('in'));
      if (n === 2) renderCompanies(instant);
      if (n === 3) { noted.className = 'noted'; renderQueue(instant); }
      if (n === 4) renderResults(instant);
      pane.classList.toggle('is-live', companies.some((c) => c.decision === 'approved'));
      railCos.replaceChildren(...companies.map((c) => {
        const li = el('li');
        li.append(el('i', 'd ' + (c.decision === 'approved' ? 'g' : 'a')), document.createTextNode(c.title));
        return li;
      }));
      sent();
    }

    function reset() {
      companies = SAMPLE.map((c) => ({ ...c, decision: null }));
      custom = false;
      note.value = NOTE;
      warn.hidden = true;
    }

    // The visitor's own moves.
    function split() {
      const result = splitNote(note.value);
      if (!result.list.length) {
        warn.hidden = false;
        note.focus();
        return;
      }
      warn.hidden = true;
      companies = result.list.map((c) => ({ ...c, decision: null }));
      custom = result.custom;
      show(2, false);
    }
    splitBtn.addEventListener('click', split);
    note.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) split(); });
    $('#to-review').addEventListener('click', () => show(3, false));
    $('#to-results').addEventListener('click', () => show(4, false));
    $('#restart').addEventListener('click', () => { reset(); show(1, false); note.focus(); note.select(); });
    railBtns.forEach((b) => b.addEventListener('click', () => show(Number(b.dataset.on.split(' ')[0]), false)));

    // Autoplay.
    async function press(button, t) {
      button.classList.add('is-pressed');
      await time.sleep(220, t);
      button.classList.remove('is-pressed');
    }
    async function glideTo(target, t) {
      const box = scene(3).getBoundingClientRect();
      const r = target.getBoundingClientRect();
      if (cursor.style.opacity !== '1') {
        cursor.style.transition = 'none';
        cursor.style.transform = `translate(${box.width * 0.42}px, ${box.height * 0.45}px)`;
        void cursor.offsetWidth;
        cursor.style.transition = '';
        cursor.style.opacity = '1';
        await time.sleep(200, t);
      }
      cursor.style.transform = `translate(${r.left - box.left + r.width / 2 - 4}px, ${r.top - box.top + r.height / 2 - 2}px)`;
      await time.sleep(1050, t);
    }
    const beats = {
      async 1(t) {
        reset();
        note.value = '';
        show(1, false);
        await time.sleep(500, t);
        for (let i = 1; i <= NOTE.length; i++) {
          note.value = NOTE.slice(0, i);
          await time.sleep(NOTE[i - 1] === ',' ? 170 : 16, t);
        }
        await time.sleep(650, t);
        await press(splitBtn, t);
        await time.sleep(200, t);
      },
      async 2(t) {
        show(2, false);
        await time.sleep(3600, t);
      },
      async 3(t) {
        companies.forEach((c) => { c.decision = null; });
        show(3, false);
        await time.sleep(1900, t);
        for (const c of companies) {
          const button = $('#approve-btn', queue);
          if (!button) break;
          await glideTo(button, t);
          await press(button, t);
          decide(button.closest('.review'), c, 'approved');
          await time.sleep(1300, t);
        }
        cursor.style.opacity = '0';
        await time.sleep(1200, t);
      },
      async 4(t) {
        if (!companies.some((c) => c.decision)) companies.forEach((c) => { c.decision = 'approved'; });
        show(4, false);
        await time.sleep(6200, t);
      },
    };

    async function playFrom(n) {
      const t = time.next();
      try {
        for (let i = n; ; i = (i % 4) + 1) await beats[i](t);
      } catch (error) {
        if (!(error instanceof Cancelled)) throw error;
      }
    }

    function syncPause() {
      time.paused = userPaused || offscreen || document.hidden;
      playBtn.classList.toggle('paused', userPaused);
      playBtn.setAttribute('aria-label', userPaused ? 'Play the demo' : 'Pause the demo');
      pane.classList.toggle('yours', userPaused);
    }

    // Touching the pane hands it over. The typed note finishes at once so
    // nobody is left holding half a sentence.
    function takeOver() {
      if (userPaused) return;
      userPaused = true;
      time.next();
      cursor.style.opacity = '0';
      if (beat === 1 && note.value !== NOTE && document.activeElement !== note) note.value = NOTE;
      syncPause();
    }
    pane.addEventListener('pointerdown', takeOver);
    pane.addEventListener('keydown', takeOver);

    pane.classList.add('anim');
    player.hidden = false;

    playBtn.addEventListener('click', () => {
      if (reduced) { show((beat % 4) + 1, true); return; }
      userPaused = !userPaused;
      syncPause();
      if (!userPaused) playFrom(1);
    });
    for (const button of stepBtns) {
      button.addEventListener('click', () => {
        const n = Number(button.dataset.go);
        if (n === 4 && !companies.some((c) => c.decision)) companies.forEach((c) => { c.decision = 'approved'; });
        if (reduced || userPaused) show(n, reduced);
        else playFrom(n);
      });
    }

    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([entry]) => {
        offscreen = !entry.isIntersecting;
        syncPause();
      }).observe(pane);
    }
    document.addEventListener('visibilitychange', syncPause);

    syncPause();
    if (reduced) { companies.forEach((c) => { c.decision = 'approved'; }); show(4, true); }
    else playFrom(1);
  }

  // ---- The terminal transcript ----
  const term = $('#term');
  if (term && !reduced && 'IntersectionObserver' in window) {
    const lines = $$('.tl', term);
    const texts = lines.map((line) => line.innerHTML);
    const time = clock();
    term.classList.add('anim');

    async function run() {
      const t = time.next();
      try {
        await time.sleep(400, t);
        for (const [i, line] of lines.entries()) {
          if (line.hasAttribute('data-type')) {
            const text = line.textContent;
            line.textContent = '';
            line.classList.add('on', 'typing');
            await time.sleep(350, t);
            for (let c = 1; c <= text.length; c++) {
              line.textContent = text.slice(0, c);
              await time.sleep(text.length > 30 ? 12 : 55, t);
            }
            await time.sleep(450, t);
            line.classList.remove('typing');
          } else {
            line.innerHTML = texts[i];
            line.classList.add('on');
            await time.sleep(line.classList.contains('end') ? 0 : 420, t);
          }
        }
      } catch (error) {
        if (!(error instanceof Cancelled)) throw error;
      }
    }

    const seen = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      seen.disconnect();
      run();
    }, { threshold: 0.4 });
    seen.observe(term);
  }

  // ---- Companies you can fork: a row to swipe, and a sheet that opens ----
  const row = $('#forks-row');
  if (row) {
    const step = () => ($('.fork', row).getBoundingClientRect().width + 16) * (innerWidth < 700 ? 1 : 2);
    const prev = $('#forks-prev');
    const next = $('#forks-next');
    prev.addEventListener('click', () => row.scrollBy({ left: -step(), behavior: reduced ? 'auto' : 'smooth' }));
    next.addEventListener('click', () => row.scrollBy({ left: step(), behavior: reduced ? 'auto' : 'smooth' }));
    const ends = () => {
      prev.disabled = row.scrollLeft < 8;
      next.disabled = row.scrollLeft > row.scrollWidth - row.clientWidth - 8;
    };
    row.addEventListener('scroll', ends, { passive: true });
    addEventListener('resize', ends);
    ends();

    const sheet = $('#sheet');
    if (sheet && sheet.showModal) {
      for (const card of $$('.fork', row)) {
        card.addEventListener('click', () => {
          $('.sheet-art', sheet).dataset.art = card.dataset.art;
          $('#sheet-kicker').textContent = $('.fork-kicker', card).textContent;
          $('#sheet-title').textContent = $('strong', card).textContent;
          $('#sheet-text').textContent = card.dataset.text;
          $('#sheet-cmd').textContent = card.dataset.cmd;
          $('#sheet-copy').dataset.copy = card.dataset.cmd;
          const link = $('#sheet-link');
          link.href = card.dataset.href;
          link.firstChild.textContent = card.dataset.link + ' ';
          sheet.showModal();
        });
      }
      $('#sheet-close').addEventListener('click', () => sheet.close());
      sheet.addEventListener('click', (event) => { if (event.target === sheet) sheet.close(); });
    }
  }
})();
