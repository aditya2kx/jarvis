"""Which store an Instagram post is about, and why.

Written words first (address, city, tags), then the pictures: a model compares them with photos of each store and
reports only what it sees; the rules here decide. A clear sign for one store settles it; otherwise two weaker ones that
agree. Signs that disagree are left for a person. The patterns are each store's own, in ``stores/*.json``.
"""

from __future__ import annotations

import base64
import io
import json
import logging
import os
import re
import urllib.error
import urllib.request

from PIL import Image

log = logging.getLogger("store_tasks")

MODEL = "gemini-4-helium"
TEXAS = re.compile(r"\btexas\b|\btx\b", re.I)
ELSEWHERE = re.compile(r"\b(berkeley|los gatos|san francisco|bay area|beverly hills|livermore|palo alto|san jose|sacramento|walnut creek|petaluma|"
                       r"san juan capistrano|burlingame|fremont|san carlos|pasadena|marina del rey|santa cruz)\b", re.I)
MAX_VIDEO = 14_000_000  # one request takes 20 MB, a third more once encoded
PROMPT = """You check which Palmetto Superfoods store an Instagram post was made at. First come reference photos of the Texas stores.
{looks}
Palmetto also has about 20 California stores; many share cups, menus, wood walls and similar decor. Report only what you actually see. Product-only pictures never identify a store. If unsure, say none.
Say whether the name or logo Palmetto can be read anywhere in it: on a cup, a bowl, a sign or in text.
Report on-screen text word for word where it names a place. Other-city evidence (a California city or store) matters too."""


def _hits(patterns: list[str], text: str) -> list[str]:
    return [m[0] for p in patterns if (m := re.search(p, text, re.I))]


def decide(post: dict, stores: list[dict], seen: dict | None, visit: dict | None = None) -> dict:
    """``{"stores", "why", "check"}``. ``check`` is the question for a person, or None when the answer is clear. ``visit``: marketing
    told this store the creator was coming; it settles a post that names no store itself."""
    written = f"{post['caption']}\n{post['place']}"
    on_screen = (seen or {}).get("place_text_on_screen") or ""
    pictured, sure = (seen or {}).get("store_from_pictures"), (seen or {}).get("how_sure")
    clear: dict[str, list[str]] = {}
    weak: dict[str, dict[str, str]] = {}
    for s in stores:
        how, sid = s["instagram"], s["id"]
        clear[sid] = [f"The {what} says {h}" for what, text in (("post", written), ("picture", on_screen)) for h in _hits(how["hard"], text)[:1]]
        if pictured == sid and sure == "certain":
            clear[sid].append(f"Pictures show the {s['name']} store")
        weak[sid] = {re.sub(r"\W", "", h.lower()): f"The post says {h}" for h in _hits(how["strong"], written)}
        weak[sid] |= {f"by {re.sub(r'\W', '', h.lower())}": f"The creator's name says {h}" for h in _hits(how["creator"], post["name"])}
        if pictured == sid and sure != "certain":
            weak[sid]["pictures"] = f"Pictures look like the {s['name']} store"
        if visit and visit["store"] == sid:
            weak[sid]["visit"] = f"Marketing said this creator would visit {s['name']} on {visit['day']:%b} {visit['day'].day}"
    names = {s["id"]: s["name"] for s in stores}
    placed = [i for i in clear if clear[i]]
    away = pictured == "other" and sure == "certain"
    if placed:
        why = ". ".join(w for i in placed for w in clear[i])
        by_picture = [i for i in placed if any(w.startswith("Pictures show") for w in clear[i])]
        if away and not any(w.startswith("The picture") for i in placed for w in clear[i]):
            return {"stores": [], "why": why, "check": f"{why}, but the pictures look like another Palmetto"}
        if by_picture and len(placed) > 1 and not all(_hits(s["instagram"]["hard"], written) for s in stores if s["id"] in placed):
            return {"stores": [], "why": why, "check": f"{why}"}
        return {"stores": sorted(placed), "why": why, "check": None}
    reasons = lambda i: ". ".join(weak[i].values())
    if not ELSEWHERE.search(f"{written}\n{on_screen}\n{(seen or {}).get('other_city') or ''}") and not away:
        if visit:
            return {"stores": [visit["store"]], "why": reasons(visit["store"]), "check": None}
        strong = [i for i in weak if len(weak[i]) > 1]
        hinted = [i for i in weak if weak[i]]
        if strong:
            return {"stores": sorted(hinted), "why": ". ".join(reasons(i) for i in hinted), "check": None}
        if hinted:
            return {"stores": [], "why": reasons(hinted[0]), "check": f"{reasons(hinted[0])}, and nothing else shows it is {names[hinted[0]]}"}
        if TEXAS.search(written):
            return {"stores": sorted(weak), "why": "The post says Texas but not which store", "check": None}
        return {"stores": [], "why": "Nothing points to one of our stores", "check": None}
    hinted = [i for i in weak if weak[i]]
    if hinted:
        return {"stores": [], "why": reasons(hinted[0]), "check": f"{reasons(hinted[0])}, but it also points to another Palmetto"}
    return {"stores": [], "why": "About another Palmetto", "check": None}


