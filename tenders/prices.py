#!/usr/bin/env python3
"""Поиск цен на товар в интернет-магазине Satu.kz (Казахстан).

Открывает страницу поиска в обычном браузере и читает структурированные данные страницы
(schema.org, JSON-LD): название, бренд, цена, ссылка. Один запрос на товар, с паузой;
защиту сайта не обходит. Если сайт отвечает ошибкой, она возвращается в JSON.

Использование:
    python tenders/prices.py --query "насос ручной гидравлический 2л" --query "кабель силовой ВВГ"
Результат: JSON {ok, results: [{query, ok, error, used_query, offers: [{name, brand, price, url, ...}]}]}
Предложения отсортированы по цене; в поле relevance доля слов запроса, найденных в названии.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request

from playwright.sync_api import sync_playwright

SEARCH = "https://satu.kz/search?search_term={q}"


def tokens(text):
    """Слова запроса: основа русских слов (первые 5 букв) и числа/модели целиком."""
    out = []
    for w in re.findall(r"[\w,.\-]+", (text or "").lower().replace("ё", "е")):
        w = w.strip(".,-")
        if len(w) < 2:
            continue
        out.append(w if re.search(r"\d", w) else w[:5])
    return out


def relevance(query, name):
    toks = tokens(query)
    if not toks:
        return 0.0
    hay = (name or "").lower().replace("ё", "е")
    hit = 0
    for t in toks:
        if re.search(r"\d", t):
            # числа и модели ищем целиком: «2л» не должно совпадать с «3,2л»
            if re.search(r"(?<![\d,.\-])" + re.escape(t) + r"(?![\d])", hay):
                hit += 1
        elif t in hay:
            hit += 1
    return hit / len(toks)


def to_number(v):
    try:
        return float(str(v).replace(" ", "").replace(",", "."))
    except (TypeError, ValueError):
        return None


def parse_offers(page):
    blocks = page.evaluate(
        "()=>[...document.querySelectorAll('script[type=\"application/ld+json\"]')].map(s=>s.textContent)"
    )
    offers = []
    for raw in blocks:
        try:
            data = json.loads(raw)
        except Exception:
            continue
        for d in data if isinstance(data, list) else [data]:
            if not isinstance(d, dict) or d.get("@type") != "ItemList":
                continue
            for el in d.get("itemListElement", []):
                it = el.get("item") if isinstance(el, dict) else None
                if not isinstance(it, dict):
                    continue
                of = it.get("offers") or {}
                if isinstance(of, list):
                    of = of[0] if of else {}
                price = to_number(of.get("price") if of.get("price") is not None else of.get("lowPrice"))
                if price is None:
                    continue
                offers.append(
                    {
                        "name": it.get("name"),
                        "brand": (it.get("brand") or {}).get("name") if isinstance(it.get("brand"), dict) else None,
                        "price": price,
                        "price_from": of.get("price") is None and of.get("lowPrice") is not None,  # «от …»
                        "currency": of.get("priceCurrency"),
                        "url": it.get("url"),
                        "in_stock": "InStock" in str(of.get("availability", "")),
                        "source": "satu.kz",
                    }
                )
    return offers


def search_one(page, query, timeout_s):
    res = {"query": query, "used_query": query, "ok": False, "error": None, "offers": []}
    for attempt, q in enumerate([query, " ".join(query.split()[:3])]):
        if attempt and (len(query.split()) <= 3 or len([o for o in res["offers"] if o["relevance"] >= 0.6]) >= 3):
            break
        res["used_query"] = q
        try:
            r = page.goto(SEARCH.format(q=urllib.parse.quote(q)), wait_until="domcontentloaded", timeout=timeout_s * 1000)
            page.wait_for_timeout(3500)
        except Exception as exc:
            res["error"] = f"Не удалось открыть Satu.kz: {str(exc)[:120]}"
            return res
        if r is None or r.status != 200:
            res["error"] = f"Satu.kz вернул HTTP {r.status if r else '—'}"
            return res
        offers = parse_offers(page)
        for o in offers:
            o["relevance"] = round(relevance(query, o["name"]), 2)
        res["offers"] = offers
        res["ok"] = True
        time.sleep(1)
    res["offers"].sort(key=lambda o: o["price"])
    return res


# ---- Serper.dev (Google Покупки): второй источник цен --------------------------------
# Включается, если задан SERPER_API_KEY. Берём только цены в тенге. Другие валюты берём, если задан курс:
#   SERPER_FX="USD=480,EUR=520,RUB=5.3,CNY=66"  (сколько тенге стоит единица валюты; пошлина и доставка НЕ учтены)
SERPER_URL = os.environ.get("SERPER_URL", "https://google.serper.dev/shopping")
CUR = {"₸": "KZT", "тг": "KZT", "kzt": "KZT", "т": "KZT", "$": "USD", "usd": "USD", "€": "EUR", "eur": "EUR", "₽": "RUB", "руб": "RUB", "rub": "RUB", "¥": "CNY", "cny": "CNY", "rmb": "CNY"}


def fx_rates():
    out = {}
    for part in (os.environ.get("SERPER_FX") or "").split(","):
        if "=" in part:
            k, v = part.split("=", 1)
            n = to_number(v)
            if n:
                out[k.strip().upper()] = n
    return out


def parse_price(text):
    """«12 500 ₸», «₸12,500», «$9.99» -> (число, валюта) или (None, None)."""
    t = str(text or "").strip().lower()
    m = re.search(r"(\d[\d\s\u00a0.,]*)", t)
    if not m:
        return None, None
    num = m.group(1).strip().replace("\u00a0", "").replace(" ", "")
    if re.fullmatch(r"\d{1,3}([.,]\d{3})+", num):  # 12.500 или 12,500 — разделитель тысяч
        num = re.sub(r"[.,]", "", num)
    elif re.search(r"[.,]\d{1,2}$", num):  # десятичная часть
        head, tail = re.split(r"[.,](?=\d{1,2}$)", num)
        num = re.sub(r"[.,]", "", head) + "." + tail
    else:
        num = re.sub(r"[.,]", "", num)
    cur = None
    for sym, code in CUR.items():
        if sym in t.replace(m.group(1), ""):
            cur = code
            break
    try:
        return float(num), cur
    except ValueError:
        return None, None


def serper_offers(query, key, timeout_s, rates):
    body = json.dumps({"q": query, "gl": "kz", "hl": "ru", "num": 40}).encode()
    req = urllib.request.Request(SERPER_URL, data=body, headers={"X-API-KEY": key, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout_s) as r:
        data = json.loads(r.read().decode("utf-8", "replace"))
    offers, skipped = [], 0
    for it in data.get("shopping", []) or []:
        price, cur = parse_price(it.get("price"))
        if price is None:
            continue
        if cur in (None, "KZT"):
            kzt = price
        elif cur in rates:
            kzt = round(price * rates[cur])
        else:
            skipped += 1
            continue
        offers.append({
            "name": it.get("title"), "brand": None, "price": kzt, "price_from": False,
            "currency": "KZT", "orig_price": it.get("price") if cur not in (None, "KZT") else None,
            "url": it.get("link"), "in_stock": True, "source": str(it.get("source") or "Google Покупки"),
        })
    return offers, skipped


def main():
    ap = argparse.ArgumentParser(description="Цены на товары (Satu.kz)")
    ap.add_argument("--query", action="append", required=True, help="что искать (можно несколько раз)")
    ap.add_argument("--timeout", type=int, default=40)
    ap.add_argument("--max-offers", type=int, default=40)
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--chrome-path", default=os.environ.get("CHROME_PATH"))
    args = ap.parse_args()

    out = {"ok": False, "error": None, "results": []}
    try:
        with sync_playwright() as p:
            kw = {"headless": not args.headed}
            if args.chrome_path:
                kw["executable_path"] = args.chrome_path
            browser = p.chromium.launch(**kw)
            try:
                page = browser.new_context(locale="ru-RU").new_page()
                for q in args.query:
                    r = search_one(page, q, args.timeout)
                    r["offers"] = r["offers"][: args.max_offers]
                    out["results"].append(r)
                    if r["error"] and "HTTP" in r["error"]:
                        break  # ошибку сайта не повторяем
            finally:
                browser.close()
    except Exception as exc:
        out["error"] = str(exc)[:300]
    # Второй источник: Google Покупки через Serper.dev (если задан SERPER_API_KEY).
    key = os.environ.get("SERPER_API_KEY")
    if key:
        rates = fx_rates()
        while len(out["results"]) < len(args.query):  # Satu мог не открыться: заводим пустые записи
            out["results"].append({"query": args.query[len(out["results"])], "used_query": args.query[len(out["results"])], "ok": False, "error": None, "offers": []})
        for r in out["results"]:
            try:
                extra, skipped = serper_offers(r["query"], key, args.timeout, rates)
            except Exception as exc:
                r["serper_error"] = str(exc)[:120]
                continue
            for o in extra:
                o["relevance"] = round(relevance(r["query"], o["name"]), 2)
            r["offers"] = sorted(r["offers"] + extra, key=lambda o: o["price"])[: args.max_offers]
            r["serper_skipped_foreign"] = skipped
            if extra:
                r["ok"], r["error"] = True, None
        out["error"] = None
    out["ok"] = any(r["ok"] for r in out["results"])
    if not out["ok"] and not out["error"]:
        out["error"] = next((r["error"] for r in out["results"] if r["error"]), "Нет данных")
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0 if out["ok"] else 2)


if __name__ == "__main__":
    main()
