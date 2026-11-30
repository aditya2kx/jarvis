"""Read-only spike of ADP Timecards' "Add new entry" form on a day that already
has punches (Issue #576). Never clicks Save: opens the day, adds a blank entry,
records what the form's time boxes are and which way of entering a time takes,
then Back discards the form.

Run through the console write path with ``BHAGA_PUNCH_FIX_SPIKE=1``; every
finding is a greppable ``[punch-spike]`` line plus screenshots / DOM excerpts in
the evidence folder.
"""

from __future__ import annotations

import datetime
import json
import re
from typing import Callable, Optional

from skills.adp_run_automation import timecard_fix_backend as tfb
from skills.adp_run_automation.locators import last

_BOX_FACTS_JS = r"""
(els) => els.map((el) => {
  const r = el.getBoundingClientRect();
  const host = el.getRootNode() && el.getRootNode().host;
  let anc = el;
  for (let i = 0; i < 6 && anc.parentElement; i++) anc = anc.parentElement;
  return {
    tag: el.tagName, type: el.type || null, value: el.value ?? null,
    readOnly: !!el.readOnly, disabled: !!el.disabled,
    ariaReadonly: el.getAttribute('aria-readonly'), ariaDisabled: el.getAttribute('aria-disabled'),
    inShadow: !!host, host: host ? host.tagName : null,
    rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
    focused: document.activeElement === el || (host && host.shadowRoot && host.shadowRoot.activeElement === el),
    connected: el.isConnected,
    html: el.outerHTML.slice(0, 400),
    context: anc.outerHTML.slice(0, 6000),
  };
})
"""

_SET_VALUE_JS = r"""
(el, v) => {
  const proto = Object.getPrototypeOf(el);
  const set = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (set) set.call(el, v); else el.value = v;
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
  return el.value;
}
"""


def _say(tag: str, data) -> None:
    print(f"[punch-spike] {tag} {json.dumps(data, default=str)[:3500]}")


def spike_add_entry(
    ui: "tfb.PlaywrightTimecardUi",
    *,
    date: datetime.date,
    in_time: str,
    out_time: str,
    keep: Callable[[str], Optional[str]],
) -> str:
    """Probe the add form; returns a one-line summary. ``keep(path)`` uploads an artifact."""
    page, frame = ui.page, ui.frame

    def shot(tag: str) -> None:
        path = ui.evidence(f"spike-{tag}")
        if path:
            _say("shot", {"tag": tag, "uri": keep(path)})

    def dump(tag: str, text: str) -> None:
        ui.evidence_dir.mkdir(parents=True, exist_ok=True)
        path = ui.evidence_dir / f"punch-spike-{tag}.txt"
        path.write_text(text)
        _say("dump", {"tag": tag, "uri": keep(str(path))})

    def boxes(name: str):
        return frame.get_by_role("textbox", name=re.compile(rf"^\s*{name}\b"))

    def facts(name: str) -> list:
        try:
            got = boxes(name).evaluate_all(_BOX_FACTS_JS)
        except Exception as exc:  # noqa: BLE001
            return [{"error": f"{type(exc).__name__}: {exc}"[:300]}]
        for i, f in enumerate(got):
            dump(f"{name.replace(' ', '-').lower()}-{i}-context", f.pop("context", ""))
        return got

    summary = []
    _say("frames", {"timecard_iframes": page.locator(
        f'iframe[name="{tfb.tub.TIMECARDS_FRAME_NAME}"]').count()})
    ui.open_day(tfb.day_button_label(date))
    _say("before", {"entries": tfb.parse_day_panel(ui._snap())})
    frame.get_by_role("button", name="Add new entry", exact=True).click(timeout=10_000)

    # Does the form settle, or keep being replaced?
    for t in range(8):
        page.wait_for_timeout(500)
        _say("settle", {"t_ms": (t + 1) * 500, "in": boxes("In Time").count(),
                        "out": boxes("Out Time").count()})
    snap = ui._snap()
    dump("aria-after-add", snap)
    shot("after-add")
    for name in ("In Time", "Out Time"):
        _say("boxes", {"name": name, "facts": facts(name)})

    try:
        last(boxes("In Time")).scroll_into_view_if_needed(timeout=5_000)
        _say("scroll", {"ok": True})
    except Exception as exc:  # noqa: BLE001
        _say("scroll", {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:300]})
    shot("scrolled")

    def attempt(label: str, name: str, ampm: str, fn) -> bool:
        box = last(boxes(name))
        try:
            fn(box, ampm)
            page.wait_for_timeout(500)
            shown = box.input_value(timeout=3_000).strip()
        except Exception as exc:  # noqa: BLE001
            _say("try", {"how": label, "box": name, "ok": False,
                         "error": f"{type(exc).__name__}: {exc}"[:400]})
            return False
        ok = bool(shown) and tfb.parse_ampm(shown) == tfb.parse_ampm(ampm)
        _say("try", {"how": label, "box": name, "ok": ok, "shown": shown})
        return ok

    def fill(box, v):
        box.fill(v, timeout=5_000)

    def click_type(box, v):
        box.click(timeout=5_000)
        box.press("ControlOrMeta+a")
        box.press_sequentially(v, delay=60)

    def focus_keyboard(box, v):
        box.focus(timeout=5_000)
        page.keyboard.press("ControlOrMeta+a")
        page.keyboard.type(v, delay=60)

    def force_click_type(box, v):
        box.click(timeout=5_000, force=True)
        page.keyboard.press("ControlOrMeta+a")
        page.keyboard.type(v, delay=60)

    def js_value(box, v):
        box.evaluate(_SET_VALUE_JS, v)

    ways = [("fill", fill), ("click+type", click_type), ("focus+keyboard", focus_keyboard),
            ("force-click+keyboard", force_click_type), ("js-value+events", js_value)]
    for name, hhmm in (("In Time", in_time), ("Out Time", out_time)):
        ampm = tfb.to_ampm(hhmm)
        worked = next((label for label, fn in ways if attempt(label, name, ampm, fn)), None)
        summary.append(f"{name}={worked or 'none'}")
        if name == "In Time":
            page.keyboard.press("Tab")
    shot("filled")
    _say("boxes-after", {"in": facts("In Time"), "out": facts("Out Time")})

    ui.back()
    page.wait_for_timeout(1000)
    dump("aria-after-back", ui._snap())
    shot("after-back")
    _say("done", {"summary": summary})
    return "spike: " + ", ".join(summary)
