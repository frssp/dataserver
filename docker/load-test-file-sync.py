#!/usr/bin/env python3
"""
Load test for attachment/PDF file sync.

Simulates many Zotero clients syncing files at once: attachment items are
created in batches of 50 (as the client does during metadata sync), then
CONCURRENCY workers upload files the way the desktop client does
(authorize -> POST to object store -> register) and download them again
(GET /file -> 302 -> presigned GET). Like the client, API calls that get
429 (after Retry-After) or a 5xx error (with backoff) are retried. Prints latency percentiles per step,
throughput and errors, then deletes everything it created.

Usage:
    python3 docker/load-test-file-sync.py <base_url> <library> <api_key> \\
        [--files 200] [--size-mb 3] [--concurrency 10] [--no-download]
    python3 docker/load-test-file-sync.py <base_url> --users users.txt ...

<library> is a user ID or groups/<groupID>. With --users, each line of the
file is "<library> <api_key>" and files are spread across those libraries,
simulating several people syncing at once (the API rate limit is per user:
10 requests/s, burst 100, 5 concurrent requests).
Files x size must fit each library's storage quota. Standard library only.
"""
import argparse
import hashlib
import json
import os
import random
import statistics
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def request(method, url, headers=None, data=None, api=False):
    """api=True: behave like the Zotero client's API calls, which wait and
    retry on 429 (Retry-After) and on 5xx errors (with backoff)."""
    for attempt in range(8):
        st, h, body = _request(method, url, headers, data)
        if not api or not (st == 429 or 500 <= st < 600):
            return st, h, body
        with lock:
            if st == 429:
                retries[0] += 1
            else:
                retries_5xx.append(body[:120])
        time.sleep(min(float(h.get("Retry-After", 1)), 10) if st == 429 else 1 + attempt)
    return st, h, body


def _request(method, url, headers=None, data=None):
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    try:
        resp = OPENER.open(req, timeout=300)
        return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()
    except Exception as e:  # connection errors, timeouts
        return 0, {}, str(e).encode()


timings = {}
errors = {}
retries = [0]
retries_5xx = []
lock = threading.Lock()


def record(step, seconds):
    with lock:
        timings.setdefault(step, []).append(seconds)


def error(step, status, body):
    with lock:
        k = f"{step}: HTTP {status}"
        errors.setdefault(k, [0, body[:200]])[0] += 1


def timed(step, fn):
    t0 = time.time()
    out = fn()
    record(step, time.time() - t0)
    return out


