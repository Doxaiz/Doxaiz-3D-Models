#!/usr/bin/env python3
"""Локальный сервер-зеркало Huaxu Wiki: статика + прокси к api/assets.huaxu.app с дисковым кэшем."""
import hashlib
import io
import mimetypes
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.request
import zipfile
from urllib.parse import quote, unquote
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WWW = ROOT / "www"
CACHE = ROOT / "cache"
CACHE_CAP = int(os.environ.get("CACHE_CAP_GB", "10")) * 1024**3

UPSTREAMS = {
    "/api/": ("https://api.huaxu.app/", 24 * 3600),   # данные wiki (TTL 24ч)
    "/res/": ("https://assets.huaxu.app/", 7 * 24 * 3600),  # картинки, модели, звук (TTL 7д)
}
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

_cache_lock = threading.Lock()
_last_evict = [0.0]


def _cache_file(prefix_key: str, rel: str) -> Path:
    """rel может содержать query — убираем его в безопасное имя файла."""
    if "?" in rel:
        path, query = rel.split("?", 1)
        rel = path + "~~" + hashlib.md5(query.encode()).hexdigest()[:12]
    rel = rel.lstrip("/")
    if not rel or rel.endswith("/"):
        rel += "index.json"
    elif not os.path.splitext(rel)[1]:
        # Нет расширения (API-пути вида characters/kurumi) — добавляем, чтобы
        # файл-список не конфликтовал с одноимённым каталогом слагов.
        rel += ".dat"
    p = CACHE / prefix_key / rel
    # защита от выхода за пределы кэша (+ разрешённые tmpfs-корни:
    # при нехватке диска часть кэша переезжает в /dev/shm через симлинки)
    try:
        p.resolve().relative_to((CACHE / prefix_key).resolve())
    except ValueError:
        ok = False
        for root in filter(None, os.environ.get("CACHE_EXTRA_ROOTS", "/dev/shm/dx").split(":")):
            try:
                p.resolve().relative_to(Path(root).resolve())
                ok = True
                break
            except (ValueError, OSError):
                continue
        if not ok:
            digest = hashlib.sha256(rel.encode()).hexdigest()
            p = CACHE / prefix_key / digest
    return p


def _evict_if_needed():
    now = time.time()
    if now - _last_evict[0] < 30:
        return
    _last_evict[0] = now
    try:
        files = []
        total = 0
        for dirpath, _dirs, names in os.walk(CACHE):
            for n in names:
                fp = os.path.join(dirpath, n)
                try:
                    st = os.stat(fp)
                except OSError:
                    continue
                files.append((st.st_mtime, st.st_size, fp))
                total += st.st_size
        if total <= CACHE_CAP:
            return
        files.sort()  # старые первыми
        for mtime, size, fp in files:
            if total <= CACHE_CAP * 0.9:
                break
            try:
                os.remove(fp)
                total -= size
            except OSError:
                pass
    except Exception:
        pass


def _local_candidates(rel: str):
    """Формы одного относительного пути для поиска в локальном кэше/архиве.

    Запрос приходит URL-кодированным (Base%20Layer), а на диске файл может
    лежать как в декодированном виде («Base Layer»), так и без пробелов
    (BaseLayer — так качал precache) или даже с литеральным %20.
    """
    out = [rel]
    u = unquote(rel)
    for c in (u, u.replace(" ", ""), quote(u, safe="/")):
        if c not in out:
            out.append(c)
    return out


def _cache_get(prefix: str, rel: str, ttl: int):
    for cand in _local_candidates(rel):
        fp = _cache_file(prefix, cand)
        try:
            st = fp.stat()
            if time.time() - st.st_mtime < ttl and st.st_size > 0:
                return fp
        except OSError:
            pass
    return None


def _cache_get_stale(prefix: str, rel: str):
    """Любой существующий файл кэша независимо от TTL — для офлайн-режима
    (апстрим недоступен → отдаём то, что уже скачано)."""
    for cand in _local_candidates(rel):
        fp = _cache_file(prefix, cand)
        try:
            if fp.is_file() and fp.stat().st_size > 0:
                return fp
        except OSError:
            pass
    return None


