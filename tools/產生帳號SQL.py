"""
從「主治&住院醫師字號」Excel（姓名、麻專字號）＋「科部班表」PDF（姓名後面的燈號）
產生建立主治醫師帳號的 SQL：private/建立醫師帳號.sql

用法：py -3 tools/產生帳號SQL.py  字號.xlsx  班表.pdf
產生的 SQL 含預設密碼（麻專字號），放在 private/（已在 .gitignore，不會上傳）。
到 Supabase → SQL Editor 貼上執行即可（已存在的燈號不會重設密碼）。
"""
import re
import sys
from pathlib import Path

import openpyxl
import pdfplumber

HERE = Path(__file__).resolve().parent.parent


def read_attendings(xlsx):
    wb = openpyxl.load_workbook(xlsx, data_only=True)
    ws = next((w for w in wb.worksheets if '主治' in w.title), wb.worksheets[0])
    out = []
    for row in ws.iter_rows(min_row=2, values_only=True):
        name, lic = (row[1], row[2]) if len(row) >= 3 else (None, None)
        if not name or lic is None:
            continue
        lic = str(lic).strip()
        if lic.isdigit():
            lic = lic.zfill(6)          # Excel 吃掉開頭 0 時補回 6 碼
        out.append((str(name).strip(), lic))
    return out


def read_codes(pdf_path, names):
    with pdfplumber.open(pdf_path) as pdf:
        text = '\n'.join(p.extract_text() or '' for p in pdf.pages)
    codes = {}
    for name in names:
        hits = set(re.findall(re.escape(name) + r'(?:\(代\))?\s*(\d{4})[A-Z]', text))
        codes[name] = sorted(hits)
    return codes


def sql_str(s):
    return "'" + s.replace("'", "''") + "'"


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(1)
    docs = read_attendings(sys.argv[1])
    codes = read_codes(sys.argv[2], [n for n, _ in docs])

    lines = [
        '-- 建立帳號（由 tools/產生帳號SQL.py 產生；含預設密碼，請勿外流）',
        '-- 到 Supabase → SQL Editor 貼上執行。重跑不會重設已存在帳號的密碼。',
        '',
        '-- 管理帳號（不是醫師、不參加放籤）：帳號 vghuser / 密碼 vghuser，第一次登入會要求改密碼',
        "select public.seed_admin('vghuser', 'vghuser');",
        '',
        '-- 主治醫師：燈號、預設密碼（麻專字號）。最後的 false 改成 true = 這位醫師同時也是管理員',
    ]
    missing, dup = [], []
    for name, lic in docs:
        c = codes.get(name) or []
        if len(c) == 1:
            lines.append(f"select public.seed_doctor({sql_str(name)}, {sql_str(c[0])}, {sql_str(lic)}, false);")
        elif not c:
            missing.append(name)
            lines.append(f"-- 班表上找不到燈號，補上後拿掉開頭的 -- ：")
            lines.append(f"-- select public.seed_doctor({sql_str(name)}, '燈號', {sql_str(lic)}, false);")
        else:
            dup.append(f'{name}: {c}')
            lines.append(f"-- 班表上有多個燈號 {c}，請確認：")
            lines.append(f"-- select public.seed_doctor({sql_str(name)}, '燈號', {sql_str(lic)}, false);")

    out = HERE / 'private' / '建立醫師帳號.sql'
    out.parent.mkdir(exist_ok=True)
    out.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    ok = len(docs) - len(missing) - len(dup)
    print(f'主治醫師 {len(docs)} 位：{ok} 位已對到燈號')
    if missing:
        print('找不到燈號：', '、'.join(missing))
    if dup:
        print('燈號不只一個：', '；'.join(dup))
    print('已產生：', out)


if __name__ == '__main__':
    main()
