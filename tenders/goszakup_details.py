#!/usr/bin/env python3
"""Подробности закупок goszakup.gov.kz: лоты и документация (техническая спецификация).

Открывает карточку объявления обычным GET (как браузер), читает вкладки «Лоты» и «Документация»,
скачивает файлы документации (PDF, DOCX) и делает по ним разбор по правилам, как для zakup.sk.kz.
Без обхода защиты, по одному запросу с паузой. Сайт медленный и открывается не из всех стран.

ВАЖНО: разбор страниц написан по общему виду карточки и мог не совпасть с реальной вёрсткой.
Поэтому HTML каждой вкладки сохраняется в --out-dir (gz_<номер>_<вкладка>.html), а если лоты или
файлы найти не удалось, в ответе есть предупреждение и ссылка на карточку. Это нужно, чтобы быстро
подогнать разбор под настоящую страницу.

Использование:
    python tenders/goszakup_details.py --ids 18029903 --out-dir /tmp/specs
Результат: JSON {ok, error, tenders: [...]} в том же виде, что и у zakup_details.py.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request
import zipfile
from html.parser import HTMLParser
from urllib.parse import urljoin

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from goszakup import BASE, UA, _Tables, to_number  # noqa: E402

try:
    from spec_digest import digest_pdf, format_digest
except Exception:  # нет pymupdf
    digest_pdf = format_digest = None

BASE = os.environ.get("GZ_BASE", BASE)  # для проверки на тестовом сервере
MAX_FILES = 6
MAX_BYTES = 15 * 1024 * 1024
FILE_HINT = re.compile(r"(download|/files?/|\.(pdf|docx?|xlsx?|rtf))", re.I)


class _Anchors(HTMLParser):
    """Ссылки страницы вместе с текстом."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.items = []
        self._href = None
        self._buf = []

    def handle_starttag(self, tag, attrs):
        if tag == "a" and dict(attrs).get("href"):
            self._href = dict(attrs)["href"]
            self._buf = []

    def handle_data(self, data):
        if self._href is not None:
            self._buf.append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self._href is not None:
            self.items.append((self._href, re.sub(r"\s+", " ", "".join(self._buf)).strip()))
            self._href = None


def get(url, timeout, binary=False):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "ru-RU,ru;q=0.9"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read(MAX_BYTES + 1)
        if binary:
            return r.status, raw, r.geturl(), r.headers
        return r.status, raw.decode(r.headers.get_content_charset() or "utf-8", "replace"), r.geturl(), r.headers


def tables_of(html):
    p = _Tables()
    p.feed(html)
    return p.tables


def kv_pairs(tables):
    """Пары «название поля: значение» из двухколоночных таблиц и таблиц с заголовком-слева."""
    out = {}
    for t in tables:
        for r in t["rows"]:
            c = r["cells"]
            if len(c) == 2 and c[0] and c[1]:
                out.setdefault(c[0].rstrip(":").lower(), c[1])
    return out


def find_col(header, *needles):
    for i, h in enumerate(header):
        low = h.lower()
        if any(n in low for n in needles):
            return i
    return None


def parse_lots(tables):
    """Таблица лотов: ищем таблицу, где в заголовке есть «наименование» и «количество/сумма/цена»."""
    for t in tables:
        rows = t["rows"]
        head = next((r["cells"] for r in rows if r["th"]), None) or (rows[0]["cells"] if rows else [])
        i_name = find_col(head, "наименование", "название")
        i_qty = find_col(head, "кол-во", "количество", "объем", "объём")
        i_price = find_col(head, "цена за ед", "цена")
        i_sum = find_col(head, "сумма", "стоимость")
        i_unit = find_col(head, "ед. изм", "единица", "ед.изм")
        i_num = find_col(head, "№ лота", "номер лота", "лот", "№")
        if i_name is None or (i_qty is None and i_sum is None):
            continue
        lots = []
        for r in rows:
            if r["th"]:
                continue
            c = r["cells"]
            if len(c) <= i_name or not c[i_name]:
                continue
            g = lambda i: c[i] if i is not None and i < len(c) else None  # noqa: E731
            qty, price, total = to_number(g(i_qty)), to_number(g(i_price)), to_number(g(i_sum))
            if price is None and total and qty:
                price = round(total / qty, 2)
            lots.append({
                "number": (g(i_num) or str(len(lots) + 1)).split(" ")[0],
                "name": g(i_name),
                "brief": None,
                "oktru_category": None,
                "exact_product": [g(i_name)],
                "quantity": qty,
                "unit": g(i_unit),
                "price_per_unit": price,
                "sum": total,
                "delivery": None,
                "duration": None,
                "spec_pdf": None,
                "spec_text": None,
            })
        if lots:
            return lots
    return []


def docx_text(path):
    try:
        with zipfile.ZipFile(path) as z:
            xml = z.read("word/document.xml").decode("utf-8", "replace")
    except Exception:
        return None
    xml = re.sub(r"</w:p>", "\n", xml)
    return re.sub(r"[ \t]+", " ", re.sub(r"<[^>]+>", "", xml)).strip()


def pdf_text(path):
    try:
        import fitz  # PyMuPDF

        with fitz.open(path) as d:
            return "\n".join(p.get_text() for p in d).strip()
    except Exception:
        return None


def safe_name(s):
    return re.sub(r"[^\w.\-]+", "_", s or "file")[:60]


