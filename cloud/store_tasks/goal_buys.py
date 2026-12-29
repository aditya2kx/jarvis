"""The month's inventory spending: bank and card charges, with what was in each Amazon and WebstaurantStore order.

The charge is the amount. An order counts for the store it was delivered to, whichever store's card paid. One-offs
(decor, appliances, tools) don't count, nor does anything from HQ; the owner can move any product either way.
"""

from __future__ import annotations

import re

SOURCE = "Purchases"
# Who the stores buy inventory from, by how the charge reads. HQ and everything else is left out.
VENDORS = [(r"FOODSERVICE HOU|Brothers", "Brothers produce"), (r"^Amazon", "Amazon"), (r"H-E-B|Central Market", "H-E-B / Favor"),
           (r"Webstaurant", "WebstaurantStore"), (r"Terrasoul", "Terrasoul"), (r"Instacart", "Instacart"), (r"Artisana|Sana Market", "Artisana Market"),
           (r"\bFavor\b", "H-E-B / Favor")]
# Also a sales channel and a way to buy lunch: only a charge that accounting files as inventory is an order.
MAYBE = (r"DoorDash", "DoorDash")
INVENTORY = re.compile(r"inventory|cogs|ingredient|produce|packaging", re.I)
ITEMISED = ("Amazon", "WebstaurantStore")
ONE_OFF = re.compile(r"christma|valentine|decor|garland|artificial|coat rack|a[- ]frame|sign holder|ticket holder|ipad|dispenser|cabinet|shelf(?! life| stable)|shelving|"
                     r"scale|whisk|measuring cup|funnel|scoop|blender|vitamix|appliance|door stop|command|membership", re.I)
FOOD = re.compile(r"terrasoul|nature's charm|matcha|madhava|nucolato|manukora|spread the love|frontier|once again|califia|now foods|bee po|cashew|"
                  r"macadamia|almond|coconut|honey|protein|cacao|butter|seed|\boats?\b", re.I)


def one_off(title: str) -> bool:
    """Food never is, whatever else its long product name mentions."""
    return bool(ONE_OFF.search(title)) and not FOOD.search(title)


def cents(x: float) -> int:
    return round(x * 100)


def vendor(name: str, merchant: str, amount: int = 1, category: str = "") -> str | None:
    if re.search(MAYBE[0], f"{merchant} {name}", re.I):
        return MAYBE[1] if amount > 0 and INVENTORY.search(category) else None
    return next((v for p, v in VENDORS if re.search(p, merchant or name, re.I) or v == "Brothers produce" and re.search(p, name, re.I)), None)


def share(items: list[dict], total: int) -> list[dict]:
    """Product prices in cents, made to add up to what was charged: tax goes on what is not food, and shipping and
    discounts on everything."""
    extra = total - sum(i["value"] for i in items)
    on = [i for i in items if not FOOD.search(i["title"])] if extra > 0 else items
    on = on or items
    base = sum(i["value"] for i in on)
    if not extra or not base:
        return items
    for i in on:
        i["value"] += round(extra * i["value"] / base)
    max(on, key=lambda i: i["value"])["value"] += total - sum(i["value"] for i in items)
    return items


def prepare(orders: list[dict]) -> list[dict]:
    """Orders as read from the emails (dollars) → cents, with the total shared over the products."""
    out = []
    for o in orders:
        items = [{"title": i["title"], "qty": i.get("qty", 1), "value": cents(i["value"])} for i in o["items"]]
        listed, total = sum(i["value"] for i in items), cents(o["total"])
        out.append({**o, "total": total, "listed": listed, "items": share(items, total), "used": False})
    return out


def match(orders: list[dict], who: str, store: str, amount: int) -> tuple[dict, list[dict]] | None:
    """The order a charge paid for: all of it, or the products of one shipment, which are listed together in the email.
    Any other mix of products could add up by chance, so it is not tried."""
    for same in (True, False):
        for o in orders:
            if o["vendor"] == who and (o["store"] == store) == same and o["total"] == amount and not o["used"]:
                o["used"] = True
                return o, o["items"]
    for o in orders:
        if o["vendor"] != who or o["store"] != store or o["used"] or o["listed"] > o["total"]:
            continue
        n = len(o["items"])
        for a in range(n):
            for b in range(a + 1, n + 1):
                if b - a < n and abs(sum(i["value"] for i in o["items"][a:b]) - amount) <= 1:
                    return o, o["items"][a:b]
    return None


def spending(charges: list[dict], orders: list[dict], names: dict[str, str]) -> dict[str, list[dict]]:
    """``charges``: ``{"store", "date", "name", "merchant", "amount", "pending", "category"}`` for every store.
    Returns each store's purchases for the screen, oldest first, in dollars."""
    ready, out = prepare(orders), {s: [] for s in names}
    for c in sorted(charges, key=lambda c: (c["date"], c["name"], c["amount"])):
        amount, store = cents(c["amount"]), c["store"]
        who = vendor(c["name"], c["merchant"], amount, c.get("category") or "")
        if not who:
            continue
        points = "POINTS" in c["name"]
        line = {"date": c["date"], "value": amount / 100,
                "title": ("Amazon points used" if points else who + (" refund" if amount < 0 else "")) + (" (pending)" if c["pending"] else "")}
        if who in ITEMISED and amount > 0:
            found = match(ready, who, store, amount)
            if found:
                order, items = found
                store = order["store"] if order["store"] in out else store
                line |= {"link": order["link"], "items": [{"title": i["title"], "qty": i["qty"], "value": i["value"] / 100, **({"skip": True} if one_off(i["title"]) else {})} for i in items]}
                if store != c["store"]:
                    line["note"] = f"Paid with {names[c['store']]}'s card, delivered to {names[store]}"
            else:
                line["note"] = "No order found, so all of it counts"
        out[store].append(line)
    return out


def item(store: str, month: str, lines: list[dict]) -> dict:
    return {"id": f"budget-{store}-{month}", "date": f"{month}-01", "title": "", "source": SOURCE, "store": store, "state": "counts", "lines": lines}
