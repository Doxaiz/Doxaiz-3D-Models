#!/usr/bin/env python3
"""Doxaiz на WSGI-хостинге (PythonAnywhere и др.): Flask-обёртка над логикой server.py.

Статика из www/ + прокси /api/ и /res/ к huaxu с дисковым кэшем —
та же функциональность, что и в локальном сервере.
"""
import json
import os
import re
import shutil

from flask import Flask, Response, request, send_from_directory

from server import (_RANGE_RE, _cache_file, _cache_get_stale, _upstream_fetch,
                    UPSTREAMS, ProxyError, WWW)

app = Flask(__name__)


def _static_cc(path: str) -> str:
    return "no-cache" if (path.endswith(".html") or path.endswith("/")) else "public, max-age=300"


def _asset_cc(rel: str) -> str:
    if rel.endswith("manifest.json"):
        return "no-cache"
    if "/models/" in rel or rel.endswith(".glb"):
        return "public, max-age=86400"
    if rel.endswith((".webp", ".mp3", ".png", ".jpg", ".jpeg")):
        return "public, max-age=604800"
    return "public, max-age=300"


def _file_size(fp):
    try:
        return os.fstat(fp.fileno()).st_size
    except Exception:
        fp.seek(0, 2)
        size = fp.tell()
        fp.seek(0)
        return size


def _stream(fp, start=None, length=None):
    """Генератор тела ответа; файл закрывается обязательно."""
    def gen():
        try:
            if start is not None:
                fp.seek(start)
            remaining = length
            while True:
                chunk = fp.read(min(65536, remaining if remaining is not None else 65536))
                if not chunk:
                    break
                yield chunk
                if remaining is not None:
                    remaining -= len(chunk)
                    if remaining <= 0:
                        break
        finally:
            try:
                fp.close()
            except Exception:
                pass
    return gen()


def proxy_response(base, rel, ttl, method):
    rng = request.headers.get("Range")
    try:
        try:
            fp, status, extra = _upstream_fetch(base, rel, ttl, rng if method == "GET" else None)
        except ProxyError as e:
            # Фолбэк: file.256.webp не найден → берём file.webp
            if e.code == 404 and re.search(r"\.\d+\.webp$", rel):
                stripped = re.sub(r"\.\d+(\.webp$)", r"\1", rel)
                if stripped != rel:
                    fp, status, extra = _upstream_fetch(base, stripped, ttl,
                                                        rng if method == "GET" else None)
                    extra = dict(extra)
                    extra["X-Fallback"] = "size"
                    try:
                        prefix = "res" if base.startswith("https://assets") else "api"
                        src, dst = _cache_file(prefix, stripped), _cache_file(prefix, rel)
                        if src.exists() and not dst.exists():
                            dst.parent.mkdir(parents=True, exist_ok=True)
                            shutil.copyfile(src, dst)
                    except OSError:
                        pass
                else:
                    raise
            else:
                raise
    except ProxyError as e:
        # Офлайн-режим: апстрим недоступен → отдаём просроченный кэш с диска.
        prefix = "res" if base.startswith("https://assets") else "api"
        stale = _cache_get_stale(prefix, rel)
        if stale is None:
            body = json.dumps({"status": "error", "proxy": e.code, "message": e.msg}).encode()
            code = e.code if e.code in (404, 403, 400, 502, 504) else 502
            return Response(body, status=code, content_type="application/json",
                            headers={"Access-Control-Allow-Origin": "*"})
        import mimetypes as _mt
        ctype = _mt.guess_type(rel)[0]
        if not ctype:
            ctype = "application/json" if prefix == "api" else "application/octet-stream"
        fp, status, extra = open(stale, "rb"), 200, {"X-Cache": "STALE", "Content-Type": ctype}

    size = _file_size(fp)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": _asset_cc(rel)}
    if extra.get("Content-Type"):
        headers["Content-Type"] = extra["Content-Type"]
    if extra.get("X-Cache"):
        headers["X-Cache"] = extra["X-Cache"]
    if extra.get("Content-Range"):
        headers["Content-Range"] = extra["Content-Range"]

    if method == "HEAD":
        try:
            fp.close()
        except Exception:
            pass
        headers["Content-Length"] = str(size)
        return Response(b"", status=status, headers=headers)

    # Range →206 срезом из кэша
    if rng and status == 200:
        m = _RANGE_RE.match(rng.strip())
        if m and (m.group(1) != "" or m.group(2) != ""):
            if m.group(1) == "":
                length = int(m.group(2))
                start = max(0, size - length)
                end = size - 1
            else:
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            end = min(end, size - 1)
            if start <= end and start < size:
                length = end - start + 1
                h206 = dict(headers)
                h206["Content-Range"] = f"bytes {start}-{end}/{size}"
                h206["Content-Length"] = str(length)
                return Response(_stream(fp, start, length), status=206, headers=h206)

    headers["Content-Length"] = str(size)
    return Response(_stream(fp), status=status, headers=headers)


@app.route("/", defaults={"path": ""})
@app.route("/<path:path>")
def catch_all(path):
    method = request.method
    # --- прокси-префиксы ---
    for prefix, (base, ttl) in UPSTREAMS.items():
        if request.path.startswith(prefix):
            rel = request.path[len(prefix):]
            if request.query_string:
                rel += "?" + request.query_string.decode()
            return proxy_response(base, rel, ttl, method)

    # --- статика из www/ (+ SPA-фолбэк на index.html) ---
    if path == "" or not os.path.splitext(path)[1]:
        if path == "" or not (WWW / path).exists():
            resp = send_from_directory(str(WWW), "index.html")
            resp.headers["Cache-Control"] = "no-cache"
            return resp
    resp = send_from_directory(str(WWW), path)
    resp.headers["Cache-Control"] = _static_cc("/" + path)
    return resp


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8124")))
