#!/usr/bin/env python3
"""Doxaiz — Playwright-сьют ключевых сценариев.

Запуск:  python3 -u test_browser.py [BASE_URL]
BASE_URL по умолчанию http://127.0.0.1:8123 (или env BASE_URL).

Покрытие:
  1. Главная: title, карточки разделов, счётчики (87/238/45/226 и т.д.);
  2. Каталоги открываются и фильтруются (конструкты, оружие, враги);
  3. Персонаж → «3D-модели»: manifest.json и base.glb через прокси
     (200 в браузере; отдельно Range-запрос → 206 + Content-Range);
  4. Голосовые линии: воспроизведение (▶ → ■);
  5. Избранное ★ сохраняется после перезагрузки.
"""
import json
import os
import sys
import time
import traceback
import urllib.error
import urllib.request

BASE = (sys.argv[1] if len(sys.argv) > 1 else
        os.environ.get("BASE_URL", "http://127.0.0.1:8123")).rstrip("/")

# --- браузер -------------------------------------------------------------
# В песочнице нет доступа к CDN Playwright, поэтому используется системный
# Chromium (CHROMIUM_PATH или /tmp/chromium из @sparticuz/chromium) с
# библиотеками NSS из al2023-архива.
for _p in ("/tmp/nsslibs/lib",):
    if os.path.isdir(_p):
        cur = os.environ.get("LD_LIBRARY_PATH", "")
        if _p not in cur.split(":"):
            os.environ["LD_LIBRARY_PATH"] = _p + (":" + cur if cur else "")

LAUNCH_ARGS = [
    "--no-sandbox", "--disable-setuid-sandbox", "--no-zygote",
    "--disable-dev-shm-usage", "--disable-gpu", "--in-process-gpu",
    "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
    "--autoplay-policy=no-user-gesture-required", "--mute-audio",
    "--disable-features=AudioServiceOutOfProcess",
    "--no-default-browser-check", "--no-pings", "--hide-scrollbars",
    "--font-render-hinting=none",
]


def launch_browser(pw):
    """Пробуем: CHROMIUM_PATH → /tmp/chromium → бандл Playwright."""
    candidates = []
    if os.environ.get("CHROMIUM_PATH"):
        candidates.append(os.environ["CHROMIUM_PATH"])
    candidates.append("/tmp/chromium")
    last = None
    for exe in candidates:
        if not (exe and os.path.exists(exe)):
            continue
        try:
            return pw.chromium.launch(executable_path=exe, args=LAUNCH_ARGS)
        except Exception as e:  # noqa: BLE001
            last = e
    try:
        return pw.chromium.launch(args=LAUNCH_ARGS)
    except Exception as e:  # noqa: BLE001
        raise RuntimeError(f"Не удалось запустить Chromium (последняя ошибка: {last or e})")


# --- вспомогательное -----------------------------------------------------
CAPTURED = {"manifest": None, "glb": None}  # относительные URL с публичного URL


def new_page(browser):
    ctx = browser.new_context(viewport={"width": 1360, "height": 900},
                              locale="ru-RU")
    page = ctx.new_page()
    page.set_default_timeout(30_000)

    def on_resp(r):
        u = r.url
        if "/res/models/" in u and u.endswith("manifest.json"):
            CAPTURED["manifest"] = u.split(BASE, 1)[-1]
        if "/res/models/" in u and ".glb" in u.split("?")[0]:
            CAPTURED["glb"] = u.split(BASE, 1)[-1]

    page.on("response", on_resp)
    return ctx, page


