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
  const all = [...document.querySelectorAll('.calendar-row .unavailability-color')]
    .map(e => e.closest('.detail-section') || e.parentElement)
    .filter((e, i, a) => a.indexOf(e) === i && /unavailab/i.test(norm(e)));
  if (pick != null && all[pick]) { all[pick].scrollIntoView({ block: 'center' }); all[pick].setAttribute('data-jarvis-unavail', '1'); }
  return all.map(e => {
    const row = e.closest('.calendar-row'); const n = row && row.querySelector('.worker-name');
    return { name: n ? norm(n) : '', text: norm(e).slice(0, 120), html: e.outerHTML.slice(0, 2500) };
  });
}
"""

# Marks the open pane's on/off controls and lists them.
TOGGLES_JS = r"""
() => {
  const out = [];
  document.querySelectorAll('sdf-focus-pane').forEach(p => {
    if (!p.getBoundingClientRect().width) return;
    p.querySelectorAll('sdf-checkbox, sdf-switch, sdf-radio-button, input[type=checkbox], input[type=radio]').forEach(e => {
      if (!e.getBoundingClientRect().width || e.name === 'employeeGroup') return;
      e.setAttribute('data-jarvis-toggle', String(out.length));
      out.push((e.getAttribute('label') || e.innerText || e.getAttribute('aria-label') || e.id || e.tagName).trim());
    });
  });
  return out;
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
            options = [o for o in frame.evaluate(wb.PICKER_JS) if o["name"]]
            frame.locator(f"input[name=employeeGroup][value='{options[0]['value']}']").check(force=True, timeout=5000)
            wb._click(frame, r"^\s*Next\b", what="Next")
            page.wait_for_timeout(2500)
            shot("create-step2")
            for opt in ("Daily", "Weekly", "Custom"):
                sel = frame.locator("sdf-focus-pane sdf-select-simple").first
                sel.click(timeout=5000)
                page.wait_for_timeout(1200)
                shot(f"repeats-open-{opt}")
                hit = frame.get_by_role("option", name=re.compile(opt, re.I))
                print(f"[unavail_spike] repeats {opt}: {hit.count()} of {frame.get_by_role('option').all_inner_texts()}")
                if hit.count():
                    hit.first.click(timeout=5000)
                    page.wait_for_timeout(1500)
                    shot(f"repeats-{opt}")
                else:
                    page.keyboard.press("Escape")

        def strings() -> None:
            """ADP's own scripts and locale files: every phrase around unavailability deletes."""
            urls = frame.evaluate("() => performance.getEntriesByType('resource').map(e => e.name)")
            found = []
            for u in urls:
                if not re.search(r"\.(js|json)(\?|$)|i18n|locale|resource", u):
                    continue
                try:
                    body = frame.evaluate("u => fetch(u).then(r => r.text())", u)
                except Exception:  # noqa: BLE001
                    continue
                for m in re.finditer(r"unavailab", body, re.I):
                    found.append(f"{u.split('?')[0][-60:]} @{m.start()}: {body[max(0, m.start() - 200):m.end() + 300]!r}")
            f = out / "adp-unavail-strings.txt"
            f.write_text("\n".join(urls) + "\n\n" + "\n".join(found))
            print(f"[unavail_spike] {len(urls)} urls {len(found)} hits {upload_evidence(f, refresh_date=dt.date.today())}")

        def toggles(name: str) -> None:
            """Flip each on/off control of an unsaved form and record what it reveals."""
            for i, label in enumerate(frame.evaluate(TOGGLES_JS)):
                try:
                    frame.locator(f"[data-jarvis-toggle='{i}']").first.click(timeout=4000)
                    page.wait_for_timeout(1200)
                    shot(f"{name}-toggle-{i}")
                except Exception as exc:  # noqa: BLE001
                    print(f"[unavail_spike] toggle {i} {label!r}: {type(exc).__name__}")

        def block(kind: str, want: re.Pattern, repeats: bool) -> None:
            blocks = frame.evaluate(BLOCKS_JS, None)
            pick = next((i for i, b in enumerate(blocks) if want.search(b["text"])
                         and bool(re.search(r"repeat|recur|refresh|rotate", b["html"], re.I)) == repeats), None)
            (out / f"blocks-{kind}.txt").write_text("\n\n".join(f"{b['name']} | {b['text']}\n{b['html']}" for b in blocks))
            upload_evidence(out / f"blocks-{kind}.txt", refresh_date=dt.date.today())
            if pick is None:
                raise RuntimeError(f"no {kind} block this week ({len(blocks)} blocks)")
            frame.evaluate(BLOCKS_JS, pick)
            page.wait_for_timeout(800)
            frame.locator("[data-jarvis-unavail='1'] .unavailability-color").first.click(timeout=8000)
            page.wait_for_timeout(2500)
            shot(f"{kind}-details")
            edit = wb._visible_button(frame, r"^\s*Edit\b")
            if edit is None:
                return
            edit.click(timeout=5000)
            page.wait_for_timeout(2500)
            shot(f"{kind}-edit")
            toggles(f"{kind}-edit")

        step("create", create)
        step("strings", strings)
    return 0