def pct(values, p):
    values = sorted(values)
    return values[min(len(values) - 1, int(round(p / 100 * (len(values) - 1))))]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("base_url")
    ap.add_argument("library", nargs="?")
    ap.add_argument("api_key", nargs="?")
    ap.add_argument("--users", help='file with one "<library> <api_key>" per line')
    ap.add_argument("--files", type=int, default=200)
    ap.add_argument("--size-mb", type=float, default=3)
    ap.add_argument("--concurrency", type=int, default=10)
    ap.add_argument("--no-download", action="store_true")
    args = ap.parse_args()

    if args.users:
        pairs = [line.split() for line in open(args.users) if line.strip()]
    elif args.library and args.api_key:
        pairs = [(args.library, args.api_key)]
    else:
        ap.error("give <library> <api_key> or --users FILE")
    libs = []
    for library, key in pairs:
        library = f"users/{library}" if library.isdigit() else library.strip("/")
        libs.append((f"{args.base_url.rstrip('/')}/{library}",
                     {"Zotero-API-Key": key, "Zotero-API-Version": "3"}))
    size = int(args.size_mb * 1024 * 1024)
    block = os.urandom(size)  # each file = unique 16-byte prefix + shared block

    print(f"{args.files} files x {args.size_mb} MB, concurrency {args.concurrency}, {len(libs)} libraries")

    # 1. Create attachment items in batches of 50, spread over the libraries
    keys = []  # (lib, auth, itemKey)
    t0 = time.time()
    per_lib = -(-args.files // len(libs))
    for li, (lib, auth) in enumerate(libs):
        count = min(per_lib, args.files - li * per_lib)
        for i in range(0, max(count, 0), 50):
            n = min(50, count - i)
            items = [{"itemType": "attachment", "linkMode": "imported_file", "title": f"load test {i + j}",
                      "contentType": "application/pdf", "filename": f"load-{i + j}.pdf"} for j in range(n)]
            st, _, out = timed("create items (batch of 50)", lambda: request(
                "POST", f"{lib}/items", {**auth, "Content-Type": "application/json"},
                json.dumps(items).encode(), True))
            if st != 200:
                print(f"FAIL: creating items: HTTP {st} {out[:300]!r}")
                sys.exit(1)
            res = json.loads(out)["successful"]
            keys += [(lib, auth, res[str(j)]["key"]) for j in range(n)]
    print(f"created {len(keys)} attachment items in {time.time() - t0:.1f}s")
    random.shuffle(keys)  # interleave libraries so workers hit different users

    def upload(idx):
        lib, auth, key = keys[idx]
        body = os.urandom(16) + block
        md5 = hashlib.md5(body).hexdigest()
        start = time.time()
        form = urllib.parse.urlencode({"md5": md5, "filename": f"load-{idx}.pdf", "filesize": len(body),
                                       "mtime": str(int(time.time() * 1000))}).encode()
        hdr = {**auth, "If-None-Match": "*", "Content-Type": "application/x-www-form-urlencoded"}
        st, _, out = timed("1 authorize (API)", lambda: request("POST", f"{lib}/items/{key}/file", hdr, form, True))
        if st != 200:
            return error("authorize", st, out)
        r = json.loads(out)
        st, _, out = timed("2 upload (object store)", lambda: request(
            "POST", r["url"], {"Content-Type": r["contentType"]},
            r["prefix"].encode() + body + r["suffix"].encode()))
        if st != 201:
            return error("upload", st, out)
        st, _, out = timed("3 register (API)", lambda: request(
            "POST", f"{lib}/items/{key}/file", hdr, urllib.parse.urlencode({"upload": r["uploadKey"]}).encode(), True))
        if st != 204:
            return error("register", st, out)
        record("upload total", time.time() - start)
        return md5

    def download(idx, md5):
        lib, auth, key = keys[idx]
        start = time.time()
        st, h, out = timed("4 download redirect (API)", lambda: request("GET", f"{lib}/items/{key}/file", auth, None, True))
        if st != 302:
            return error("download redirect", st, out)
        st, _, data = timed("5 download (object store)", lambda: request("GET", h["Location"]))
        if st != 200 or hashlib.md5(data).hexdigest() != md5:
            return error("download", st, b"" if st == 200 else data)
        record("download total", time.time() - start)

    try:
        t0 = time.time()
        with ThreadPoolExecutor(args.concurrency) as ex:
            md5s = list(ex.map(upload, range(len(keys))))
        up_time = time.time() - t0
        ok_up = sum(1 for m in md5s if m)
        print(f"\nUPLOAD   {ok_up}/{len(keys)} ok in {up_time:.1f}s  "
              f"{ok_up / up_time:.1f} files/s  {ok_up * size / up_time / 1048576:.1f} MB/s")

        if not args.no_download:
            t0 = time.time()
            with ThreadPoolExecutor(args.concurrency) as ex:
                list(ex.map(lambda i: download(i, md5s[i]) if md5s[i] else None, range(len(keys))))
            dn_time = time.time() - t0
            ok_dn = len(timings.get("download total", []))
            print(f"DOWNLOAD {ok_dn}/{ok_up} ok in {dn_time:.1f}s  "
                  f"{ok_dn / dn_time:.1f} files/s  {ok_dn * size / dn_time / 1048576:.1f} MB/s")

        print(f"\n{'step':32} {'n':>5} {'p50 ms':>8} {'p95 ms':>8} {'max ms':>8}")
        for step in sorted(timings):
            v = timings[step]
            print(f"{step:32} {len(v):5} {statistics.median(v) * 1000:8.0f} "
                  f"{pct(v, 95) * 1000:8.0f} {max(v) * 1000:8.0f}")
        print(f"\n429 rate-limit retries: {retries[0]}")
        print(f"5xx retries (client would retry too): {len(retries_5xx)}")
        for b in sorted(set(retries_5xx)):
            print(f"  {retries_5xx.count(b):4} x {b!r}")
        if errors:
            print("\nERRORS")
            for k, (n, body) in errors.items():
                print(f"  {n:4} x {k}  {body!r}")
        else:
            print("\nno errors")
    finally:
        # Clean up (batches of 50 keys per library)
        for lib, auth in libs:
            mine = [k for l, _, k in keys if l == lib]
            for i in range(0, len(mine), 50):
                st, h, _ = request("GET", f"{lib}/items?limit=1", auth, None, True)
                request("DELETE", f"{lib}/items?itemKey={','.join(mine[i:i + 50])}",
                        {**auth, "If-Unmodified-Since-Version": h.get("Last-Modified-Version", "")}, None, True)


if __name__ == "__main__":
    main()