def _cache_put_stream(prefix: str, rel: str, resp) -> Path | None:
    fp = _cache_file(prefix, rel)
    try:
        fp.parent.mkdir(parents=True, exist_ok=True)
        tmp = fp.with_name(fp.name + f".part{os.getpid()}")
        with open(tmp, "wb") as f:
            shutil.copyfileobj(resp, f, 1024 * 256)
        os.replace(tmp, fp)
        threading.Thread(target=_evict_if_needed, daemon=True).start()
        return fp
    except Exception:
        try:
            tmp.unlink(missing_ok=True)  # noqa: F821
        except Exception:
            pass
        return None


class ProxyError(Exception):
    def __init__(self, code, msg=""):
        self.code = code
        self.msg = msg


def _upstream_fetch(base: str, rel: str, ttl: int, range_header: str | None):
    """Возвращает (fileobj, status, headers). Всегда скачивает полный ответ и кэширует;
    Range-запросы обслуживаются срезом из кэша в обработчике."""
    prefix = "res" if base.startswith("https://assets") else "api"
    cached = _cache_get(prefix, rel, ttl)
    if cached is not None:
        return open(cached, "rb"), 200, {"X-Cache": "HIT"}

    url = base + rel.lstrip("/")
    headers = {"User-Agent": UA, "Accept-Encoding": "identity"}
    req = urllib.request.Request(url, headers=headers)
    try:
        resp = urllib.request.urlopen(req, timeout=180)
    except urllib.error.HTTPError as e:
        raise ProxyError(e.code, str(e.reason))
    except Exception as e:
        raise ProxyError(502, str(e))

    status = resp.status
    ctype = resp.headers.get("Content-Type", "application/octet-stream")

    # Полный ответ — кладём в кэш и отдаём из файла.
    if status == 200:
        fp = _cache_put_stream(prefix, rel, resp)
        if fp is not None:
            return open(fp, "rb"), 200, {"X-Cache": "MISS", "Content-Type": ctype}
        # не удалось закэшировать — отдаём тело напрямую
        import io
        data = resp.read()
        return io.BytesIO(data), 200, {"Content-Type": ctype}

    import io
    data = resp.read()
    return io.BytesIO(data), status, {"Content-Type": ctype,
                                      "Content-Range": resp.headers.get("Content-Range", ""),
                                      "Accept-Ranges": "bytes"}


_RANGE_RE = re.compile(r"bytes=(\d*)-(\d*)")


def _serve_range(wfile, fp, size, rng: str, extra_headers: dict):
    m = _RANGE_RE.match(rng.strip())
    if not m:
        return False
    start_s, end_s = m.group(1), m.group(2)
    if start_s == "" and end_s == "":
        return False
    if start_s == "":  # bytes=-N (хвост)
        length = int(end_s)
        start = max(0, size - length)
        end = size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else size - 1
    end = min(end, size - 1)
    if start > end or start >= size:
        return False
    length = end - start + 1
    wfile.write(f"HTTP/1.1 206 Partial Content\r\n".encode())
    for k, v in list(extra_headers.items()) + [
        ("Content-Type", extra_headers.get("Content-Type", "application/octet-stream")),
        ("Accept-Ranges", "bytes"),
        ("Content-Range", f"bytes {start}-{end}/{size}"),
        ("Content-Length", str(length)),
        ("Connection", "close"),
    ]:
        if k == "Content-Type" and "Content-Type" in extra_headers:
            continue
        wfile.write(f"{k}: {v}\r\n".encode())
    wfile.write(b"\r\n")
    fp.seek(start)
    remaining = length
    while remaining > 0:
        chunk = fp.read(min(65536, remaining))
        if not chunk:
            break
        wfile.write(chunk)
        remaining -= len(chunk)
    return True


# ---- голоса из аудио-архива (zip может быть разрезан: /dev/shm + диск) -----
_AUDIO_LOCK = threading.Lock()
_AUDIO_ZF = None
_AUDIO_TRIED = False


