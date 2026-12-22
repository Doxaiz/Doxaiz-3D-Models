#!/usr/bin/env python3
"""Скриншоты сайта для визуальной диагностики (запускается на CI)."""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8123"
OUT = Path("shots")
OUT.mkdir(exist_ok=True)
console_log: list[str] = []


def shot(page, name: str):
    page.screenshot(path=str(OUT / f"{name}.png"))
    print(f"::notice::shot {name}")


def main() -> int:
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        ctx = browser.new_context(viewport={"width": 1600, "height": 1000})
        springs = os.environ.get("SPRINGS", "1")
        if springs == "0":
            ctx.add_init_script(
                "localStorage.setItem('huaxuViewerPrefs',"
                " JSON.stringify({ springs: false }));")
            print("::notice::SPRINGS=0")
        page = ctx.new_page()
        page.on("console", lambda m: console_log.append(f"[{m.type}] {m.text[:400]}"))
        page.on("pageerror", lambda e: console_log.append(f"[pageerror] {e}"))

        # главная
        page.goto(f"{BASE}/", wait_until="domcontentloaded")
        page.wait_for_selector(".sect-card", timeout=30_000)
        page.wait_for_timeout(1_500)
        shot(page, "01-home")

        # каталог конструктов
        page.goto(f"{BASE}/#/constructs", wait_until="domcontentloaded")
        page.wait_for_selector("#grid a.card", timeout=30_000)
        page.wait_for_timeout(2_000)
        shot(page, "02-constructs")

        # страница персонажа
        page.goto(f"{BASE}/#/constructs/kurumi-tokisaki", wait_until="domcontentloaded")
        page.wait_for_selector("h1", timeout=30_000)
        page.wait_for_selector('a.btn3d[href*="#/model/construct/"]', timeout=30_000)
        page.wait_for_timeout(1_500)
        shot(page, "03-detail")

        # 3D-модель: загрузка + несколько кадров анимации
        import time as _t
        page.locator('a.btn3d[href*="#/model/construct/"]').first.click()
        deadline = _t.time() + 300
        prog = "(нет данных)"
        while _t.time() < deadline:
            if page.locator("#state-sel option").count():
                break
            try:
                prog = page.locator(".stage-overlay .box").inner_text(timeout=1000)
                prog = prog.replace("\n", " | ")[:160]
            except Exception:  # noqa: BLE001
                prog = "(оверлей скрыт или отсутствует)"
            print(f"::notice::model wait: {prog}")
            page.wait_for_timeout(10_000)
        else:
            raise RuntimeError(f"модель не готова за 300с: {prog}")
        try:
            page.wait_for_function(
                "() => { const o = document.getElementById('ovl');"
                " return o && o.classList.contains('hidden'); }",
                timeout=300_000)
        except Exception as e:  # noqa: BLE001
            console_log.append(f"[wait] ovl: {e}")
        page.wait_for_timeout(2_000)
        shot(page, "04-model-t0")
        page.wait_for_timeout(3_000)
        shot(page, "05-model-t3")
        page.wait_for_timeout(3_000)
        shot(page, "06-model-t6")

        # смена состояния (второй пункт)
        opts = page.locator("#state-sel option")
        if opts.count() >= 2:
            page.locator("#state-sel").select_option(index=1)
            page.wait_for_timeout(2_500)
            shot(page, "07-model-state2")

        # голосовые
        page.goto(f"{BASE}/#/voices/kurumi-tokisaki", wait_until="domcontentloaded")
        page.wait_for_selector(".voice-line .play", timeout=60_000)
        page.wait_for_timeout(1_500)
        shot(page, "08-voices")

        (OUT / "console.txt").write_text("\n".join(console_log), encoding="utf-8")
        print(f"console lines: {len(console_log)}")
        browser.close()
    return 0


if __name__ == "__main__":
    try:
        code = main()
    except Exception as e:  # noqa: BLE001
        import traceback
        tb = traceback.format_exc()
        Path("shots").mkdir(exist_ok=True)
        (Path("shots") / "console.txt").write_text(
            "\n".join(console_log) + "\n\nFATAL:\n" + tb, encoding="utf-8")
        print(f"::error::shots failed: {e}")
        print(tb)
        code = 1
    sys.exit(code)
