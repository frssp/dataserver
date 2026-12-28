#!/usr/bin/env python3
"""
End-to-end check of attachment/PDF file sync against a running server.

Does what the Zotero desktop client does, using only the Web API:
creates an attachment item, gets an upload authorization, uploads the file
straight to the object store (Garage), registers the upload, downloads it
again through the 302 redirect and compares the MD5. Also checks that a
second attachment with the same file is deduplicated (`exists: 1`), and the
`params=1` upload variant used by Web API clients, and that a DRM-encrypted
file is refused.

Usage:
    python3 docker/test-file-sync.py <base_url> <library> <api_key>
    python3 docker/test-file-sync.py http://192.168.1.10:8080/ 1 AbCdEf...
    python3 docker/test-file-sync.py http://192.168.1.10:8080/ groups/3 AbCdEf...

<library> is a user ID (personal library) or groups/<groupID>.
Creates four attachment items in that library and deletes them at the
end. Standard library only.
"""
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def request(method, url, headers=None, data=None):
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    try:
        resp = OPENER.open(req, timeout=60)
        return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def fail(msg):
    print("FAIL: " + msg)
    sys.exit(1)


def ok(msg):
    print("  ok  " + msg)


def main():
    if len(sys.argv) != 4:
        print(__doc__)
        sys.exit(2)
    base, library, api_key = sys.argv[1].rstrip("/"), sys.argv[2], sys.argv[3]
    if library.isdigit():
        library = f"users/{library}"
    lib = f"{base}/{library.strip('/')}"
    auth = {"Zotero-API-Key": api_key, "Zotero-API-Version": "3"}

    # Random "PDF" so each run uploads new bytes
    body = b"%PDF-1.4\n% zotero self-hosted file sync test\n" + os.urandom(64 * 1024) + b"\n%%EOF\n"
    md5 = hashlib.md5(body).hexdigest()
    mtime = str(int(time.time() * 1000))
    filename = "file-sync-test.pdf"

    def create_attachment():
        item = [{
            "itemType": "attachment", "linkMode": "imported_file",
            "title": "File sync test", "contentType": "application/pdf",
            "filename": filename,
        }]
        st, _, out = request("POST", f"{lib}/items",
                             {**auth, "Content-Type": "application/json"},
                             json.dumps(item).encode())
        res = json.loads(out or b"{}")
        if st != 200 or "0" not in res.get("successful", {}):
            fail(f"create attachment: HTTP {st} {out[:300]!r}")
        return res["successful"]["0"]["key"]

    def authorize(key, extra=""):
        form = urllib.parse.urlencode({
            "md5": md5, "filename": filename, "filesize": len(body), "mtime": mtime,
        }) + extra
        return request("POST", f"{lib}/items/{key}/file",
                       {**auth, "If-None-Match": "*",
                        "Content-Type": "application/x-www-form-urlencoded"},
                       form.encode())

    def register(key, upload_key):
        st, _, out = request("POST", f"{lib}/items/{key}/file",
                             {**auth, "If-None-Match": "*",
                              "Content-Type": "application/x-www-form-urlencoded"},
                             urllib.parse.urlencode({"upload": upload_key}).encode())
        if st != 204:
            fail(f"register upload: HTTP {st} {out[:300]!r}")

    keys = []
    try:
        # 1. Desktop-client style upload (prefix/suffix)
        print("Desktop-client upload flow")
        key = create_attachment()
        keys.append(key)
        ok(f"created attachment item {key}")

        st, _, out = authorize(key)
        if st != 200:
            fail(f"upload authorization: HTTP {st} {out[:300]!r}")
        auth_res = json.loads(out)
        if auth_res.get("exists"):
            fail("server says file already exists (expected new upload)")
        ok(f"upload authorized, storage URL {auth_res['url']}")

        payload = auth_res["prefix"].encode() + body + auth_res["suffix"].encode()
        st, _, out = request("POST", auth_res["url"],
                             {"Content-Type": auth_res["contentType"]}, payload)
        if st != 201:
            fail(f"upload to object store: HTTP {st} {out[:500]!r}")
        ok("file uploaded to object store (HTTP 201)")

        register(key, auth_res["uploadKey"])
        ok("upload registered (HTTP 204)")

        # 2. Download via redirect
        st, headers, out = request("GET", f"{lib}/items/{key}/file", auth)
        if st != 302:
            fail(f"download: expected 302, got HTTP {st} {out[:300]!r}")
        location = headers.get("Location")
        ok(f"download redirect to {location.split('?')[0]}")
        st, _, data = request("GET", location)
        if st != 200:
            fail(f"presigned download: HTTP {st} {data[:500]!r}")
        if hashlib.md5(data).hexdigest() != md5:
            fail("downloaded file MD5 does not match")
        ok(f"downloaded {len(data)} bytes, MD5 matches")

        # 3. Deduplication
        print("Deduplication")
        key2 = create_attachment()
        keys.append(key2)
        st, _, out = authorize(key2)
        if st != 200 or not json.loads(out).get("exists"):
            fail(f"expected exists=1 for identical file, got HTTP {st} {out[:300]!r}")
        ok("identical file on second item: exists=1, no upload needed")

        # 4. Web API style upload (params=1, multipart form)
        print("Web API upload flow (params=1)")
        body = body + b"%"  # new content
        md5 = hashlib.md5(body).hexdigest()
        key3 = create_attachment()
        keys.append(key3)
        st, _, out = authorize(key3, "&params=1")
        if st != 200:
            fail(f"upload authorization (params=1): HTTP {st} {out[:300]!r}")
        res = json.loads(out)
        boundary = "----zoterotest" + os.urandom(8).hex()
        parts = b""
        for k, v in res["params"].items():
            parts += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n"
                      f"{v}\r\n").encode()
        parts += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
                  f"filename=\"{filename}\"\r\nContent-Type: application/pdf\r\n\r\n").encode()
        parts += body + f"\r\n--{boundary}--\r\n".encode()
        st, _, out = request("POST", res["url"],
                             {"Content-Type": f"multipart/form-data; boundary={boundary}"}, parts)
        if st != 201:
            fail(f"params=1 upload to object store: HTTP {st} {out[:500]!r}")
        register(key3, res["uploadKey"])
        st, headers, _ = request("GET", f"{lib}/items/{key3}/file", auth)
        st2, _, data = request("GET", headers.get("Location", ""))
        if st != 302 or st2 != 200 or hashlib.md5(data).hexdigest() != md5:
            fail("params=1 round trip failed")
        ok("uploaded, registered and downloaded with matching MD5")

        # 5. DRM-encrypted file: refused after the upload, then before it
        print("DRM-encrypted file")
        body = b"\x9b DRMONE  This Document is encrypted" + os.urandom(64 * 1024)
        md5 = hashlib.md5(body).hexdigest()
        key4 = create_attachment()
        keys.append(key4)
        st, _, out = authorize(key4)
        if st != 200:
            fail(f"upload authorization: HTTP {st} {out[:300]!r}")
        auth_res = json.loads(out)
        payload = auth_res["prefix"].encode() + body + auth_res["suffix"].encode()
        st, _, out = request("POST", auth_res["url"],
                             {"Content-Type": auth_res["contentType"]}, payload)
        if st != 201:
            fail(f"upload to object store: HTTP {st} {out[:500]!r}")
        st, _, out = request("POST", f"{lib}/items/{key4}/file",
                             {**auth, "If-None-Match": "*",
                              "Content-Type": "application/x-www-form-urlencoded"},
                             urllib.parse.urlencode({"upload": auth_res["uploadKey"]}).encode())
        if st != 400:
            fail(f"register DRM file: expected 400, got HTTP {st} {out[:300]!r}")
        ok("refused when registered (HTTP 400)")
        st, _, out = request("GET", f"{lib}/items/{key4}/file", auth)
        if st != 404:
            fail(f"DRM file: expected no file on the item, got HTTP {st}")
        st, _, out = authorize(key4)
        if st != 400:
            fail(f"DRM file again: expected 400, got HTTP {st} {out[:300]!r}")
        ok("second attempt refused before the upload (HTTP 400)")

        print("\nPASS: file sync works end to end")
    finally:
        if keys:
            st, headers, _ = request("GET", f"{lib}/items?limit=1", auth)
            version = headers.get("Last-Modified-Version", "")
            request("DELETE", f"{lib}/items?itemKey={','.join(keys)}",
                    {**auth, "If-Unmodified-Since-Version": version})


if __name__ == "__main__":
    main()
