<div align="center">

<img src="www/icons/icon-192.png" width="96" alt="Doxaiz">

# Doxaiz — 3D-модели Punishing: Gray Raven

**Полная витрина персонажей, оружия и врагов PGR: интерактивные 3D-модели  
с анимациями, голосовые линии и избранное — работают полностью офлайн.**

[![E2E офлайн-бандл](https://github.com/Doxaiz/Doxaiz-3D-Models/actions/workflows/e2e-offline.yml/badge.svg)](https://github.com/Doxaiz/Doxaiz-3D-Models/actions/workflows/e2e-offline.yml)
[![Сборка кэша](https://github.com/Doxaiz/Doxaiz-3D-Models/actions/workflows/precache.yml/badge.svg)](https://github.com/Doxaiz/Doxaiz-3D-Models/actions/workflows/precache.yml)
[![Релиз: offline-cache](https://img.shields.io/badge/%D1%80%D0%B5%D0%BB%D0%B8%D0%B7-offline--cache-7c3aed)](https://github.com/Doxaiz/Doxaiz-3D-Models/releases/tag/offline-cache)
[![Лицензия MIT](https://img.shields.io/badge/%D0%BB%D0%B8%D1%86%D0%B5%D0%BD%D0%B7%D0%B8%D1%81-MIT-green)](LICENSE)

<img src="www/og.png" width="720" alt="Doxaiz — превью витрины">

</div>

## Возможности

| | |
|---|---|
| 🧊 **3D-Viewer** | Полные GLB-модели персонажей, оружия и врагов: вращение, зум, масштаб, режимы освещения |
| 🎬 **Анимации** | Живые состояния из манифестов: idle, атаки, прибытие — 61 760 файлов клипов, пружины и морфы |
| 🔊 **Озвучка** | Голосовые линии 200+ персонажей (EN/JP/ZH/CA) — 23 436 mp3, воспроизведение с перемоткой |
| ⭐ **Избранное** | Личная подборка моделей, сохраняется в localStorage |
| 🔍 **Поиск** | Глобальный поиск по вики и фильтры внутри каталогов |
| 📴 **Полный офлайн** | Ничего не ходит наружу: данные, картинки, звук и модели — с локального диска |

## Быстрый старт

```bash
# 1. Скачать все части офлайн-бандла (18 файлов, ~9.7 ГБ)
gh release download offline-cache -D .

# 2. Распаковать в корень проекта
for z in doxaiz-cache-*.zip; do unzip -o "$z"; done

# 3. Запустить
python3 server.py
# → http://127.0.0.1:8123
```

Без VPN, без интернета, без Render — всё отдаётся с диска.  
Без `gh`? Файлы лежат на [странице релиза `offline-cache`](https://github.com/Doxaiz/Doxaiz-3D-Models/releases/tag/offline-cache).

## Что внутри кэша

| Часть | Содержимое | Файлов |
|---|---|---|
| `doxaiz-cache-api.zip` | Детали персонажей, оружия, врагов, CUB, актёров | 2 591 |
| `doxaiz-cache-media-shard*.zip` | Портреты, концепты, иконки (webp) | 7 945 |
| `doxaiz-cache-audio.zip` | Голосовые линии (mp3) | 23 436 |
| `doxaiz-cache-models-shard*.zip` | GLB-модели + манифесты + клипы анимаций | 1 411 + 61 760 |

Каталоги главной страницы (`www/data/*.json`) лежат в репозитории и не требуют кэша.

## Как это устроено

```
server.py          ← статика www/ + прокси /api/ и /res/ с дисковым кэшем
precache.py        ← зеркалирование апстрима: фазы api → images → audio → models
www/               ← SPA: hash-роутинг, Three.js viewer, PWA-манифест, service worker
test_browser.py    ← E2E-сьют (Playwright): каталоги, 3D, голоса, избранное, прокси
.github/workflows/ ← precache (сборка бандла по шардам) и e2e-offline (проверка релиза)
```

**Офлайн-режим.** Если файл есть в кэше — сервер отдаёт его с диска (`X-Cache: HIT`),  
mp3 дополнительно читаются из аудио-архива (`X-Cache: ZIP`, без распаковки),  
Range-запросы поддерживаются. Апстрим используется только при первом скачивании.

**Проверка.** Каждый релиз прогоняется через полный браузерный сьют на CI:  
заголовок, каталоги (87/238/226/45), рендер 3D-модели с анимациями,  
голосовые линии, избранное, прокси-контракты (`manifest.json`, `.glb` c Range).

## Разработка

```bash
python3 precache.py --list                 # что предстоит скачать
python3 precache.py --phases api,images    # часть фаз
python3 precache.py --package dist         # упаковать кэш в зипы

python3 test_browser.py                    # сьют против http://127.0.0.1:8123
```

Воркфлоу `precache.yml` собирает зеркало на раннере по шардам и публикует  
части в релиз; `e2e-offline.yml` скачивает релиз целиком, поднимает сервер  
и прогоняет сьют — так бандл проверяется до того, как попадёт на диск.

## Технологии

Python (stdlib HTTP-сервер) · Three.js · Vanilla JS (ES-модули) · Playwright · GitHub Actions

---

<div align="center">

Данные и ассеты: [huaxu.app](https://huaxu.app) · [Релизы](https://github.com/Doxaiz/Doxaiz-3D-Models/releases) · [Issues](https://github.com/Doxaiz/Doxaiz-3D-Models/issues)

MIT © Doxaiz, 2026

</div>
