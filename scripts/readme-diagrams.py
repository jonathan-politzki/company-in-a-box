"""Generates the two README diagrams. Usage: python3 diagrams.py <out_dir> [--force-dark]"""
import sys, textwrap
from xml.sax.saxutils import escape

out_dir = sys.argv[1]
force_dark = '--force-dark' in sys.argv

LIGHT = dict(bg='#fcfbf7', sunk='#f3f2ec', ink='#10201b', ink2='#4d5b55', line='#d8d7cb', accent='#b8501a', accentsoft='#f6e0d0', green='#0b7a55', greensoft='#d8efe5', box='#ffffff')
DARK = dict(bg='#131d1a', sunk='#1b2723', ink='#e9eeea', ink2='#a3b1aa', line='#34433c', accent='#f2955a', accentsoft='#3a2415', green='#45cf9f', greensoft='#0f3228', box='#0b1210')


def rules(p):
    return (
        f".bg{{fill:{p['bg']};stroke:{p['line']}}}.sunk{{fill:{p['sunk']}}}.card{{fill:{p['box']};stroke:{p['line']}}}"
        f".swap{{fill:{p['accentsoft']};stroke:{p['accent']};stroke-dasharray:5 4}}.core{{fill:{p['sunk']};stroke:{p['ink']};stroke-width:2}}"
        f".t{{fill:{p['ink']}}}.s{{fill:{p['ink2']}}}.a{{fill:{p['accent']}}}.g{{fill:{p['green']}}}"
        f".ln{{stroke:{p['ink2']};fill:none;stroke-width:1.6}}.lg{{stroke:{p['green']};fill:none;stroke-width:1.6;stroke-dasharray:2 5;stroke-linecap:round}}"
        f".ah{{fill:{p['ink2']}}}.ahg{{fill:{p['green']}}}.f1{{fill:{p['accentsoft']}}}.f2{{fill:{p['greensoft']}}}.fs{{stroke:{p['accent']};fill:none}}.gs{{stroke:{p['green']};fill:none}}"
    )


def style():
    base = "text{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}.e{font-size:12px;font-weight:700;letter-spacing:.09em}.h{font-size:16px;font-weight:650}.b{font-size:13px}.n{font-size:30px;font-weight:700;letter-spacing:-.02em}"
    if force_dark:
        return base + rules(DARK)
    return base + rules(LIGHT) + '@media (prefers-color-scheme:dark){' + rules(DARK) + '}'


def text(x, y, s, cls, anchor='start'):
    return f'<text x="{x}" y="{y}" class="{cls}" text-anchor="{anchor}">{escape(s)}</text>'


def para(x, y, s, cls, width, lh=18, anchor='start'):
    return ''.join(text(x, y + i * lh, line, cls, anchor) for i, line in enumerate(textwrap.wrap(s, width)))


def rect(x, y, w, h, cls, r=10):
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" class="{cls}"/>'


def arrow(x1, y, x2, cls='ln', head='ah'):
    return f'<path d="M{x1} {y}H{x2 - 7}" class="{cls}"/><path d="M{x2} {y}l-9 -5v10z" class="{head}"/>'


def svg(w, h, title, desc, body):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" role="img" aria-labelledby="t d"><title id="t">{escape(title)}</title><desc id="d">{escape(desc)}</desc>'
        f'<style>{style()}</style>{rect(1, 1, w - 2, h - 2, "bg", 14)}{body}</svg>\n'
    )


