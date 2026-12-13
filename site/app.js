// CompanyOS site. No dependencies. Three small things: copy the setup prompt,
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

  for (const button of $$('.js-copy')) {
    button.addEventListener('click', async () => {
      if (!(await copy(PROMPT))) {
        // Nothing was copied, so do not say it was. Select the text instead.
        const code = $('#prompt-text');
        code.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
        getSelection().selectAllChildren(code);
        return;
      }
      button.classList.add('copied');
      toast.classList.add('on');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toast.classList.remove('on');
        $$('.js-copy.copied').forEach((b) => b.classList.remove('copied'));
      }, 3200);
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
  const pane = $('#pane');
  if (pane) {
    const NOTE = $('#typed').textContent;
    const typed = $('#typed');
    const splitBtn = $('#split-btn');
    const approveBtn = $('#approve-btn');
    const review = $('#review');
    const cursor = $('#cursor');
    const sentCount = $('#sent-count');
    const sentMeter = $('#sent-meter');
    const player = $('#player');
    const playBtn = $('#play');
    const stepBtns = $$('[data-go]', player);
    const time = clock();
    let beat = 4;
    let offscreen = false;
    let userPaused = reduced;

    const scene = (n) => $(`.scene[data-scene="${n}"]`, pane);
    const items = (n) => $$('[data-in]', scene(n));

    function sent(n) {
      sentCount.textContent = String(n);
      sentMeter.style.width = (n / 20) * 100 + '%';
    }

    // Put a beat on screen in its starting state (or its final state).
    function show(n, final) {
      beat = n;
      pane.dataset.beat = String(n);
      stepBtns.forEach((b) => (Number(b.dataset.go) === n ? b.setAttribute('aria-current', 'step') : b.removeAttribute('aria-current')));
      items(n).forEach((el) => el.classList.toggle('in', final));
      splitBtn.classList.remove('is-pressed');
      approveBtn.classList.remove('is-pressed');
      cursor.style.opacity = '0';
      if (n === 1) typed.textContent = final ? NOTE : '';
      if (n === 3) {
        review.classList.toggle('approved', final);
        cursor.style.transform = '';
      }
      pane.classList.toggle('is-live', n >= 3);
      sent(n === 3 && final ? 8 : 0);
    }

    function still(n) {
      pane.classList.add('instant');
      show(n, true);
      void pane.offsetWidth;
      pane.classList.remove('instant');
    }

    const beats = {
      async 1(t) {
        await time.sleep(500, t);
        for (let i = 1; i <= NOTE.length; i++) {
          typed.textContent = NOTE.slice(0, i);
          await time.sleep(NOTE[i - 1] === ',' ? 170 : 17, t);
        }
        await time.sleep(600, t);
        splitBtn.classList.add('is-pressed');
        await time.sleep(260, t);
        splitBtn.classList.remove('is-pressed');
        await time.sleep(260, t);
      },
      async 2(t) {
        const [a, b] = items(2);
        await time.sleep(350, t);
        a.classList.add('in');
        await time.sleep(450, t);
        b.classList.add('in');
        await time.sleep(3000, t);
      },
      async 3(t) {
        await time.sleep(300, t);
        review.classList.add('in');
        await time.sleep(1700, t);
        // Walk the cursor from the middle of the card to the approve button.
        const box = scene(3).getBoundingClientRect();
        const target = approveBtn.getBoundingClientRect();
        const x = target.left - box.left + target.width / 2 - 4;
        const y = target.top - box.top + target.height / 2 - 2;
        cursor.style.transition = 'none';
        cursor.style.transform = `translate(${box.width * 0.42}px, ${box.height * 0.5}px)`;
        void cursor.offsetWidth;
        cursor.style.transition = '';
        cursor.style.opacity = '1';
        await time.sleep(200, t);
        cursor.style.transform = `translate(${x}px, ${y}px)`;
        await time.sleep(1100, t);
        approveBtn.classList.add('is-pressed');
        await time.sleep(180, t);
        approveBtn.classList.remove('is-pressed');
        review.classList.add('approved');
        sent(8);
        await time.sleep(700, t);
        cursor.style.opacity = '0';
        await time.sleep(1700, t);
      },
      async 4(t) {
        const [a, b, verdict] = items(4);
        await time.sleep(350, t);
        a.classList.add('in');
        await time.sleep(350, t);
        b.classList.add('in');
        await time.sleep(900, t);
        verdict.classList.add('in');
        await time.sleep(4800, t);
      },
    };

    async function playFrom(n) {
      const t = time.next();
      try {
        for (let i = n; ; i = (i % 4) + 1) {
          show(i, false);
          await beats[i](t);
        }
      } catch (error) {
        if (!(error instanceof Cancelled)) throw error;
      }
    }

    function syncPause() {
      time.paused = userPaused || offscreen || document.hidden;
      playBtn.classList.toggle('paused', userPaused);
      playBtn.setAttribute('aria-label', userPaused ? 'Play demo' : 'Pause demo');
    }

    pane.classList.add('anim');
    player.hidden = false;

    playBtn.addEventListener('click', () => {
      userPaused = !userPaused;
      syncPause();
      // With reduced motion the demo never animates: play steps to the next frame.
      if (reduced) {
        userPaused = true;
        syncPause();
        still((beat % 4) + 1);
      }
    });
    for (const button of stepBtns) {
      button.addEventListener('click', () => {
        const n = Number(button.dataset.go);
        if (reduced || userPaused) {
          time.next();
          still(n);
        } else {
          playFrom(n);
        }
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
    if (reduced) still(4);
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
})();