class _ConcatFile:
    """Виртуальный seek/read/tell-файл, склеенный из нескольких частей."""

    def __init__(self, paths):
        self._parts = []
        off = 0
        for p in paths:
            f = open(p, "rb")
            f.seek(0, 2)
            sz = f.tell()
            f.seek(0)
            self._parts.append((f, off, sz))
            off += sz
        self._size = off
        self._pos = 0

    def seek(self, pos, whence=0):
        if whence == 0:
            self._pos = pos
        elif whence == 1:
            self._pos += pos
        else:
            self._pos = self._size + pos
        return self._pos

    def tell(self):
        return self._pos

    def seekable(self):
        return True

    def read(self, n=-1):
        if n is None or n < 0:
            n = self._size - self._pos
        n = min(n, self._size - self._pos)
        if n <= 0:
            return b""
        out = bytearray()
        pos = self._pos
        for f, off, sz in self._parts:
            if pos >= off + sz:
                continue
            f.seek(max(0, pos - off))
            take = min(n - len(out), off + sz - max(pos, off))
            out += f.read(take)
            pos = max(pos, off) + take
            if len(out) >= n:
                break
        self._pos = pos
        return bytes(out)


def _audio_zip():
    """Аудио-архив: cache/doxaiz-audio.zip целиком либо части z00+z01."""
    global _AUDIO_ZF, _AUDIO_TRIED
    if _AUDIO_TRIED:
        return _AUDIO_ZF
    with _AUDIO_LOCK:
        if _AUDIO_TRIED:
            return _AUDIO_ZF
        _AUDIO_TRIED = True
        whole = CACHE / "doxaiz-audio.zip"
        p0 = Path("/dev/shm/doxaiz-audio.z00")
        p1 = CACHE / "doxaiz-audio.z01"
        try:
            if whole.exists():
                _AUDIO_ZF = zipfile.ZipFile(whole)
            elif p0.exists() and p1.exists():
                _AUDIO_ZF = zipfile.ZipFile(_ConcatFile([p0, p1]))
        except Exception:
            _AUDIO_ZF = None
    return _AUDIO_ZF


