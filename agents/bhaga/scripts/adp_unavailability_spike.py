"""Read-only walk of ADP Team Schedule's unavailability screens — Issue #431.

Records the Actions menu, the create form and one all-day + one timed entry's
details / Edit panes (text, buttons, fields, HTML, screenshot) to the run's GCS
evidence prefix, then backs out. Presses only Actions, menu items naming
unavailability, grid blocks and Edit: never Save, Delete, Approve or Reject.
"""

from __future__ import annotations

import datetime as dt
import pathlib
import re
import tempfile

from agents.bhaga.scripts.gcs_cache import upload_evidence
from skills.adp_run_automation import runner as r
from skills.adp_run_automation import schedule_write_backend as wb

MENU_JS = r"""
() => {
  const out = [];
  const walk = root => root.querySelectorAll('*').forEach(e => {
    if (/menuitem|option/.test(e.getAttribute('role') || '') || /MENU-ITEM|LIST-ITEM/.test(e.tagName)) {
      const b = e.getBoundingClientRect();
      const t = (e.innerText || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (b.width > 0 && t) out.push(e.tagName.toLowerCase() + ': ' + t.slice(0, 80));
    }
    if (e.shadowRoot) walk(e.shadowRoot);
  });
  walk(document);
  return [...new Set(out)];
}
"""

FIELDS_JS = r"""
() => {
  const out = [];
  const walk = root => root.querySelectorAll('*').forEach(e => {
    if (/^(INPUT|SELECT|TEXTAREA|SDF-(CHECKBOX|SWITCH|RADIO.*|SELECT.*|DATE.*|TIME.*|INPUT|COMBO.*))$/.test(e.tagName)) {
      const b = e.getBoundingClientRect();
      if (b.width > 0) out.push([e.tagName.toLowerCase(), ...['id', 'name', 'type', 'placeholder', 'label', 'aria-label',
        'data-e2e', 'data-id', 'aria-checked', 'checked', 'disabled'].filter(a => e.hasAttribute(a))
        .map(a => `${a}=${e.getAttribute(a)}`), `value=${e.value ?? ''}`].join(' '));
    }
    if (e.shadowRoot) walk(e.shadowRoot);
  });
  document.querySelectorAll('sdf-focus-pane').forEach(p => {
    const b = p.getBoundingClientRect(); if (b.width > 0) walk(p);
  });
  return out;
}
"""

PANE_HTML_JS = r"""
() => {
  const ser = e => {
    if (e.nodeType === 3) return e.textContent;
    if (e.nodeType !== 1 || /^(STYLE|SCRIPT|SVG)$/i.test(e.tagName)) return '';
    const at = [...e.attributes].filter(a => a.name !== 'style').map(a => ` ${a.name}="${a.value.slice(0, 80)}"`).join('');
    const kids = [...(e.shadowRoot ? e.shadowRoot.childNodes : []), ...e.childNodes].map(ser).join('');
    const t = e.tagName.toLowerCase();
    return `<${t}${at}>${kids}</${t}>\n`;
  };
  return [...document.querySelectorAll('sdf-focus-pane')]
    .filter(p => p.getBoundingClientRect().width > 0).map(ser).join('\n=====\n');
}
"""

# Every unavailability block drawn this week; marks block `pick` for a click.
BLOCKS_JS = r"""
(pick) => {
  document.querySelectorAll('[data-jarvis-unavail]').forEach(e => e.removeAttribute('data-jarvis-unavail'));
  const norm = e => (e.innerText || '').replace(/\s+/g, ' ').trim();
  const all = [...document.querySelectorAll('.calendar-row team-schedule-calendar-day *')]
    .filter(e => /^unavailab/i.test(norm(e)) && e.getBoundingClientRect().width > 0)
    .filter(e => ![...e.children].some(c => /^unavailab/i.test(norm(c))));
  if (pick != null && all[pick]) { all[pick].scrollIntoView({ block: 'center' }); all[pick].setAttribute('data-jarvis-unavail', '1'); }
  return all.map(e => {
    const row = e.closest('.calendar-row'); const n = row && row.querySelector('.worker-name');
    const path = []; let p = e;
    for (let i = 0; p && i < 6; i++, p = p.parentElement) path.push(p.tagName.toLowerCase() + '.' + String(p.className || '').split(' ')[0]);
    return { name: n ? norm(n) : '', text: norm(e).slice(0, 80), path: path.join(' < ') };
  });
}
"""


def run(store: str, week_start: dt.date, *, headless: bool = True) -> int:
    out = pathlib.Path(tempfile.mkdtemp(prefix="unavail-spike-"))
    n = 0

    with r.adp_session(store=store, headed=not headless) as (_ctx, page):
        frame = r._open_team_schedule(page)

        def shot(name: str) -> None:
            nonlocal n
            n += 1
            stem = f"unavail-spike-{n:02d}-{name}"
            png, txt = out / f"{stem}.png", out / f"{stem}.txt"
            page.screenshot(path=str(png))
            txt.write_text("\n\n".join([
                "--- text ---\n" + (frame.evaluate(wb.PANE_TEXT_JS) or ""),
                "--- buttons ---\n" + "\n".join(frame.evaluate(wb.PANE_BUTTONS_JS)),
                "--- fields ---\n" + "\n".join(frame.evaluate(FIELDS_JS)),
                "--- menu ---\n" + "\n".join(frame.evaluate(MENU_JS)),
                "--- html ---\n" + (frame.evaluate(PANE_HTML_JS) or ""),
            ]))
            for f in (png, txt):
                print(f"[unavail_spike] evidence {upload_evidence(f, refresh_date=dt.date.today())}")

        def step(name: str, fn) -> None:
            try:
                fn()
            except Exception as exc:  # noqa: BLE001 — record every screen we can reach
                print(f"BREADCRUMB unavail_spike step={name} error={type(exc).__name__}: {exc}"[:400])
                shot(f"failed-{name}")
            finally:
                wb._back_out(frame, page)

        r._ensure_show_unavailability(page, frame)
        wb.goto_week(frame, page, week_start)
        page.wait_for_timeout(2500)

        def create() -> None:
            wb._click(frame, r"^\s*Actions\b", what="Actions")
            page.wait_for_timeout(1200)
            shot("actions-menu")
            item = frame.get_by_text(re.compile(r"^\s*(create|add|new)\b.*(unavailab|availab|time off)", re.I))
            if not item.count():
                page.keyboard.press("Escape")
                raise RuntimeError("no create-unavailability item in Actions")
            item.first.click(timeout=5000)
            page.wait_for_timeout(3000)
            shot("create-form")

        def block(kind: str, want: re.Pattern) -> None:
            blocks = frame.evaluate(BLOCKS_JS, None)
            print(f"[unavail_spike] {len(blocks)} blocks, e.g. {blocks[:2]}")
            pick = next((i for i, b in enumerate(blocks) if want.search(b["text"])), None)
            if pick is None:
                raise RuntimeError(f"no {kind} block this week")
            frame.evaluate(BLOCKS_JS, pick)
            page.wait_for_timeout(800)
            frame.locator("[data-jarvis-unavail='1']").first.click(timeout=8000)
            page.wait_for_timeout(2500)
            shot(f"{kind}-details")
            edit = wb._visible_button(frame, r"^\s*Edit\b")
            if edit is None:
                return
            edit.click(timeout=5000)
            page.wait_for_timeout(2500)
            shot(f"{kind}-edit")

        step("create", create)
        step("all-day", lambda: block("all-day", re.compile(r"all day", re.I)))
        step("timed", lambda: block("timed", re.compile(r"\d{1,2}:\d{2}", re.I)))
    return 0
