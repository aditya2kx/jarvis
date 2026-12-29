"""What was in each Amazon and WebstaurantStore order, from the confirmation emails in the shops' shared inbox.

Only these two senders are read, and only the order number, delivery city, products and total are kept.
"""

from __future__ import annotations

import html
import logging
import re

from skills.gmail import inbox

log = logging.getLogger("store_tasks")

AMAZON, WEBSTAURANT = "auto-confirm@amazon.com", "orders@webstaurantstore.com"
KEEP = 400  # orders remembered; about a year for both stores

_MONEY = r"\$?([\d,]+(?:\.\d+)?)(?: USD)?"  # "29.5" and "28" as well as "36.24"
_AMAZON_ORDER = re.compile(r"(?P<city>[A-Za-z .]+), [A-Z]{2}(?: - On behalf of [^\n]*)?\nOrder #\n(?P<no>[\d-]+)\n(?P<body>.*?)\nGrand Total:\n" + _MONEY + "$", re.S | re.M)
_AMAZON_ITEM = re.compile(r"^\* (.+?)\nQuantity: (\d+)\n" + _MONEY + "$", re.M | re.S)
_WEB_ITEM = re.compile(r"^([^\n]+)\n[A-Z0-9-]+\n(?:Estimated Delivery:[^\n]*\n)?(\d+)\n\$" + _MONEY + r"\n\$" + _MONEY + "$", re.M)
_TRACK = re.compile(r'href="(https://www\.webstaurantstore\.com/myaccount:trackorder/[^"]+)"')


def _money(text: str) -> float:
    return float(text.replace(",", ""))


def _lines(text: str) -> str:
    """One thing per line, without blank lines or runs of spaces."""
    return "\n".join(s for s in (re.sub(r"\s+", " ", line).strip() for line in text.splitlines()) if s)


def amazon(message: dict) -> list[dict]:
    text = _lines(inbox.text(message["payload"], "text/plain"))
    return [{"vendor": "Amazon", "city": m["city"].split(" - ")[-1].strip(), "no": m["no"], "total": _money(m[4]),
             "link": f"https://www.amazon.com/gp/your-account/order-details?orderID={m['no']}",
             # Amazon lists the price of one.
             "items": [{"title": t.replace("\n", " "), "qty": int(q), "value": round(int(q) * _money(p), 2)} for t, q, p in _AMAZON_ITEM.findall(m["body"])]}
            for m in _AMAZON_ORDER.finditer(text)]


def webstaurant(message: dict) -> list[dict]:
    page = re.sub(r"(?is)<(style|script|head)\b.*?</\1>", "", inbox.text(message["payload"], "text/html"))
    text = _lines(html.unescape(re.sub(r"<[^>]+>", "\n", page)))
    no, city = re.search(r"Order Number:\n(\d+)", text), re.search(r"\n([A-Za-z .]+), [A-Z]{2} \d{5}", text)
    total = re.search(r"\nTotal\n\(USD\)\n" + _MONEY, text)
    if not (no and city and total):
        return []
    body = text[text.find("\nTOTAL\n") + 7:text.find("\nSubtotal\n")]
    link = _TRACK.search(page)
    return [{"vendor": "WebstaurantStore", "city": city[1], "no": no[1], "total": _money(total[1]),
             "link": html.unescape(link[1]).split("&utm_")[0] if link else "https://www.webstaurantstore.com/myaccount/orders",
             "items": [{"title": t, "qty": int(q), "value": _money(line)} for t, q, _, line in _WEB_ITEM.findall(body)]}]


READERS = {AMAZON: amazon, WEBSTAURANT: webstaurant}


def read(messages: list[dict], names: dict[str, str]) -> list[dict]:
    """Orders for our stores. ``names``: store id → its city, as the emails write it."""
    stores, out = {n.lower(): s for s, n in names.items()}, []
    for message in messages:
        sender = next((s for s in READERS if inbox.genuine(message, s)), None)
        found = READERS[sender](message) if sender else []
        for o in found:
            store = stores.get(o.pop("city").lower())
            if store and o["items"]:
                out.append({**o, "store": store})
            else:
                log.warning("store-tasks goal_orders skipped order=%s store=%s items=%s", o["no"], store, len(o["items"]))
        if not found:
            log.warning("store-tasks goal_orders unread mail=%s sender=%s", message["id"], sender)
    return out


def fetch(grant: dict, days: int) -> list[dict]:
    access = inbox.token(grant)
    return [m for q in (f"from:{AMAZON} subject:Ordered", f"from:{WEBSTAURANT} subject:(thanks order)")
            for m in inbox.search(f"{q} newer_than:{days}d", access, 200)]


def merge(saved: list[dict], new: list[dict]) -> list[dict]:
    """Newest reading of each order, oldest first."""
    return list({(o["vendor"], o["no"]): o for o in [*saved, *new]}.values())[-KEEP:]