# ---------------------------------------------------------------- 1. the company in a box
def box():
    o = []
    W, H = 1000, 560
    lx, lw = 24, 220
    cx, cw = 284, 432
    rx, rw = 756, 220

    def card(x, y, w, title, sub, cls):
        return rect(x, y, w, 62, cls) + text(x + 14, y + 26, title, 'h t') + text(x + 14, y + 46, sub, 'b s')

    # what you drop in
    o.append(text(lx, 44, 'WHAT YOU DROP IN', 'e a'))
    ins = [
        ('An idea', 'a line or a long brain dump'),
        ('A list of ideas', 'one per line, up to 1,000'),
        ('A population', 'work back from who hurts'),
        ('An open-source repo', 'a project people already use'),
        ('A goal and a budget', 'what counts as pull, a USD cap'),
    ]
    for i, (t, s) in enumerate(ins):
        o.append(card(lx, 64 + i * 74, lw, t, s, 'swap'))

    # the company
    o.append(text(cx, 44, 'ONE COMPANY, ALREADY RUNNING', 'e t'))
    o.append(rect(cx, 64, cw, 358, 'core', 14))
    rows = [
        ('Brain', 'The model and the playbook for each step. Claude, GPT, Gemini or a local model.', 'swap'),
        ('Memory', 'What converted, what was learned, the CRM, and how far off the last predictions were.', 'card'),
        ('Nervous system', 'The job queue, the ledger of every outside action, approvals, send guards, the budget cap.', 'card'),
        ('Hands', 'Research, a page and a prototype, finding buyers, outreach, a booking link, checkout.', 'card'),
    ]
    for i, (t, s, cls) in enumerate(rows):
        y = 78 + i * 84
        o.append(rect(cx + 14, y, cw - 28, 74, cls))
        o.append(text(cx + 30, y + 26, t, 'h t'))
        o.append(para(cx + 30, y + 46, s, 'b s', 62, 17))

    # what comes back
    o.append(text(rx, 44, 'WHAT COMES BACK', 'e g'))
    outs = [
        ('Replies', 'from real people in the segment'),
        ('Booked calls', 'on your calendar'),
        ('Payments', 'cleared through Stripe'),
        ('A verdict', 'go, reshape or kill, with sources'),
    ]
    for i, (t, s) in enumerate(outs):
        o.append(card(rx, 64 + i * 74, rw, t, s, 'card'))

    # flow
    o.append(arrow(lx + lw + 6, 243, cx - 6))
    o.append(arrow(cx + cw + 6, 206, rx - 6))
    # what converted goes back into memory
    mx = cx + cw // 2
    o.append(f'<path d="M{rx + rw // 2} 352V470H{mx}V431" class="lg"/><path d="M{mx} 424l-5 9h10z" class="ahg"/>')
    o.append(text(mx + 14, 462, 'what converted goes back into memory', 'b g'))

    # legend
    o.append(rect(24, 508, 30, 20, 'swap', 5) + text(62, 523, 'swapped for each company', 'b s'))
    o.append(rect(258, 508, 30, 20, 'card', 5) + text(296, 523, 'the same every time', 'b s'))
    return svg(W, H, 'The company in a box', 'An idea, a list of ideas, a population or an open-source repo goes in, with a goal and a budget. One company that is already running (a swappable brain, memory, a nervous system and hands) works on it. Replies, booked calls, payments and a verdict come back, and what converted goes back into memory.', ''.join(o))


# ---------------------------------------------------------------- 2. the funnel
def funnel():
    o = []
    W, H = 1000, 480
    cw, gap, x0 = 220, 28, 18
    mid = 168
    cols = [
        ('1,000', 'Synthetic panel', 'minutes each', 'Every idea in the file. Personas of the buyer read the pitch. A first read, never counted as evidence.', 196, 'f1', 'fs', 'a'),
        ('~100', 'Real interviews', 'about a day', 'Screened people from the segment talk to an AI interviewer.', 132, 'f1', 'fs', 'a'),
        ('~10', 'Full market test', 'days to weeks', 'The whole company runs: page, outreach, booked calls, payments.', 84, 'f2', 'gs', 'g'),
        ('1 or 2', 'Real pull', 'what you wake up to', 'Replies, calls or money from strangers. Everything else was killed.', 48, 'f2', 'gs', 'g'),
    ]
    o.append(text(24, 44, 'THEN POINT IT AT 1,000 IDEAS', 'e a'))
    o.append(text(W - 24, 44, 'cheapest test first, real market last', 'b s', 'end'))
    xs = [x0 + i * (cw + gap) for i in range(4)]
    for i in range(3):
        h1, h2 = cols[i][4], cols[i + 1][4]
        a, b = xs[i] + cw, xs[i + 1]
        o.append(f'<path d="M{a} {mid - h1 / 2}L{b} {mid - h2 / 2}V{mid + h2 / 2}L{a} {mid + h1 / 2}z" class="sunk"/>')
    for i, (n, title, when, body, h, fill, stroke, tone) in enumerate(cols):
        x = xs[i]
        c = x + cw / 2
        o.append(f'<rect x="{x}" y="{mid - h / 2}" width="{cw}" height="{h}" rx="8" class="{fill}"/><rect x="{x}" y="{mid - h / 2}" width="{cw}" height="{h}" rx="8" class="{stroke}" stroke-width="1.4"/>')
        o.append(text(c, mid + 10, n, 'n t', 'middle'))
        o.append(text(x + 2, 302, title, 'h t'))
        o.append(text(x + 2, 322, when, 'b ' + tone))
        o.append(para(x + 2, 346, body, 'b s', 34, 18))
    # real results grade the synthetic panel
    a, b = xs[2] + cw / 2, xs[0] + cw / 2
    o.append(f'<path d="M{a} 418V440H{b}V425" class="lg"/><path d="M{b} 418l-5 9h10z" class="ahg"/>')
    o.append(text((a + b) / 2, 460, 'what real people did grades the synthetic panel', 'b g', 'middle'))
    o.append(text(W - 24, 460, 'counts are illustrative', 'b s', 'end'))
    return svg(W, H, 'From 1,000 ideas to the few with real pull', 'A funnel. 1,000 ideas go through a synthetic panel, which takes minutes each and is never counted as evidence. About 100 go on to real interviews with screened people, about a day. About 10 go on to a full market test, days to weeks. One or two show real pull. What real people did grades the synthetic panel. The counts are illustrative.', ''.join(o))


suffix = '-dark-preview' if force_dark else ''
open(f'{out_dir}/company-in-a-box{suffix}.svg', 'w').write(box())
open(f'{out_dir}/idea-funnel{suffix}.svg', 'w').write(funnel())