def http_get(path, headers=None):
    req = urllib.request.Request(BASE + path, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def card_count(page):
    return page.locator("#grid a.card").count()


# --- тесты ---------------------------------------------------------------
def test_home(browser):
    ctx, page = new_page(browser)
    try:
        page.goto(BASE + "/", wait_until="domcontentloaded")
        page.wait_for_selector(".sect-card", timeout=30_000)
        assert page.title() == "Doxaiz — 3D-модели, анимации и озвучка PGR", \
            f"title: {page.title()!r}"
        cards = page.locator(".sect-card")
        assert cards.count() >= 6, f"карточек разделов: {cards.count()}"
        text = page.locator(".sect-grid").inner_text()
        for needle in ("Конструкты", "CUB", "Оружие", "Враги", "Каст", "Избранное"):
            assert needle in text, f"нет раздела {needle!r}"
        for needle in ("87", "238", "45", "226", "1853"):
            assert needle in text, f"нет счётчика {needle!r} на главной"
        assert page.locator("nav.mainnav a").count() >= 6, "нет главного меню"
    finally:
        ctx.close()


def test_catalogs(browser):
    ctx, page = new_page(browser)
    try:
        # --- конструкты: список + фильтр ---
        page.goto(BASE + "/#/constructs", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        total = card_count(page)
        assert total == 87, f"конструктов: {total}"
        assert "87" in page.locator(".count").inner_text(), "счётчик constructs"
        page.fill("#f-q", "zzzzzzz")
        page.wait_for_timeout(300)
        assert card_count(page) == 0, "фильтр не убрал карточки"
        assert "Ничего не найдено" in page.locator("#grid").inner_text()
        page.fill("#f-q", "kurumi")
        page.wait_for_timeout(300)
        assert card_count(page) >= 1, "фильтр kurumi не нашёл персонажа"
        page.fill("#f-q", "")
        page.wait_for_timeout(300)
        assert card_count(page) == total, "фильтр не сбросился"

        # --- оружие ---
        page.goto(BASE + "/#/weapons", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        assert card_count(page) == 238, f"оружия: {card_count(page)}"
        assert "238" in page.locator(".count").inner_text(), "счётчик weapons"
        page.fill("#f-q", "zzzzzzz")
        page.wait_for_timeout(300)
        assert card_count(page) == 0, "фильтр оружия не работает"
        page.fill("#f-q", "")
        page.wait_for_timeout(300)
        assert card_count(page) == 238, "фильтр оружия не сбросился"

        # --- враги: вкладки + счётчик ---
        page.goto(BASE + "/#/enemies", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        assert card_count(page) >= 1, "вкладка Боссы пуста"
        tabs = page.locator("#tabs button")
        assert tabs.count() == 3, f"вкладок врагов: {tabs.count()}"
        for i in range(tabs.count()):
            tabs.nth(i).click()
            page.wait_for_timeout(250)
            assert card_count(page) >= 1, f"вкладка {i} пуста"
        page.fill("#f-q", "zzzzzzz")
        page.wait_for_timeout(300)
        assert card_count(page) == 0, "фильтр врагов не работает"

        # --- CUB и каст ---
        page.goto(BASE + "/#/cubs", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        assert card_count(page) == 45, f"CUB: {card_count(page)}"
        page.goto(BASE + "/#/cast", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        tabs = page.locator("#tabs button")
        ttext = tabs.all_inner_texts()
        assert len(ttext) == 3, f"вкладок каста: {ttext}"
        joined = " ".join(ttext)
        for needle in ("55", "207", "1853"):
            assert needle in joined, f"нет счётчика каста {needle!r} в {joined!r}"
        assert card_count(page) >= 1, "каст пуст"
    finally:
        ctx.close()


def test_model_3d(browser):
    """Персонаж → «3D-модели»: manifest.json + base.glb грузятся через прокси."""
    ctx, page = new_page(browser)
    try:
        page.goto(BASE + "/#/constructs", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        page.fill("#f-q", "kurumi")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        page.locator("#grid a.card").first.click()

        # нужен персонаж с кнопкой 3D-моделей (пробуем до 8 карточек)
        found = False
        page.wait_for_selector("h1", timeout=30_000)
        for _ in range(8):
            btn = page.locator('a.btn3d[href*="#/model/construct/"]')
            if btn.count():
                found = True
                break
            page.goto(BASE + "/#/constructs", wait_until="domcontentloaded")
            page.wait_for_selector("#grid a.card", timeout=30_000)
            n = card_count(page)
            i = getattr(test_model_3d, "_i", 0)
            test_model_3d._i = i + 1
            page.locator("#grid a.card").nth(min(i, n - 1)).click()
            page.wait_for_selector("h1", timeout=30_000)
        assert found, "ни один персонаж не имеет кнопки «3D-модели»"

        page.locator('a.btn3d[href*="#/model/construct/"]').first.click()
        page.wait_for_selector("#rail .film-item", timeout=30_000)
        assert page.locator("#rail .film-item").count() >= 1, "пустая лента моделей"

        # ждём готовности модели (оверлей скрывается → ready)
        page.wait_for_function(
            """() => {
                 const o = document.getElementById('ovl');
                 return o && o.classList.contains('hidden');
               }""",
            timeout=300_000)
        states = page.locator("#state-sel option").count()
        assert states >= 1, "нет анимаций в state-sel"
        assert not page.locator("#dl").is_hidden(), "кнопка ⬇ GLB не появилась"

        man, glb = CAPTURED["manifest"], CAPTURED["glb"]
        assert man, "браузер не запрашивал manifest.json"
        assert glb, "браузер не запрашивал .glb"

        # --- прокси-проверки через HTTP (тот же публичный URL) ---
        st, hdr, body = http_get(man)
        assert st == 200, f"manifest: HTTP {st}"
        mf = json.loads(body)
        assert mf.get("model"), "в manifest нет model"
        assert mf.get("clips") is not None, "в manifest нет clips"
        assert hdr.get("X-Cache") in ("HIT", "MISS"), f"нет X-Cache: {hdr.get('X-Cache')}"

        # Range → 206 + Content-Range
        st, hdr, body = http_get(glb, headers={"Range": "bytes=0-1023"})
        assert st == 206, f"Range-запрос: HTTP {st} (ожидали 206)"
        cr = hdr.get("Content-Range", "")
        assert cr.startswith("bytes 0-"), f"Content-Range: {cr!r}"
        assert len(body) == 1024, f"длина среза: {len(body)}"
    finally:
        ctx.close()


def test_voices(browser):
    ctx, page = new_page(browser)
    try:
        mp3 = {"url": None, "status": None}

        def on_resp(r):
            if ".mp3" in r.url:
                mp3["url"], mp3["status"] = r.url, r.status

        page.on("response", on_resp)
        page.goto(BASE + "/#/voices/kurumi-tokisaki", wait_until="domcontentloaded")
        page.wait_for_selector(".voice-line .play", timeout=60_000)
        assert page.locator(".voice-line").count() >= 1, "нет голосовых линий"
        cnt = page.locator("#v-count").inner_text()
        assert any(ch.isdigit() for ch in cnt), f"счётчик линий: {cnt!r}"

        btn = page.locator(".voice-line .play").first
        btn.click()
        page.wait_for_function(
            """() => {
                 const b = document.querySelector('.voice-line .play');
                 return b && b.classList.contains('playing');
               }""",
            timeout=60_000)
        assert mp3["url"], "аудио-запрос не ушёл на /res/"
        assert mp3["status"] == 200, f"mp3: HTTP {mp3['status']}"
    finally:
        ctx.close()


def test_favorites(browser):
    ctx, page = new_page(browser)
    try:
        page.goto(BASE + "/#/constructs", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        # чистим возможный мусор прошлых прогонов
        page.evaluate("localStorage.removeItem('doxaiz:favs')")
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)

        fav = page.locator("#grid a.card button.fav").first
        fav.click()
        badge = page.locator("#fav-n")
        page.wait_for_function(
            "() => { const b = document.getElementById('fav-n');"
            " return b && !b.hidden && b.textContent.trim() === '1'; }",
            timeout=10_000)
        assert badge.inner_text().strip() == "1", "счётчик избранного != 1"

        # перезагрузка — избранное должно сохраниться
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        page.wait_for_function(
            "() => { const b = document.getElementById('fav-n');"
            " return b && !b.hidden && b.textContent.trim() === '1'; }",
            timeout=10_000)

        # и на странице избранного карточка на месте
        # (viewFavorites рендерит <div class="grid"> без id="grid")
        page.goto(BASE + "/#/favorites", wait_until="domcontentloaded")
        page.wait_for_selector("#app .grid a.card", timeout=30_000)
        assert page.locator("#app .grid a.card").count() >= 1, "избранное пусто после reload"
        assert "1" in page.locator(".count").inner_text(), "счётчик страницы избранного"
    finally:
        ctx.close()


def test_http_smoke():
    """Чисто HTTP-проверки без браузера (прокси API + статика)."""
    st, hdr, body = http_get("/")
    assert st == 200, f"главная: HTTP {st}"
    text = body.decode("utf-8", "ignore")
    assert "<title>Doxaiz — 3D-модели, анимации и озвучка PGR</title>" in text, \
        "нет title на главной"
    st, _, body = http_get("/api/servers/eu/characters/kurumi-tokisaki")
    assert st == 200, f"API персонажа: HTTP {st}"
    j = json.loads(body)
    assert j.get("status") != "error", f"API ошибка: {j}"
    st, _, body = http_get("/data/characters.json")
    assert st == 200 and len(json.loads(body)["data"]["characters"]) == 87, \
        "data/characters.json != 87"


TESTS = [
    ("http_smoke", lambda b: test_http_smoke()),
    ("home", test_home),
    ("catalogs", test_catalogs),
    ("model_3d (manifest + base.glb + Range)", test_model_3d),
    ("voices", test_voices),
    ("favorites", test_favorites),
]


def main():
    print(f"BASE_URL = {BASE}")
    failed = []
    t_all = time.time()
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = launch_browser(pw)
        try:
            for name, fn in TESTS:
                t0 = time.time()
                try:
                    fn(browser)
                    print(f"[PASS] {name}  ({time.time() - t0:.1f}s)", flush=True)
                except Exception:  # noqa: BLE001
                    failed.append(name)
                    print(f"[FAIL] {name}  ({time.time() - t0:.1f}s)", flush=True)
                    traceback.print_exc()
        finally:
            browser.close()
    print(f"--- {'ИТОГ: ВСЁ ЗЕЛЁНО' if not failed else 'ИТОГ: ОШИБКИ: ' + ', '.join(failed)}"
          f"  ({time.time() - t_all:.1f}s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