# ── pictures ────────────────────────────────────────────────────────────────

def fetch(url: str, most: int = MAX_VIDEO) -> bytes:
    """A picture or video from Instagram's servers. Some of their hosts are regional, so the general one is tried next."""
    for u in (url, re.sub(r"^https://[^/]+/", "https://scontent.cdninstagram.com/", url)):
        try:
            with urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=60) as r:
                data = r.read(most + 1)
            if len(data) > most:
                raise ValueError("too large")
            return data
        except urllib.error.HTTPError:
            raise
        except urllib.error.URLError as e:
            failed = e
    raise failed


def small(data: bytes, side: int = 640, square: bool = False) -> bytes:
    im = Image.open(io.BytesIO(data)).convert("RGB")
    if square:
        s, (w, h) = min(im.size), im.size
        im = im.crop(((w - s) // 2, int((h - s) * .4), (w + s) // 2, int((h - s) * .4) + s))
    im.thumbnail((side, side))
    out = io.BytesIO()
    im.save(out, "JPEG", quality=78)
    return out.getvalue()


def _part(data: bytes, mime: str = "image/jpeg") -> dict:
    return {"inline_data": {"mime_type": mime, "data": base64.b64encode(data).decode()}}


def _media(post: dict) -> list[dict]:
    if post.get("video"):
        try:
            return [_part(fetch(post["video"]), "video/mp4")]
        except (ValueError, OSError) as e:  # too large or gone: its cover still says something
            log.info("store-tasks instagram video skipped post=%s err=%r", post["id"], e)
    return [_part(small(fetch(u))) for u in post["pictures"][:8]]


def ask(parts: list[dict], shape: dict):
    """One question to the model, answered in the given shape."""
    body = {"contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"temperature": 0, "responseMimeType": "application/json", "responseSchema": shape}}
    req = urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    req.add_header("x-goog-api-key", os.environ["STORE_TASKS_GEMINI_TOKEN"].strip())
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.loads(json.loads(r.read())["candidates"][0]["content"]["parts"][-1]["text"])


def look(post: dict, stores: list[dict], reference: dict[str, list[bytes]]) -> dict | None:
    """What the pictures show, or None when they could not be checked; the words then decide alone."""
    try:
        media = _media(post)
        if not media:
            return None
        parts: list[dict] = [{"text": PROMPT.format(looks="\n".join(s["instagram"]["looks"] for s in stores))}]
        for s in stores:
            for photo in reference.get(s["id"], []):
                parts += [{"text": f"Reference photo, {s['id']} ({s['name']}):"}, _part(photo)]
        parts += [{"text": f"Now the post to check. Its caption: {post['caption'][:800]}"}, *media]
        text = {"type": "string"}
        shape = {"type": "object", "properties": {
            "store_from_pictures": {"type": "string", "enum": [*(s["id"] for s in stores), "other", "none"]},
            "how_sure": {"type": "string", "enum": ["certain", "likely", "weak"]}, "evidence": text, "place_text_on_screen": text, "other_city": text,
            "palmetto_shown": {"type": "boolean"}}}
        shape["required"] = list(shape["properties"])
        return ask(parts, shape)
    except Exception as e:
        log.error("store-tasks fail reason=instagram_pictures post=%s err=%r", post["id"], e)
        return None