def one_tender(tid, timeout_s, out_dir):
    res = {"id": tid, "ok": False, "error": None, "url": f"{BASE}/ru/announce/index/{tid}"}
    os.makedirs(out_dir, exist_ok=True)
    pages = {}
    for tab, suffix in (("main", ""), ("lots", "?tab=lots"), ("documents", "?tab=documents")):
        try:
            st, html, final, _ = get(res["url"] + suffix, timeout_s)
        except Exception as exc:
            if tab == "main":
                res["error"] = f"Портал не открылся: {str(exc)[:160]}"
                return res
            res.setdefault("warnings", []).append(f"вкладка {tab}: {str(exc)[:100]}")
            continue
        if st != 200:
            res["error"] = f"Портал вернул HTTP {st}"
            return res
        pages[tab] = html
        with open(os.path.join(out_dir, f"gz_{tid}_{tab}.html"), "w", encoding="utf-8") as fh:
            fh.write(html)
        time.sleep(1)

    kv = kv_pairs(tables_of(pages["main"]))
    pick = lambda *keys: next((v for k, v in kv.items() if any(x in k for x in keys)), None)  # noqa: E731
    res.update(
        number=pick("номер объявления") or str(tid),
        name=pick("наименование объявления", "наименование"),
        customer=pick("организатор", "заказчик"),
        sum=to_number(pick("сумма", "общая сумма")),
        accept_until=None,
        customer_phone=pick("телефон"),
        customer_email=pick("email", "e-mail", "почта"),
        lots=[],
        documents=[],
    )
    # Лоты: сначала вкладка «Лоты», потом основная страница.
    for tab in ("lots", "main"):
        if tab in pages:
            res["lots"] = parse_lots(tables_of(pages[tab]))
            if res["lots"]:
                break
    res["lots_total"] = len(res["lots"])
    if not res["lots"]:
        res["lots_warning"] = "Не удалось разобрать таблицу лотов на странице госзакупок, откройте закупку по ссылке"

    # Документация: ссылки на файлы на вкладке «Документация» (и на основной странице).
    seen, files = set(), []
    for tab in ("documents", "main"):
        if tab not in pages:
            continue
        an = _Anchors()
        an.feed(pages[tab])
        for href, text in an.items:
            if FILE_HINT.search(href) and href not in seen and not href.startswith("#"):
                seen.add(href)
                files.append((urljoin(BASE, href), text))
    texts = []
    for url, text in files[:MAX_FILES]:
        try:
            st, data, _, hdr = get(url, timeout_s * 2, binary=True)
        except Exception as exc:
            res["documents"].append({"name": text, "error": str(exc)[:100]})
            continue
        if st != 200 or len(data) > MAX_BYTES:
            res["documents"].append({"name": text, "error": f"HTTP {st}" if st != 200 else "файл больше 15 МБ"})
            continue
        disp = hdr.get("Content-Disposition", "")
        m = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)', disp)
        name = (m.group(1) if m else text) or "file"
        kind = "pdf" if data[:4] == b"%PDF" else "docx" if data[:2] == b"PK" else "other"
        path = os.path.join(out_dir, f"gz_{tid}_{safe_name(name)}" + ("" if re.search(r"\.\w{2,4}$", name) else f".{kind}"))
        with open(path, "wb") as fh:
            fh.write(data)
        doc = {"name": name, "kind": kind, "path": path}
        body = pdf_text(path) if kind == "pdf" else docx_text(path) if kind == "docx" else None
        if kind == "pdf" and digest_pdf:
            try:
                d = digest_pdf(path)
                if d:
                    doc["digest_lines"] = format_digest(d)
            except Exception:
                pass
        if body:
            doc["text"] = body[:6000]
            texts.append(body)
        res["documents"].append(doc)
        time.sleep(1)
    if not files:
        res.setdefault("warnings", []).append("файлы документации на странице не найдены")

    # Спецификацию привязываем к лотам: один документ на всю закупку отдаём первому лоту,
    # остальным лотам достаточно ссылки, полный набор файлов уходит отдельно.
    docs_ok = [d for d in res["documents"] if d.get("path")]
    if res["lots"] and docs_ok:
        first = docs_ok[0]
        for lot in res["lots"]:
            lot["spec_pdf"] = first["path"] if first["kind"] == "pdf" else None
            lot["spec_text"] = first.get("text")
            if first.get("digest_lines"):
                lot["digest_lines"] = first["digest_lines"]
    res["ok"] = True
    return res


def main():
    ap = argparse.ArgumentParser(description="Подробности закупок goszakup.gov.kz")
    ap.add_argument("--ids", required=True, help="номера объявлений через запятую (без «-1» и «gz:»)")
    ap.add_argument("--out-dir", default="specs")
    ap.add_argument("--timeout", type=int, default=150)
    args = ap.parse_args()
    ids = [re.sub(r"\D.*$", "", s.strip().replace("gz:", "")) for s in args.ids.split(",") if s.strip()]
    out = {"ok": False, "error": None, "tenders": []}
    for tid in ids:
        try:
            t = one_tender(tid, args.timeout, args.out_dir)
        except Exception as exc:
            t = {"id": tid, "ok": False, "error": str(exc)[:300]}
        out["tenders"].append(t)
        if not t["ok"]:
            break  # ошибку портала не повторяем
    out["ok"] = any(t["ok"] for t in out["tenders"])
    if not out["ok"]:
        out["error"] = next((t.get("error") for t in out["tenders"] if t.get("error")), "Нет данных")
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0 if out["ok"] else 2)


if __name__ == "__main__":
    main()
