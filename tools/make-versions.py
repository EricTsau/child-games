#!/usr/bin/env python3
"""產生 versions.json：網站每個檔案內容的指紋（SHA-1 前 10 碼）。

為什麼需要：GitHub Pages 每次上線，所有檔案的 ETag／修改時間都會變（就算內容沒改），
所以 Service Worker 不能用 ETag 判斷有沒有新版。sw.js 會下載這份小清單，
跟手機裡存的檔案比對指紋，只重新下載內容真的有變的檔案。

用法（每次上線前都要跑，CLAUDE.md 的上架清單有寫）：
  python3 tools/make-versions.py          # 重新產生 versions.json
  python3 tools/make-versions.py --check  # 只檢查是不是最新（不是的話結束碼 1）
只算 git 追蹤的檔案：新遊戲要先 git add 再跑。
"""
import hashlib
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'versions.json')
TOP_FILES = ['index.html', 'manifest.webmanifest']
DIRS = ['assets', 'games']
SKIP_EXT = {'.md', '.py', '.sh'}


def list_paths():
    """只算 git 裡的檔案（還在開發、沒加進 git 的遊戲不算）；不是 git 資料夾就整個掃。"""
    try:
        out = subprocess.run(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'] if '--all' in sys.argv
                             else ['git', 'ls-files', '-z'], cwd=ROOT, capture_output=True, check=True).stdout
        tracked = [p for p in out.decode().split('\0') if p]
        return [p for p in tracked if p in TOP_FILES or p.split('/')[0] in DIRS]
    except (OSError, subprocess.CalledProcessError):
        paths = list(TOP_FILES)
        for d in DIRS:
            for base, dirs, names in os.walk(os.path.join(ROOT, d)):
                for n in names:
                    paths.append(os.path.relpath(os.path.join(base, n), ROOT).replace(os.sep, '/'))
        return paths


def build():
    files = {}
    paths = [p for p in list_paths()
             if not os.path.basename(p).startswith('.') and os.path.splitext(p)[1] not in SKIP_EXT
             and os.path.isfile(os.path.join(ROOT, p))]
    for p in sorted(paths):
        with open(os.path.join(ROOT, p), 'rb') as f:
            files[p] = hashlib.sha1(f.read()).hexdigest()[:10]
    total = hashlib.sha1(json.dumps(files, sort_keys=True).encode()).hexdigest()[:10]
    return {'v': total, 'files': files}


def main():
    data = build()
    text = json.dumps(data, ensure_ascii=False, separators=(',', ':'), sort_keys=True) + '\n'
    if '--check' in sys.argv:
        try:
            cur = open(OUT, encoding='utf-8').read()
        except OSError:
            cur = ''
        if cur != text:
            print('versions.json 不是最新的：請執行 python3 tools/make-versions.py')
            sys.exit(1)
        print('versions.json 是最新的（%d 個檔案）' % len(data['files']))
        return
    with open(OUT, 'w', encoding='utf-8') as f:
        f.write(text)
    print('versions.json：%d 個檔案，版本 %s，%d bytes' % (len(data['files']), data['v'], len(text.encode())))


if __name__ == '__main__':
    main()
