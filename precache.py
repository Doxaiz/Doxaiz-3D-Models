#!/usr/bin/env python3
"""Doxaiz — офлайн-зеркало huaxu: скачивает ВСЁ в cache/ (та же раскладка,
что у прокси server.py), чтобы сайт работал на ПК без VPN, интернета и Render.

Фазы:
  api     — детали персонажей/оружия/CUB/врагов/актёров + голосовые линии
            (точки входа site: /api/servers/eu/...)
  images  — все .webp (иконки, портреты, превью моделей)
  audio   — все голосовые .mp3 (EN/JP/ZH/CA)
  models  — manifest.json + .glb + файлы клипов анимаций

Использование:
  python3 precache.py --list                 # только перечисление задач (без сети)
  python3 precache.py                        # всё
  python3 precache.py --phases api,images    # часть фаз
  python3 precache.py --package dist         # упаковать cache/ в zip-части

Фаза models/images/audio автоматически тянет api (нужен для перечисления).
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server import CACHE, ROOT, UA, _cache_file  # noqa: E402

API_BASE = "https://api.huaxu.app/"
RES_BASE = "https://assets.huaxu.app/"
DATA = ROOT / "www" / "data"

LOCK = threading.Lock()
STATS = {"ok": 0, "skip": 0, "miss": 0, "fail": 0, "bytes": 0}
FAILURES: list[tuple[str, str]] = []
T0 = time.time()
_last_print = [0.0]


def log(msg: str):
    with LOCK:
        print(f"[{time.time() - T0:7.1f}s] {msg}", flush=True)


_last_push = [0.0]


def _push_progress_locked():
    """Best-effort: пишет PROGRESS.md и пушит в ветку progress (только в CI).
    Позволяет смотреть живой прогресс через GitHub API."""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    now = time.time()
    if now - _last_push[0] < 60:
        return
    _last_push[0] = now
    try:
        txt = (f"# Precache progress\n\n- seconds: {now - T0:.0f}\n"
               f"- ok: {STATS['ok']}\n- skip: {STATS['skip']}\n"
               f"- miss: {STATS['miss']}\n- fail: {STATS['fail']}\n"
               f"- bytes: {STATS['bytes']}\n"
               f"- failures: {len(FAILURES)}\n")
        (ROOT / "PROGRESS.md").write_text(txt, encoding="utf-8")
        env = dict(os.environ, GIT_AUTHOR_NAME="precache-bot",
                   GIT_AUTHOR_EMAIL="precache@users.noreply.github.com",
                   GIT_COMMITTER_NAME="precache-bot",
                   GIT_COMMITTER_EMAIL="precache@users.noreply.github.com")
        subprocess.run(["git", "add", "PROGRESS.md"], cwd=ROOT, env=env,
                       check=True, capture_output=True, timeout=30)
        subprocess.run(["git", "commit", "-m", "progress"], cwd=ROOT, env=env,
                       check=False, capture_output=True, timeout=30)
        subprocess.run(["git", "push", "--force", "origin",
                        "HEAD:refs/heads/progress"],
                       cwd=ROOT, env=env, check=False, capture_output=True,
                       timeout=60)
    except Exception:  # noqa: BLE001
        pass


def bump(kind: str, nbytes: int = 0, rel: str | None = None, err: str | None = None):
    with LOCK:
        STATS[kind] += 1
        STATS["bytes"] += nbytes
        if kind == "fail" and rel is not None:
            FAILURES.append((rel, err or ""))
        now = time.time()
        if now - _last_print[0] >= 10:
            _last_print[0] = now
            print(f"[{now - T0:7.1f}s] прогресс: ok={STATS['ok']} "
                  f"skip={STATS['skip']} miss={STATS['miss']} "
                  f"fail={STATS['fail']} объём={STATS['bytes'] / 1048576:.0f} МБ",
                  flush=True)
        _push_progress_locked()


# ---------------------------------------------------------------- скачивание
def fetch_one(base: str, prefix: str, rel: str, allow_404: bool = False,
              force: bool = False, retries: int =3) -> str:
    """Скачивает base+rel в кэш (если файла нет). Возвращает статус:
    ok | skip | miss (404 и allow_404) | fail.
    Порядок аргументов важен: задачи передают allow_404 4-м позиционным.
    Путь кодируется как это делает браузер (пробелы и пр. → %XX), и в кэш
    кладётся именно закодированный ключ — так же его запрашивает прокси."""
    rel_q = urllib.parse.quote(rel, safe="/")
    fp = _cache_file(prefix, rel_q)
    try:
        if not force and fp.is_file() and fp.stat().st_size > 0:
            bump("skip")
            return "skip"
    except OSError:
        pass

    url = base + rel_q.lstrip("/")
    last_err = ""
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA, "Accept-Encoding": "identity"})
            with urllib.request.urlopen(req, timeout=180) as resp:
                status = getattr(resp, "status", 200)
                if status == 404:
                    raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
                fp.parent.mkdir(parents=True, exist_ok=True)
                tmp = fp.with_name(fp.name + f".part{os.getpid()}")
                size = 0
                with open(tmp, "wb") as f:
                    while True:
                        chunk = resp.read(1 << 18)
                        if not chunk:
                            break
                        f.write(chunk)
                        size += len(chunk)
                os.replace(tmp, fp)
                bump("ok", size)
                return "ok"
        except urllib.error.HTTPError as e:
            if e.code == 404 and allow_404:
                bump("miss")
                return "miss"
            last_err = f"HTTP {e.code}"
            if e.code in (404, 403):
                break
        except Exception as e:  # noqa: BLE001
            last_err = str(e)[:200]
        time.sleep(1.5 * (attempt + 1))
    bump("fail", rel=rel, err=last_err)
    return "fail"


def run_tasks(phase: str, tasks: list[tuple[str, str, str, bool]],
              workers: int = 8, force: bool = False):
    """tasks: (base, prefix, rel, allow_404)."""
    if not tasks:
        log(f"{phase}: нет задач")
        return
    log(f"{phase}: {len(tasks)} задач, потоков={workers}")
    done = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(fetch_one, *t, force=force): t[2] for t in tasks}
        for fut in as_completed(futs):
            fut.result()
            done += 1
            if done % 500 == 0:
                log(f"{phase}: {done}/{len(tasks)}")
    log(f"{phase}: ГОТОВО ({len(tasks)} задач)")


# ------------------------------------------------------------- перечисление
def load_json(path: Path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def read_api(rel: str):
    """Читает уже скачанный ответ API из кэша (как его отдал бы прокси)."""
    fp = _cache_file("api", rel)
    with open(fp, encoding="utf-8") as f:
        return json.load(f)


def walk_strings(obj, out: set[str], key_filter=None, depth=0):
    """Собирает строковые значения (по префиксу key_filter-правил)."""
    if depth > 12:
        return
    if isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(v, str):
                if key_filter is None or key_filter(k, v):
                    out.add(v)
            else:
                walk_strings(v, out, key_filter, depth + 1)
    elif isinstance(obj, list):
        for v in obj:
            walk_strings(v, out, key_filter, depth + 1)


def collect():
    """Возвращает словарь задач по фазам."""
    chars = load_json(DATA / "characters.json")["data"]["characters"]
    weapons = load_json(DATA / "weapons.json")["data"]["weapons"]
    cubs = load_json(DATA / "cubs.json")["data"]["cubs"]
    monsters = load_json(DATA / "monsters.json")["data"]["monsters"]
    actors = load_json(DATA / "actors.json")["data"]

    eu = "servers/eu"
    api_tasks: list[tuple[str, str, str, bool]] = []
    for c in chars:
        api_tasks.append((API_BASE, "api", f"{eu}/characters/{c['slug']}", False))
        api_tasks.append((API_BASE, "api", f"{eu}/characters/{c['slug']}/voices", False))
    for w in weapons:
        api_tasks.append((API_BASE, "api", f"{eu}/weapons/{w['slug']}", False))
    for c in cubs:
        api_tasks.append((API_BASE, "api", f"{eu}/cubs/{c['slug']}", False))
    for m in monsters:
        api_tasks.append((API_BASE, "api", f"{eu}/monsters/{m['slug']}", False))
    for key in ("archive", "animated", "static"):
        for a in actors.get(key, []):
            # У части id актёров детали нет и на самом huaxu (404 в данных
            # апстрима — сайт показывает ошибку и на оригинале): не фейлим.
            api_tasks.append((API_BASE, "api", f"{eu}/actors/{a['id']}", True))

    # ---- после api: изображения / аудио / модели (перечисление по кэшу) ----
    details = [t[2] for t in api_tasks]
    img_paths: set[str] = set()
    voice_paths: set[str] = set()
    targets: set[str] = set()

    # пути из статических списков сайта
    for coll in (chars, weapons, cubs, monsters, actors["archive"],
                 actors["animated"], actors["static"]):
        walk_strings(coll, img_paths, key_filter=lambda k, v: v.startswith("image/"))

    def take_target(k, v):
        return k in ("model", "standby", "combat", "battle", "menu") and "/" in v

    for rel in details:
        try:
            d = read_api(rel)
        except Exception:  # noqa: BLE001
            continue
        # ответ API — {status, data}: раскладываем, иначе d.get("lines") и
        # другие структурные ветки молча не срабатывают (голоса = 0 задач)
        if isinstance(d, dict) and isinstance(d.get("data"), dict):
            d = d["data"]
        # все image/... пути (портреты, иконки, головы скинов и т.п.)
        walk_strings(d, img_paths, key_filter=lambda k, v: v.startswith("image/"))
        # голоса
        if rel.endswith("/voices"):
            for line in d.get("lines") or []:
                audio = line.get("audio") or {}
                if isinstance(audio, dict):
                    for p in audio.values():
                        if isinstance(p, str) and p:
                            voice_paths.add(p)
        # цели моделей
        walk_strings(d, targets, key_filter=take_target)
        models = d.get("models")
        if isinstance(models, dict):
            for v in models.values():
                if isinstance(v, str) and "/" in v:
                    targets.add(v)
        for coat in d.get("coatings") or []:
            if isinstance(coat.get("model"), str):
                targets.add(coat["model"])
        for ch in d.get("chibis") or []:
            if isinstance(ch.get("model"), str):
                targets.add(ch["model"])
        for var in d.get("variants") or []:
            for m in (var.get("models") or []):
                if isinstance(m, str):
                    targets.add(m)

    img_tasks: list[tuple[str, str, str, bool]] = []
    for p in sorted(img_paths):
        img_tasks.append((RES_BASE, "res", f"glb/{p}.256.webp", True))
        img_tasks.append((RES_BASE, "res", f"glb/{p}.512.webp", True))
        img_tasks.append((RES_BASE, "res", f"glb/{p}.webp", True))

    audio_tasks = [(RES_BASE, "res",
                    f"glb/{p}" if p.endswith(".mp3") else f"glb/{p}.mp3", False)
                   for p in sorted(voice_paths)]

    manifest_tasks = [(RES_BASE, "res", f"models/{t}/manifest.json", False)
                      for t in sorted(targets)]

    return {
        "api": api_tasks,
        "images": img_tasks,
        "audio": audio_tasks,
        "models": manifest_tasks,
        "_targets": sorted(targets),
        "_img_paths": sorted(img_paths),
        "_voice_paths": sorted(voice_paths),
        "_details": details,
    }


def phase_models(targets: list[str], workers: int, force: bool =False):
    """Скачивает манифесты, затем .glb и клипы для каждой модели."""
    run_tasks("models:manifest", [(RES_BASE, "res", f"models/{t}/manifest.json", False)
                                  for t in targets], workers, force=force)
    file_tasks: list[tuple[str, str, str, bool]] = []
    for t in targets:
        try:
            mf = json.loads(_cache_file(
                "res", urllib.parse.quote(f"models/{t}/manifest.json", safe="/"))
                .read_text(encoding="utf-8"))
        except Exception as e:  # noqa: BLE001
            FAILURES.append((f"models/{t}/manifest.json", f"parse: {e}"))
            STATS["fail"] += 1
            continue
        model = mf.get("model")
        if isinstance(model, str) and model:
            file_tasks.append((RES_BASE, "res", f"models/{t}/{model}", False))
        clips = mf.get("clips") or {}
        items = clips.values() if isinstance(clips, dict) else clips
        for c in items:
            f = c.get("file") if isinstance(c, dict) else (c if isinstance(c, str) else None)
            if isinstance(f, str) and f:
                file_tasks.append((RES_BASE, "res", f"models/{t}/{f}", False))
    # дедуплицируем
    seen, uniq = set(), []
    for t in file_tasks:
        if t[2] not in seen:
            seen.add(t[2])
            uniq.append(t)
    run_tasks("models:files", uniq, workers, force=force)


# ---------------------------------------------------------------- упаковка
def dir_size(p: Path) -> int:
    total = 0
    for f in p.rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
            except OSError:
                pass
    return total


def apply_shard(items, shard: str, key=lambda t: t[2]):
    """Детерминированная часть задач: idx % n == i после сортировки.
    Позволяет распараллелить зеркало на несколько раннеров (разные IP,
    меньше диск на каждый). api не шардируется (нужен целиком для перечисления)."""
    if not shard:
        return items
    i, n = (int(x) for x in shard.split("/"))
    if not (1 <= i <= n >= 1):
        raise ValueError(f"шард должен быть вида i/n с 1<=i<=n, получено {shard!r}")
    i -= 1  # пользователь нумерует с1
    ordered = sorted(items, key=key)
    return [t for idx, t in enumerate(ordered) if idx % n == i]


def zip_paths(zip_path: Path, paths: list[Path], base: Path):
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
        for p in paths:
            if p.is_file():
                z.write(p, p.relative_to(base))


def package(dist: str, cap_gb: float = 1.5, suffix: str = ""):
    if suffix and not suffix.startswith("-"):
        suffix = "-" + suffix  # argparse не принимает значения с «-» в начале
    dist_p = Path(dist)
    dist_p.mkdir(parents=True, exist_ok=True)
    cap = int(cap_gb * 1024 ** 3)
    base = ROOT
    made = []

    api_files = [f for f in (CACHE / "api").rglob("*") if f.is_file()]
    if api_files:
        # имя без суффикса: повторные шарды перезаписывают одинаковым (--clobber)
        z = dist_p / "doxaiz-cache-api.zip"
        zip_paths(z, api_files, base)
        made.append(z)

    media_files = [f for f in (CACHE / "res" / "glb").rglob("*") if f.is_file()]
    if media_files:
        z = dist_p / f"doxaiz-cache-media{suffix}.zip"
        zip_paths(z, media_files, base)
        made.append(z)

    # модели — частями ≤ cap
    model_files = sorted(f for f in (CACHE / "res" / "models").rglob("*") if f.is_file())
    chunk, chunk_size, idx = [], 0, 1
    for f in model_files:
        try:
            sz = f.stat().st_size
        except OSError:
            continue
        if chunk and chunk_size + sz > cap:
            z = dist_p / f"doxaiz-cache-models{suffix}-{idx:02d}.zip"
            zip_paths(z, chunk, base)
            made.append(z)
            idx += 1
            chunk, chunk_size = [], 0
        chunk.append(f)
        chunk_size += sz
    if chunk:
        z = dist_p / f"doxaiz-cache-models{suffix}-{idx:02d}.zip"
        zip_paths(z, chunk, base)
        made.append(z)

    log("Упаковано:")
    for z in made:
        log(f"  {z.name}  {z.stat().st_size / 1048576:.0f} МБ")
    return made


# ------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description="Офлайн-зеркало Doxaiz")
    ap.add_argument("--phases", default="all",
                    help="список через запятую: api,images,audio,models | all")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--force", action="store_true", help="перекачать всё")
    ap.add_argument("--list", action="store_true", help="только перечислить задачи")
    ap.add_argument("--package", metavar="DIST", help="упаковать cache/ в DIST/*.zip")
    ap.add_argument("--shard", default="", help="i/n — часть images/audio/models (api всегда целиком)")
    ap.add_argument("--suffix", default="", help="суффикс имён zip при упаковке, напр. -shard1of4")
    ap.add_argument("--allow-failures", action="store_true")
    args = ap.parse_args()

    if args.package:
        package(args.package, suffix=args.suffix)
        return 0

    wanted = (["api", "images", "audio", "models"]
              if args.phases == "all"
              else [p.strip() for p in args.phases.split(",") if p.strip()])
    unknown = set(wanted) - {"api", "images", "audio", "models"}
    if unknown:
        print(f"Неизвестные фазы: {unknown}", file=sys.stderr)
        return 2
    if set(wanted) & {"images", "audio", "models"} and "api" not in wanted:
        wanted.insert(0, "api")  # зависимости перечисления

    log(f"фазы: {wanted}")
    tasks = collect()

    if args.list:
        for ph in ("api", "images", "audio", "models"):
            print(f"{ph}: {len(tasks[ph])} задач")
        print(f"целей моделей: {len(tasks['_targets'])}")
        print(f"image-путей: {len(tasks['_img_paths'])}")
        print(f"голосовых файлов: {len(tasks['_voice_paths'])}")
        print(f"деталей API: {len(tasks['_details'])}")
        if args.shard:
            print(f"шард {args.shard}: images={len(apply_shard(tasks['images'], args.shard))} "
                  f"audio={len(apply_shard(tasks['audio'], args.shard))} "
                  f"models={len(apply_shard(tasks['_targets'], args.shard, key=lambda s: s))}")
        return 0

    if args.shard:
        log(f"шард: {args.shard} (api — целиком)")

    if "api" in wanted:
        run_tasks("api", tasks["api"], args.workers, force=args.force)
        # перечисление остальных фаз — по свежескачанным деталям
        tasks = collect()
    if "images" in wanted:
        run_tasks("images", apply_shard(tasks["images"], args.shard),
                  max(args.workers, 10), force=args.force)
    if "audio" in wanted:
        run_tasks("audio", apply_shard(tasks["audio"], args.shard), args.workers,
                  force=args.force)
    if "models" in wanted:
        phase_models(apply_shard(tasks["_targets"], args.shard, key=lambda s: s),
                     args.workers, force=args.force)

    report = {
        "seconds": round(time.time() - T0, 1),
        "stats": STATS,
        "failures": FAILURES[:200],
        "failure_count": len(FAILURES),
    }
    (ROOT / "precache_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"ИТОГ: ok={STATS['ok']} skip={STATS['skip']} miss={STATS['miss']} "
        f"fail={STATS['fail']} объём={STATS['bytes'] / 1048576:.0f} МБ")
    if FAILURES:
        log(f"первая ошибка: {FAILURES[0]}")
    if FAILURES and not args.allow_failures:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