def _audio_zip_read(rel):
    """Читает res-путь из аудио-архива; None, если файла там нет."""
    zf = _audio_zip()
    if zf is None:
        return None
    with _AUDIO_LOCK:
        for cand in _local_candidates(rel):
            try:
                return zf.read("cache/res/" + cand)
            except KeyError:
                continue
    return None


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WWW), **kwargs)

    def log_message(self, fmt, *args):
        pass  # тихий режим

    def do_GET(self):
        try:
            self._route("GET")
        except BrokenPipeError:
            pass

    def do_HEAD(self):
        try:
            self._route("HEAD")
        except BrokenPipeError:
            pass

    def _route(self, method):
        path, _, query = self.path.partition("?")
        # прокси-префиксы
        for prefix, (base, ttl) in UPSTREAMS.items():
            if path.startswith(prefix):
                rel = path[len(prefix):]
                if query:
                    rel += "?" + query
                return self._proxy(base, rel, ttl, method)
        # статика из www
        if path == "/" or not os.path.splitext(path)[1]:
            # SPA-фолбэк: маршруты на hash, но на всякий случай отдаём index.html
            if not (WWW / path.lstrip("/")).exists():
                path = "/index.html"
        # Кэш для статики: HTML (и «/» → index.html) всегда свежий, остальное — 5 минут
        self._static_cc = "no-cache" if (path.endswith(".html") or path.endswith("/")) else "public, max-age=300"
        return super().do_GET() if method == "GET" else super().do_HEAD()

    def end_headers(self):
        cc = getattr(self, "_static_cc", None)
        if cc:
            self.send_header("Cache-Control", cc)
            self._static_cc = None
        super().end_headers()

    def _proxy(self, base, rel, ttl, method):
        rng = self.headers.get("Range")
        # Голоса: отдаём из аудио-архива, апстрим не трогаем
        if rel.endswith(".mp3") and base.startswith("https://assets"):
            zdata = _audio_zip_read(rel)
            if zdata is not None:
                fp, status, extra = io.BytesIO(zdata), 200, {
                    "X-Cache": "ZIP", "Content-Type": "audio/mpeg"}
                return self._emit(fp, status, extra, rel, rng, method)
        try:
            try:
                fp, status, extra = _upstream_fetch(base, rel, ttl, rng if method == "GET" else None)
            except ProxyError as e:
                # Фолбэк размерных вариантов: file.256.webp отсутствует → берём file.webp
                if e.code == 404 and re.search(r"\.\d+\.webp$", rel):
                    stripped = re.sub(r"\.\d+(\.webp$)", r"\1", rel)
                    if stripped != rel:
                        fp, status, extra = _upstream_fetch(base, stripped, ttl,
                                                            rng if method == "GET" else None)
                        extra = dict(extra)
                        extra["X-Fallback"] = "size"
                        # кэшируем и «размерный» путь, чтобы больше не дёргать апстрим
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
            # Офлайн-режим: апстрим недоступен → отдаём просроченный кэш,
            # если он есть (сайт полностью работает с диска).
            prefix = "res" if base.startswith("https://assets") else "api"
            stale = _cache_get_stale(prefix, rel)
            if stale is not None:
                ctype = mimetypes.guess_type(rel)[0]
                if not ctype:
                    ctype = "application/json" if prefix == "api" else "application/octet-stream"
                fp, status, extra = open(stale, "rb"), 200, {"X-Cache": "STALE", "Content-Type": ctype}
            else:
                body = f'{{"status":"error","proxy":"{e.code}","message":"{e.msg}"}}'.encode()
                self.send_response(e.code if e.code in (404, 403, 400, 502, 504) else 502)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                if method == "GET":
                    self.wfile.write(body)
                return

        return self._emit(fp, status, extra, rel, rng, method)

    def _emit(self, fp, status, extra, rel, rng, method):
        try:
            try:
                size = os.fstat(fp.fileno()).st_size
            except Exception:
                fp.seek(0, 2)
                size = fp.tell()
                fp.seek(0)
            headers = {"Content-Type": extra.get("Content-Type", "application/octet-stream"),
                       "X-Cache": extra.get("X-Cache", ""),
                       "Accept-Ranges": "bytes",
                       "Connection": "close"}
            # Кэширование ассетов: манифесты всегда свежие, модели/картинки/звук — надолго
            if rel.endswith("manifest.json"):
                headers["Cache-Control"] = "no-cache"
            elif "/models/" in rel or rel.endswith(".glb"):
                headers["Cache-Control"] = "public, max-age=86400"
            elif rel.endswith((".webp", ".mp3", ".png", ".jpg", ".jpeg")):
                headers["Cache-Control"] = "public, max-age=604800"
            else:
                headers["Cache-Control"] = "public, max-age=300"
            if extra.get("Content-Range"):
                headers["Content-Range"] = extra["Content-Range"]

            if method == "HEAD":
                self.send_response(status)
                for k, v in headers.items():
                    if v:
                        self.send_header(k, v)
                self.send_header("Content-Length", str(size))
                self.end_headers()
                return

            # Range отдаём срезом из кэша/файла, если возможно
            if rng and status == 200:
                if _serve_range(self.wfile, fp, size, rng, headers):
                    return

            self.send_response(status)
            for k, v in headers.items():
                if v:
                    self.send_header(k, v)
            self.send_header("Content-Length", str(size))
            self.end_headers()
            shutil.copyfileobj(fp, self.wfile, 65536)
        finally:
            try:
                fp.close()
            except Exception:
                pass


def main():
    CACHE.mkdir(exist_ok=True)
    port = int(os.environ.get("PORT", "8123"))
    socketserver = ThreadingHTTPServer
    socketserver.allow_reuse_address = True
    httpd = socketserver(("0.0.0.0", port), Handler)
    print(f"Huaxu local mirror: http://0.0.0.0:{port}  (cache: {CACHE}, cap {CACHE_CAP//1024**3}GB)")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
