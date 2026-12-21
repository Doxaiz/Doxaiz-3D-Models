// Doxaiz — персональная витрина: каталоги PGR + 3D-просмотрщик + голосовые линии.
import { ModelViewer, loadPrefs, prettyState } from './viewer.js';

const app = document.getElementById('app');

// ---------- утилиты ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Игровой рич-текст (<color=…>, \n) → безопасный HTML. */
const SAFE_COLOR = /^(?:#[0-9a-f]{3,8}|[a-z]+)$/i;
function rich(s) {
  return esc(s ?? '')
    .replace(/\n/g, '<br>')
    .replace(/&lt;color=([^&]*?)&gt;([\s\S]*?)&lt;\/color&gt;/g, (_m, c, t) => {
      const col = c.trim();
      return SAFE_COLOR.test(col) ? `<span style="color:${col}">${t}</span>` : t;
    })
    .replace(/&lt;\/?size=[^&]*?&gt;/gi, '')
    .replace(/&lt;\/?b&gt;/gi, '<b>')
    .replace(/&lt;\/?i&gt;/gi, '<i>');
}


function toast(msg, isErr = false, ms = 3200) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.toggle('err', isErr);
  el.hidden = false;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.hidden = true; }, ms);
}

async function api(path) {
  const r = await fetch(`/api/servers/eu${path}`);
  if (!r.ok) throw new Error(`API ${r.status}: ${path}`);
  const j = await r.json();
  if (j.status === 'error') throw new Error(j.message || 'Ошибка API');
  return j.data;
}

const img = (p, size) => (size ? `/res/glb/${p}.${size}.webp` : `/res/glb/${p}.webp`);

// Фолбэк: не у всех папок есть размерные варианты (.256.webp и т.п.) —
// если размерная версия не найдена, грузим базовую.
document.addEventListener('error', (e) => {
  const el = e.target;
  if (el && el.tagName === 'IMG' && !el.dataset.fbDone && /\.\d+\.webp(\?|$)/.test(el.src)) {
    el.dataset.fbDone = '1';
    el.src = el.src.replace(/\.\d+(\.webp)/, '$1');
  }
}, true);

// ---------- избранное (localStorage) ----------
const FAV_KEY = 'doxaiz:favs';
const KIND_RU = { construct: 'Конструкт', cub: 'CUB', weapon: 'Оружие', enemy: 'Враг', cast: 'Актёр' };
function favLoad() {
  try { const v = JSON.parse(localStorage.getItem(FAV_KEY)); return Array.isArray(v) ? v : []; }
  catch { return []; }
}
function favSave(list) {
  try { localStorage.setItem(FAV_KEY, JSON.stringify(list)); } catch {}
  updateFavN();
}
const favHas = (kind, slug) => favLoad().some((f) => f.kind === kind && f.slug === slug);
function favToggle(item) {
  const list = favLoad();
  const i = list.findIndex((f) => f.kind === item.kind && f.slug === item.slug);
  if (i >= 0) { list.splice(i, 1); favSave(list); return false; }
  list.push(item); favSave(list); return true;
}
function favBtn(kind, slug, name, imgPath) {
  const on = favHas(kind, slug) ? ' on' : '';
  return `<button type="button" class="fav${on}" data-kind="${esc(kind)}" data-slug="${esc(slug)}" data-name="${esc(name)}" data-img="${esc(imgPath ?? '')}" title="В избранное" aria-label="В избранное">★</button>`;
}
function updateFavN() {
  const el = document.getElementById('fav-n');
  if (!el) return;
  const n = favLoad().length;
  el.textContent = n ? String(n) : '';
  el.hidden = !n;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button.fav');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const card = b.closest('a');
  const on = favToggle({
    kind: b.dataset.kind, slug: b.dataset.slug, name: b.dataset.name, img: b.dataset.img,
    href: (card && card.getAttribute('href')) || '#/',
  });
  b.classList.toggle('on', on);
  toast(on ? '★ Добавлено в избранное' : 'Убрано из избранного', false, 1800);
});

const RANK = { 1: 'B', 2: 'A', 3: 'S' };
const ELEMENT_RU = {
  physical: 'физ.', fire: 'огонь', ice: 'лёд', dark: 'тьма',
  lightning: 'молния', light: 'свет', wind: 'ветер', unknown: '?',
};
const CLASS_RU = {
  Attacker: 'Атакующий', Tank: 'Танк', Support: 'Поддержка',
  Amplifier: 'Усилитель', Niche: 'Специалист',
};
const stars = (n) => '★'.repeat(Math.max(0, Math.min(6, n)));

let listsCache = null;
async function lists() {
  if (!listsCache) {
    const [c, w, cu, m, a] = await Promise.all(
      ['characters', 'weapons', 'cubs', 'monsters', 'actors'].map((n) =>
        fetch(`./data/${n}.json`).then((r) => r.json()).then((j) => j.data)));
    listsCache = { characters: c.characters, weapons: w.weapons, cubs: cu.cubs, monsters: m.monsters, actors: a };
  }
  return listsCache;
}

// ============================================================
//  Маршрутизатор
// ============================================================
let currentCleanup = null;
let RID = 0;
function navigate() {
  if (currentCleanup) { try { currentCleanup(); } catch {} currentCleanup = null; }
  RID++;
  const hash = location.hash.replace(/^#/, '') || '/';
  const parts = hash.split('/').filter(Boolean);
  app.className = '';
  window.scrollTo(0, 0);

  const [, p1, p2, p3] = ['', ...parts];
  try {
    if (!p1) return viewHome();
    if (p1 === 'constructs') return p2 ? viewConstruct(p2) : viewConstructs();
    if (p1 === 'cubs') return p2 ? viewCub(p2) : viewCubs();
    if (p1 === 'weapons') return p2 ? viewWeapon(p2) : viewWeapons();
    if (p1 === 'enemies') return p2 ? viewEnemy(p2) : viewEnemies();
    if (p1 === 'cast') return p2 ? viewActor(p2) : viewCast();
    if (p1 === 'favorites') return viewFavorites();
    if (p1 === 'voices') return viewVoices(p2);
    if (p1 === 'model') return viewModel(p2, p3);
    if (p1 === 'search') return viewSearch(decodeURIComponent(parts.slice(1).join('/')));
    viewHome();
  } catch (e) {
    console.error(e);
    app.innerHTML = `<div class="notice err">Ошибка: ${esc(e.message)}</div>`;
  }
}
window.addEventListener('hashchange', navigate);

function setNav(key) {
  document.querySelectorAll('#mainnav a').forEach((a) =>
    a.classList.toggle('active', a.dataset.nav === key));
  updateFavN();
}

// ============================================================
//  Главная
// ============================================================
async function viewHome() {
  setNav('');
  const my = RID;
  const L = await lists();
  if (my !== RID) return;
  app.innerHTML = `
    <div class="hero">
      <div class="eyebrow">Punishing: Gray Raven · персональная витрина</div>
      <h1><span class="brand-gradient">Doxaiz</span></h1>
      <p>Полные 3D-модели с анимациями, эффектами и настройками просмотра — как на оригинале,
      но без VPN: модели, картинки и звук идут через локальный сервер с кэшем на диске.</p>
      <div class="features">
        <span class="feat"><i>◆</i> 3D без VPN</span>
        <span class="feat"><i>◆</i> анимации, пружины, морфы</span>
        <span class="feat"><i>◆</i> озвучка EN / JP / ZH / CA</span>
        <span class="feat"><i>◆</i> русский интерфейс</span>
      </div>
      <p class="note">Сайт: Doxaiz · данные и ассеты: huaxu.app · всё кэшируется локально</p>
    </div>
    <div class="sect-grid">
      ${sectCard('#/constructs', '🧍', 'Конструкты', `${L.characters.length} бойцов — каждому доступны 3D-модели всех скинов и чиби, плюс голосовые линии`)}
      ${sectCard('#/cubs', '🦉', 'CUB', `${L.cubs.length} боевых питомцев — режимы «спокойствие» и «бой»`)}
      ${sectCard('#/weapons', '⚔️', 'Оружие', `${L.weapons.length} стволов в 71 категории — 3D-витрина`)}
      ${sectCard('#/enemies', '🦾', 'Враги', `${L.monsters.length} боссов, элитных и обычных — модели всех вариантов`)}
      ${sectCard('#/cast', '🎭', 'Каст', `${L.actors.archive.length} архивных · ${L.actors.animated.length} анимированных · ${L.actors.static.length} статичных`)}
      ${sectCard('#/favorites', '⭐', 'Избранное', `${favLoad().length} сохранено — персонажи, оружие и другие в одном месте`)}
    </div>
    ${favPreview()}`;
}
function sectCard(href, ic, t, d) {
  return `<a class="sect-card" href="${href}"><div class="ic">${ic}</div><div class="t">${t}</div><div class="d">${d}</div></a>`;
}

// ============================================================
//  Общие карточки
// ============================================================
function charCard(c) {
  const el = c.element || (c.elements && c.elements[0]?.element) || '';
  return `
  <a class="card" href="#/constructs/${c.slug}">
    <div class="thumb"><img loading="lazy" src="${img(c.icons?.normal || c.image, 256)}" alt=""></div>
    <div class="body">
      <div class="name">${esc(c.characterName)}<br><span class="muted" style="font-weight:500">${esc(c.frameName)}</span></div>
      <div class="row">
        <span class="badge ${esc(el)}">${ELEMENT_RU[el] ?? esc(el)}</span>
        <span class="badge">${CLASS_RU[c.class] ?? esc(c.class)}</span>
        <span class="badge ${RANK[c.quality] === 'S' ? 's' : RANK[c.quality] === 'A' ? 'a' : 'b'}">${RANK[c.quality] ?? ''}-ранг</span>
      </div>
    </div>
    ${favBtn('construct', c.slug, c.characterName + ' ' + c.frameName, c.icons?.normal || c.image)}
  </a>`;
}

function weaponCard(w) {
  return `
  <a class="card" href="#/weapons/${w.slug}">
    <div class="thumb"><img loading="lazy" src="${img(w.icon, 256)}" alt=""></div>
    <div class="body">
      <div class="name">${esc(w.name)}</div>
      <div class="row"><span class="stars">${stars(w.star)}</span><span class="sub">${esc(w.category?.name ?? '')}</span></div>
    </div>
    ${favBtn('weapon', w.slug, w.name, w.icon)}
  </a>`;
}

function cubCard(c) {
  return `
  <a class="card round" href="#/cubs/${c.slug}">
    <div class="thumb"><img loading="lazy" src="${img(c.icon, 256)}" alt=""></div>
    <div class="body">
      <div class="name">${esc(c.name)}</div>
      <div class="row">
        <span class="badge ${RANK[c.quality] === 'S' ? 's' : 'a'}">${RANK[c.quality] ?? ''}-ранг</span>
        <span class="badge ${esc(c.element || '')}">${ELEMENT_RU[c.element] ?? esc(c.element ?? '')}</span>
      </div>
    </div>
    ${favBtn('cub', c.slug, c.name, c.icon)}
  </a>`;
}

function monsterCard(m) {
  return `
  <a class="card" href="#/enemies/${m.slug}">
    <div class="thumb"><img loading="lazy" src="${img(m.icon, 256)}" alt=""></div>
    <div class="body">
      <div class="name">${esc(m.name)}</div>
      <div class="row">${m.ppc ? '<span class="pill-ppc">PPC</span>' : ''}
        ${(m.tags || []).slice(0, 2).map((t) => `<span class="sub">${esc(t.name)}</span>`).join('')}</div>
    </div>
    ${favBtn('enemy', m.slug, m.name, m.icon)}
  </a>`;
}

function actorCard(a) {
  return `
  <a class="card" href="#/cast/${a.id}">
    <div class="thumb"><img loading="lazy" src="${img(a.image, 256)}" alt=""></div>
    <div class="body"><div class="name">${esc(a.name)}</div></div>
    ${favBtn('cast', String(a.id), a.name, a.image)}
  </a>`;
}

function favCard(f) {
  return `
  <a class="card" href="${esc(f.href || '#/')}">
    <div class="thumb"><img loading="lazy" src="${img(f.img, 256)}" alt=""></div>
    <div class="body">
      <div class="name">${esc(f.name)}</div>
      <div class="row"><span class="badge">${esc(KIND_RU[f.kind] || f.kind)}</span></div>
    </div>
    ${favBtn(f.kind, f.slug, f.name, f.img)}
  </a>`;
}

function favPreview() {
  const list = favLoad();
  if (!list.length) return '';
  return `
    <div class="page-head" style="margin-top:30px"><div><div class="eyebrow">Favorites</div><h2>⭐ Избранное</h2></div>
      <div class="count"><a href="#/favorites">показать все →</a></div></div>
    <div class="grid">${list.slice(0, 8).map(favCard).join('')}</div>`;
}

function viewFavorites() {
  setNav('favorites');
  const list = favLoad();
  app.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">Favorites</div><h1>Избранное</h1></div>
      <div class="count">${list.length}</div></div>
    ${list.length
      ? `<div class="filters"><button class="ghost" id="fav-clear">Очистить список</button></div>
         <div class="grid">${list.map(favCard).join('')}</div>`
      : `<div class="notice">Пока пусто. Жмите <b>★</b> на карточках каталогов — персонажи, оружие, CUB, враги и каст сохранятся здесь.</div>`}`;
  document.getElementById('fav-clear')?.addEventListener('click', () => {
    favSave([]); toast('Избранное очищено'); navigate();
  });
}

// ============================================================
//  Конструкты
// ============================================================
async function viewConstructs() {
  setNav('constructs');
  const my = RID;
  const L = await lists();
  if (my !== RID) return;
  app.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">Constructs</div><h1>Конструкты</h1></div>
      <div class="count">${L.characters.length} персонажей</div></div>
    <div class="filters">
      <input type="search" id="f-q" placeholder="Имя…">
      <select id="f-el"><option value="">Все элементы</option>
        ${[...new Set(L.characters.map((c) => c.element))].map((e) => `<option value="${e}">${ELEMENT_RU[e] ?? e}</option>`).join('')}</select>
      <select id="f-cl"><option value="">Все классы</option>
        ${[...new Set(L.characters.map((c) => c.class))].map((e) => `<option value="${e}">${CLASS_RU[e] ?? e}</option>`).join('')}</select>
      <select id="f-rk"><option value="">Все ранги</option><option value="3">S</option><option value="2">A</option><option value="1">B</option></select>
    </div>
    <div class="grid" id="grid"></div>`;
  const render = () => {
    const q = document.getElementById('f-q').value.toLowerCase();
    const el = document.getElementById('f-el').value;
    const cl = document.getElementById('f-cl').value;
    const rk = document.getElementById('f-rk').value;
    const items = L.characters.filter((c) =>
      (!q || `${c.characterName} ${c.frameName}`.toLowerCase().includes(q)) &&
      (!el || c.element === el) && (!cl || c.class === cl) && (!rk || String(c.quality) === rk));
    document.getElementById('grid').innerHTML = items.map(charCard).join('') || '<p class="muted">Ничего не найдено</p>';
  };
  ['f-q', 'f-el', 'f-cl', 'f-rk'].forEach((id) => document.getElementById(id).addEventListener('input', render));
  render();
}

async function viewConstruct(slug) {
  setNav('constructs');
  const my = RID;
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  const [d, L] = await Promise.all([api(`/characters/${slug}`), lists()]);
  if (my !== RID) return;
  const c = d.character;
  const coatings = (d.coatings || []).filter((x) => x.model);
  const chibis = d.chibis || [];
  const modelCount = coatings.length + chibis.length;
  const el = c.element || c.elements?.[0]?.element || '';
  document.title = `${c.characterName} ${c.frameName} — Doxaiz`;
  app.innerHTML = `
    <div class="detail-head">
      <div class="portrait"><img src="${img(c.icons?.normal || c.image, 512)}" alt=""></div>
      <div class="info">
        <div class="eyebrow">Конструкт · ${esc(c.frameCode || '')}</div>
        <h1>${esc(c.characterName)} <span class="muted" style="font-weight:400">${esc(c.frameName)}</span></h1>
        <div class="frame">${CLASS_RU[c.class] ?? esc(c.class)} · <span class="badge ${esc(el)}">${ELEMENT_RU[el] ?? esc(el)}</span>
          · <span class="badge ${RANK[c.quality] === 'S' ? 's' : RANK[c.quality] === 'A' ? 'a' : 'b'}">${RANK[c.quality] ?? ''}-ранг</span></div>
        <p class="muted">${esc(c.intro || '')}</p>
        <div class="actions">
          ${modelCount ? `<a class="btn3d" href="#/model/construct/${slug}">🟦 3D-модели (${modelCount})</a>` : ''}
          <a class="btn3d" style="background:linear-gradient(135deg,#3a2f6b,#2a2350);border-color:#54489c" href="#/voices/${slug}">🎙 Голосовые линии</a>
        </div>
      </div>
    </div>
    ${(d.bio || []).length ? `<h2>Биография</h2><div class="prose">${d.bio.map((b) => `<div class="entry"><div class="et">${esc(b.title ?? '')}</div>${rich(b.value ?? b.text ?? b.content)}</div>`).join('')}</div>` : ''}
    ${(d.infos || []).length ? `<h2>Данные</h2><div class="prose">${d.infos.map((i) => `<div class="entry"><div class="et">${esc(i.title)}</div>${rich(i.content ?? i.value ?? i.text)}</div>`).join('')}</div>` : ''}
    ${d.instructions?.content?.length ? `<h2>Обучение${d.instructions.title ? ` · ${esc(d.instructions.title)}` : ''}</h2><div class="prose">${d.instructions.content.map((x) => `<div class="entry"><div class="et">${rich(x.title ?? '')}</div>${rich(x.content ?? x.text ?? '')}</div>`).join('')}</div>` : ''}
    ${d.signatureWeapon ? `<h2>Подписное оружие</h2><a class="sect-card" href="#/weapons/${d.signatureWeapon.slug}"><div class="t">${esc(d.signatureWeapon.name)}</div></a>` : ''}
    ${(d.secrets || []).length ? `<h2>Секреты</h2><div class="prose">${d.secrets.map((s) => `<div class="entry"><div class="et">${esc(s.title)}</div>${rich(s.content)}</div>`).join('')}</div>` : ''}
    ${(d.specialties ?? c.specialties ?? [])?.length ? `<h2>Специализации</h2><div class="prose">${(d.specialties ?? c.specialties).map((s) => `<div class="entry"><div class="et">${rich(s.name)}</div><span class="muted">${rich(s.description)}</span></div>`).join('')}</div>` : ''}
  `;
}

// ============================================================
//  CUB
// ============================================================
async function viewCubs() {
  setNav('cubs');
  const my = RID;
  const L = await lists();
  if (my !== RID) return;
  app.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">CUBs</div><h1>Боевые питомцы</h1></div>
      <div class="count">${L.cubs.length} шт.</div></div>
    <div class="filters"><input type="search" id="f-q" placeholder="Имя…"></div>
    <div class="grid" id="grid"></div>`;
  const render = () => {
    const q = document.getElementById('f-q').value.toLowerCase();
    const items = L.cubs.filter((c) => !q || c.name.toLowerCase().includes(q));
    document.getElementById('grid').innerHTML = items.map(cubCard).join('');
  };
  document.getElementById('f-q').addEventListener('input', render);
  render();
}

async function viewCub(slug) {
  setNav('cubs');
  const my = RID;
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  const d = await api(`/cubs/${slug}`);
  if (my !== RID) return;
  const hasModel = !!(d.models?.standby || d.models?.combat);
  document.title = `${d.name} — Doxaiz`;
  const skillHtml = (arr, title) => (arr || []).length ? `
    <h2>${title}</h2><div class="prose">${arr.map((s) => `
      <div class="skill">
        ${s.icon ? `<img src="${img(s.icon, 128)}" alt="">` : '<div style="width:44px"></div>'}
        <div><div class="sn">${esc(s.name)} ${s.level ? `<span class="sl">ур. ${esc(s.level)}</span>` : ''}</div>
        <div class="sd">${rich(s.description ?? s.text ?? '')}</div></div>
      </div>`).join('')}</div>` : '';
  app.innerHTML = `
    <div class="detail-head">
      <div class="portrait"><img src="${img(d.icon || d.image, 512)}" alt=""></div>
      <div class="info">
        <div class="eyebrow">CUB</div>
        <h1>${esc(d.name)}</h1>
        <div class="frame">
          <span class="badge ${RANK[d.quality] === 'S' ? 's' : 'a'}">${RANK[d.quality] ?? ''}-ранг</span>
          <span class="badge ${esc(d.element || '')}">${ELEMENT_RU[d.element] ?? esc(d.element ?? '')}</span>
          ${(d.roles || []).map((r) => `<span class="badge">${esc(r)}</span>`).join(' ')}
        </div>
        <div class="stat-table" style="margin-top:12px">
          ${Object.entries(d.stats || {}).map(([k, v]) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`).join('')}
        </div>
        <div class="actions">${hasModel ? `<a class="btn3d" href="#/model/cub/${slug}">🟦 3D-модель (спокойствие / бой)</a>` : ''}</div>
      </div>
    </div>
    ${skillHtml(d.skills?.active ?? d.skills?.filter?.((s) => s.type === 'active'), 'Активные навыки')}
    ${skillHtml(d.skills?.passive ?? d.skills?.filter?.((s) => s.type !== 'active'), 'Пассивные навыки')}
    ${(d.stories || []).length ? `<h2>Файлы</h2><div class="prose">${d.stories.map((s, i) => `<div class="entry"><div class="et">No.${String(i + 1).padStart(3, '0')}</div>${rich(s.text ?? s.content ?? s)}</div>`).join('')}</div>` : ''}
  `;
}

// ============================================================
//  Оружие
// ============================================================
async function viewWeapons() {
  setNav('weapons');
  const my = RID;
  const L = await lists();
  if (my !== RID) return;
  const cats = [...new Map(L.weapons.map((w) => [w.category.id, w.category])).values()];
  app.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">Weapons</div><h1>Оружие</h1></div>
      <div class="count">${L.weapons.length} шт. · ${cats.length} категорий</div></div>
    <div class="filters">
      <input type="search" id="f-q" placeholder="Название…">
      <select id="f-c"><option value="">Все категории</option>
        ${cats.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
      <select id="f-s"><option value="">Любая звёздность</option>
        ${[6, 5, 4, 3, 2].map((s) => `<option value="${s}">${s}★</option>`).join('')}</select>
    </div>
    <div class="grid" id="grid"></div>`;
  const render = () => {
    const q = document.getElementById('f-q').value.toLowerCase();
    const c = document.getElementById('f-c').value;
    const s = document.getElementById('f-s').value;
    const items = L.weapons.filter((w) =>
      (!q || w.name.toLowerCase().includes(q)) &&
      (!c || String(w.category.id) === c) && (!s || String(w.star) === s));
    document.getElementById('grid').innerHTML = items.map(weaponCard).join('') || '<p class="muted">Ничего не найдено</p>';
  };
  ['f-q', 'f-c', 'f-s'].forEach((id) => document.getElementById(id).addEventListener('input', render));
  render();
}

async function viewWeapon(slug) {
  setNav('weapons');
  const my = RID;
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  const d = await api(`/weapons/${slug}`);
  if (my !== RID) return;
  const mounts = d.models?.mounts || [];
  const hasModel = mounts.length > 0;
  document.title = `${d.name} — Doxaiz`;
  app.innerHTML = `
    <div class="detail-head">
      <div class="portrait"><img src="${img(d.iconBig || d.icon, 512)}" alt=""></div>
      <div class="info">
        <div class="eyebrow">Оружие · ${esc(d.category?.name ?? '')}</div>
        <h1>${esc(d.name)}</h1>
        <div class="frame"><span class="stars">${stars(d.star)}</span></div>
        <p class="muted">${esc(d.description || '')}</p>
        ${d.signatureFor?.length ? `<p class="small">Подписное для: ${d.signatureFor.map((x) => esc(x.name ?? x)).join(', ')}</p>` : ''}
        <div class="actions">${hasModel ? `<a class="btn3d" href="#/model/weapon/${slug}">🟦 3D-модель</a>` : ''}</div>
      </div>
    </div>
    ${d.stats && Object.keys(d.stats).length ? `<h2>Характеристики</h2>
      <div class="stat-table">${Object.entries(d.stats).map(([k, v]) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</div></div>`).join('')}</div>` : ''}
    ${d.weaponSkill ? `<h2>Навык</h2><div class="prose"><div class="entry"><div class="et">${esc(d.weaponSkill.name ?? '')}</div>${rich(d.weaponSkill.description ?? d.weaponSkill.text ?? '')}</div></div>` : ''}
    ${(() => {
      const lore = d.lore;
      if (!lore) return '';
      if (typeof lore === 'string') return `<h2>История</h2><div class="prose"><p>${esc(lore)}</p></div>`;
      const sec = (arr, title) => (arr || []).length
        ? `<h2>${title}</h2><div class="prose">${arr.map((x) => `<div class="entry"><div class="et">${esc(x.title ?? '')}</div>${esc(x.content ?? x.text ?? '')}</div>`).join('')}</div>`
        : '';
      return sec(lore.data, 'Данные') + sec(lore.story, 'История') + sec(lore.lore, 'История');
    })()}
    ${(d.usableBy || []).length ? `<h2>Кто использует</h2><div class="prose"><p>${[...new Map((d.usableBy || []).map((x) => {
      const label = [x.name, x.frameName].filter(Boolean).join(' ');
      return [x.slug || label, x];
    })).values()].map((x) => x.slug
      ? `<a href="#/constructs/${esc(x.slug)}">${esc([x.name, x.frameName].filter(Boolean).join(' '))}</a>`
      : esc(x.name ?? x)).join(' · ')}</p></div>` : ''}
  `;
}

// ============================================================
//  Враги
// ============================================================
let enemyTab = 'boss';
async function viewEnemies() {
  setNav('enemies');
  const my = RID;
  const L = await lists();
  if (my !== RID) return;
  app.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">Enemies</div><h1>Враги</h1></div>
      <div class="count" id="cnt"></div></div>
    <div class="tabs" id="tabs">
      ${[['boss', 'Боссы'], ['elite', 'Элитные'], ['normal', 'Обычные']].map(([k, l]) =>
        `<button data-t="${k}" class="${enemyTab === k ? 'active' : ''}">${l}</button>`).join('')}
    </div>
    <div class="filters"><input type="search" id="f-q" placeholder="Имя…"></div>
    <div class="grid" id="grid"></div>`;
  const render = () => {
    const q = document.getElementById('f-q').value.toLowerCase();
    const items = L.monsters.filter((m) => m.type === enemyTab && (!q || m.name.toLowerCase().includes(q)));
    document.getElementById('cnt').textContent = `${items.length} врагов`;
    document.getElementById('grid').innerHTML = items.map(monsterCard).join('');
  };
  document.getElementById('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    enemyTab = b.dataset.t;
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    render();
  });
  document.getElementById('f-q').addEventListener('input', render);
  render();
}

async function viewEnemy(slug) {
  setNav('enemies');
  const my = RID;
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  const d = await api(`/monsters/${slug}`);
  if (my !== RID) return;
  const variants = d.variants || [];
  const hasModel = variants.some((v) => (v.models || []).length);
  document.title = `${d.name} — Doxaiz`;
  const section = (arr, title) => (arr || []).length ? `
    <h2>${title}</h2><div class="prose">${arr.map((x) => `<div class="entry"><div class="et">${esc(x.title ?? '')}</div>${esc(x.text ?? '')}</div>`).join('')}</div>` : '';
  app.innerHTML = `
    <div class="detail-head">
      <div class="portrait"><img src="${img(d.icon, 512)}" alt=""></div>
      <div class="info">
        <div class="eyebrow">${d.type === 'boss' ? 'Босс' : d.type === 'elite' ? 'Элитный' : 'Обычный'} ${d.ppc ? '· PPC' : ''}</div>
        <h1>${esc(d.name)}</h1>
        <div class="row" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
          ${(d.tags || []).map((t) => `<span class="badge">${esc(t.name)}</span>`).join('')}</div>
        ${d.designer ? `<p class="small muted">Дизайнер: ${esc(d.designer)}</p>` : ''}
        <div class="actions">${hasModel ? `<a class="btn3d" href="#/model/enemy/${slug}">🟦 3D-модели (${variants.filter((v) => (v.models || []).length).length})</a>` : ''}</div>
      </div>
    </div>
    ${variants.length > 1 ? `<h2>Варианты</h2><div class="stat-table">${variants.map((v) => `
      <div class="stat"><div class="k">${esc(v.name)}</div>
      <div class="v small">${(v.models || []).length ? (v.models || []).length + ' 3D-моделей' : 'без модели'}</div></div>`).join('')}</div>` : ''}
    ${variants.map((v) => `
      <h2>${variants.length > 1 ? esc(v.name) : 'Профиль'}</h2>
      ${section(v.profile, 'Профиль')}
      ${section(v.data, 'Данные')}
      ${section(v.story, 'История')}
      ${(v.skills || []).length ? `<h2>Навыки</h2><div class="prose">${v.skills.map((s) => `<div class="entry"><div class="et">${esc(s.name ?? '')}</div>${rich(s.description ?? s.text ?? '')}</div>`).join('')}</div>` : ''}
    `).join('')}
  `;
}

// ============================================================
//  Каст
// ============================================================
let castTab = 'archive';
let castShown = 150;
async function viewCast() {
  setNav('cast');
  const my = RID;
  const L = await lists();
  if (my !== RID) return;
  app.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">Cast</div><h1>Каст</h1></div>
      <div class="count" id="cnt"></div></div>
    <div class="tabs" id="tabs">
      ${[['archive', `Архив (${L.actors.archive.length})`], ['animated', `Анимированные (${L.actors.animated.length})`], ['static', `Статичные (${L.actors.static.length})`]].map(([k, l]) =>
        `<button data-t="${k}" class="${castTab === k ? 'active' : ''}">${l}</button>`).join('')}
    </div>
    <div class="filters"><input type="search" id="f-q" placeholder="Имя…"></div>
    <div class="grid" id="grid"></div>
    <div class="list-more" id="more"></div>`;
  const render = () => {
    const q = document.getElementById('f-q').value.toLowerCase();
    const all = L.actors[castTab] || [];
    const items = all.filter((a) => !q || a.name.toLowerCase().includes(q));
    const shown = items.slice(0, castShown);
    document.getElementById('cnt').textContent = `${items.length} персонажей`;
    document.getElementById('grid').innerHTML = shown.map(actorCard).join('');
    document.getElementById('more').innerHTML = items.length > shown.length
      ? `<button id="more-btn">Показать ещё (осталось ${items.length - shown.length})</button>` : '';
    document.getElementById('more-btn')?.addEventListener('click', () => { castShown += 150; render(); });
  };
  document.getElementById('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    castTab = b.dataset.t; castShown = 150;
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    render();
  });
  document.getElementById('f-q').addEventListener('input', () => { castShown = 150; render(); });
  render();
}

async function viewActor(id) {
  setNav('cast');
  const my = RID;
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  const d = await api(`/actors/${id}`);
  if (my !== RID) return;
  document.title = `${d.name} — Doxaiz`;
  const flat = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  const images = [];
  const pushImg = (p) => { if (p && typeof p === 'string' && p.startsWith('image/')) images.push(p); };
  pushImg(d.image);
  flat(d.appearances).forEach((a) => { if (typeof a === 'string') pushImg(a); else { pushImg(a?.image); pushImg(a?.icon); } });
  app.innerHTML = `
    <div class="detail-head">
      <div class="portrait"><img src="${img(d.image, 512)}" alt=""></div>
      <div class="info">
        <div class="eyebrow">Персонаж</div>
        <h1>${esc(d.name)}</h1>
        <p class="small muted">id: ${esc(id)}${d.appearances?.length ? ` · появлений: ${d.appearances.length}` : ''}</p>
      </div>
    </div>
    ${(d.profile?.entries || (Array.isArray(d.profile) ? d.profile : [])).length
      ? `<h2>Профиль</h2><div class="prose">${(d.profile.entries || d.profile).map((p) =>
      `<div class="entry"><div class="et">${esc(p.title ?? '')}</div>${esc(p.text ?? p.content ?? '')}</div>`).join('')}</div>` : ''}
    ${(d.appearances || []).length ? `<h2>Появления <span class="muted small">(${d.appearances.length})</span></h2>
      <div class="prose">${d.appearances.slice(0, 60).map((x) => `<div class="entry"><div class="et">${esc([x.group, x.chapter].filter(Boolean).join(' · '))}</div>${esc([x.detail, x.movieId ? `фильм ${x.movieId}` : ''].filter(Boolean).join(' — '))}</div>`).join('')}${d.appearances.length > 60 ? `<p class="muted small">… и ещё ${d.appearances.length - 60}</p>` : ''}</div>` : ''}
    ${images.length > 1 ? `<h2>Изображения</h2><div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(220px,1fr))">
      ${images.map((p) => `<div class="card"><div class="thumb" style="aspect-ratio:auto"><img loading="lazy" src="${img(p, 512)}" alt=""></div></div>`).join('')}</div>` : ''} `;
}

// ============================================================
//  Голосовые линии
// ============================================================
const LANG_NAMES = { en: 'English', jp: '日本語', zh: '普通话', ca: '粤语' };
async function viewVoices(slug) {
  setNav('constructs');
  const my = RID;
  if (!slug) {
    app.innerHTML = `<div class="page-head"><div><div class="eyebrow">Voice lines</div><h1>Голосовые линии</h1></div></div>
      <div class="notice">Выберите персонажа — например, <a href="#/voices/kurumi-tokisaki">Kurumi Tokisaki</a>,
      или откройте <a href="#/constructs">каталог конструктов</a>.</div>`;
    return;
  }
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  const d = await api(`/characters/${slug}/voices`);
  if (my !== RID) return;
  const char = await api(`/characters/${slug}`).catch(() => null);
  if (my !== RID) return;
  const name = char?.character?.characterName ? `${char.character.characterName} ${char.character.frameName}` : slug;
  document.title = `Голосовые линии — ${name}`;
  const langs = Object.keys(d.actors || {});
  let lang = langs[0] || 'en';
  const audio = new Audio();
  let playingBtn = null;
  const playUrl = (path) => `/res/glb/${path}.mp3`;

  app.innerHTML = `
    <div class="page-head">
      <div><div class="eyebrow">Voice lines</div><h1>${esc(name)}</h1>
      <div class="muted small"><a href="#/constructs/${slug}">← к персонажу</a> · <a href="#/model/construct/${slug}">3D-модель</a></div></div>
    </div>
    <div class="notice">
      ⚠️ Официальной <b>русской озвучки</b> у Punishing: Gray Raven нет — в игре доступны дубляжи EN, JP, ZH и CA (кантонский).
      Фанатский русский дубляж существует только для трейлеров (например, канал <a href="https://www.youtube.com/results?search_query=PGR+русская+озвучка" target="_blank" rel="noopener">на YouTube</a>).
      Тексты линий ниже — на языке оригинала.
    </div>
    <div class="voice-lang">
      <span class="muted small">Дубляж:</span>
      <select id="v-lang">${langs.map((l) => `<option value="${l}">${LANG_NAMES[l] ?? l} — ${esc(d.actors[l])}</option>`).join('')}</select>
      <span class="muted small" id="v-count">${d.lines?.length ?? 0} линий</span>
    </div>
    <div class="prose" id="v-list" style="padding:6px 10px"></div>`;

  const render = () => {
    document.getElementById('v-list').innerHTML = (d.lines || []).map((ln, i) => {
      const path = ln.audio?.[lang] || ln.audio?.zh || Object.values(ln.audio || {})[0];
      return `<div class="voice-line">
        <button class="play" data-i="${i}" title="Слушать">▶</button>
        <div class="vn">${esc(ln.name)}</div>
        <div class="vt">${esc(ln.text)}</div>
      </div>`;
    }).join('') || '<p class="muted" style="padding:14px">Нет линий</p>';
  };
  render();

  document.getElementById('v-lang').addEventListener('change', (e) => { lang = e.target.value; });
  document.getElementById('v-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.play'); if (!btn) return;
    const ln = d.lines[Number(btn.dataset.i)];
    const path = ln.audio?.[lang] || ln.audio?.zh || Object.values(ln.audio || {})[0];
    if (!path) return toast('Аудио не найдено', true);
    if (playingBtn && playingBtn !== btn) { playingBtn.classList.remove('playing'); playingBtn.textContent = '▶'; }
    if (btn.classList.contains('playing')) { audio.pause(); btn.classList.remove('playing'); btn.textContent = '▶'; return; }
    audio.src = playUrl(path);
    audio.play().then(() => {
      btn.classList.add('playing'); btn.textContent = '■'; playingBtn = btn;
    }).catch(() => toast('Не удалось воспроизвести аудио', true));
  });
  audio.addEventListener('ended', () => {
    if (playingBtn) { playingBtn.classList.remove('playing'); playingBtn.textContent = '▶'; playingBtn = null; }
  });
  currentCleanup = () => { audio.pause(); };
}

// ============================================================
//  Поиск
// ============================================================
async function viewSearch(q) {
  setNav('');
  const my = RID;
  const L = await lists();
  if (my !== RID) return;
  const ql = q.toLowerCase();
  const hit = (s) => String(s || '').toLowerCase().includes(ql);
  const groups = [
    ['Конструкты', L.characters.filter((c) => hit(c.characterName) || hit(c.frameName) || hit(c.slug)).map(charCard)],
    ['Оружие', L.weapons.filter((w) => hit(w.name) || hit(w.slug)).map(weaponCard)],
    ['CUB', L.cubs.filter((c) => hit(c.name) || hit(c.slug)).map(cubCard)],
    ['Враги', L.monsters.filter((m) => hit(m.name) || hit(m.slug)).map(monsterCard)],
    ['Каст', L.actors.archive.filter((a) => hit(a.name)).map(actorCard)],
  ].filter(([, arr]) => arr.length);
  app.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">Поиск</div><h1>«${esc(q)}»</h1></div>
      <div class="count">${groups.reduce((n, [, a]) => n + a.length, 0)} совпадений</div></div>
    ${groups.map(([t, arr]) => `<h2>${t} <span class="muted small">(${arr.length})</span></h2><div class="grid">${arr.join('')}</div>`).join('') || '<p class="muted">Ничего не найдено</p>'}`;
}

// ============================================================
//  Страница 3D-модели
// ============================================================
async function buildModelItems(kind, slug) {
  if (kind === 'construct') {
    const d = await api(`/characters/${slug}`);
    const items = [];
    for (const c of d.coatings || []) {
      if (!c.model) continue;
      items.push({
        key: `coating-${c.id}`, target: c.model, label: c.name,
        icon: c.headIcon, dim: !!c.generic, stars: c.quality,
        sub: c.generic ? 'Базовый' : '',
      });
    }
    for (const c of d.chibis || []) {
      if (!c.model) continue;
      items.push({
        key: `chibi-${c.kind}`, target: c.model,
        label: c.kind === 'dorm' ? 'Чиби · общага' : 'Чиби · милая',
        icon: c.roundIcon, round: true,
      });
    }
    return { title: `${d.character.characterName} ${d.character.frameName}`, items, detail: d };
  }
  if (kind === 'cub') {
    const d = await api(`/cubs/${slug}`);
    const items = [];
    if (d.models?.standby) items.push({ key: 'standby', target: d.models.standby, label: 'Спокойствие', icon: d.icon });
    if (d.models?.combat) items.push({ key: 'combat', target: d.models.combat, label: 'Бой', icon: d.icon });
    return { title: d.name, items, detail: d };
  }
  if (kind === 'weapon') {
    const d = await api(`/weapons/${slug}`);
    const items = [];
    const seen = new Set();
    for (const m of d.models?.mounts || []) {
      for (const [role, target] of [['бой', m.battle], ['меню', m.menu]]) {
        if (!target || seen.has(`${m.mount}:${target}`)) continue;
        seen.add(`${m.mount}:${target}`);
        items.push({ key: `m${m.mount}-${role}`, target, label: `Слот ${m.mount} · ${role}`, icon: d.icon });
      }
    }
    return { title: d.name, items, detail: d };
  }
  if (kind === 'enemy') {
    const d = await api(`/monsters/${slug}`);
    const items = [];
    for (const v of d.variants || []) {
      (v.models || []).forEach((target, i) => {
        items.push({
          key: `${v.npcId}-${i}`, target,
          label: (v.models.length > 1 ? `${v.name} #${i + 1}` : v.name),
          icon: d.icon,
        });
      });
    }
    return { title: d.name, items, detail: d };
  }
  throw new Error('Неизвестный тип: ' + kind);
}

async function viewModel(kind, slug, sub) {
  setNav('');
  const my = RID;
  app.className = 'model-mode';
  app.innerHTML = `
    <div class="model-page">
      <div class="model-rail" id="rail"><div class="rail-title">Модели</div></div>
      <div class="model-stage" id="stage">
        <div class="stage-top">
          <a class="stage-title" id="backlink" href="#/">← Назад<span class="sub" id="mtitle">…</span></a>
          <div class="ctx-tabs" id="ctx"></div>
        </div>
        <div class="stage-tools">
          <button id="t-reset" title="Сбросить камеру">⌖</button>
          <button id="t-pause" title="Пауза/пуск (пробел)">⏸</button>
        </div>
        <div class="stage-overlay" id="ovl"><div class="box">
          <h3 id="ovl-title">Загрузка…</h3>
          <div class="progress" id="ovl-prog" hidden><i></i></div>
          <div class="muted small" id="ovl-msg"></div>
          <div id="ovl-act" style="margin-top:14px"></div>
        </div></div>
      </div>
      <div class="model-side" id="side">
        <div class="side-sect"><h3>Части модели</h3><div id="parts"><span class="muted small">—</span></div></div>
        <div class="side-sect" id="morphs-sect" hidden><h3>Морфы</h3><div id="morphs"></div>
          <button class="ghost small" id="morph-reset" style="margin-top:6px">Сбросить</button></div>
        <div class="side-sect"><h3>Настройки</h3><div id="prefs"></div></div>
      </div>
      <div class="model-bar">
        <select class="state-select" id="state-sel" title="Анимация"></select>
        <div class="transport">
          <button id="b-play" title="Пауза/пуск">⏸</button>
          <button id="b-loop" title="Зациклить">🔁</button>
        </div>
        <div class="scrub">
          <input type="range" id="scrub" min="0" max="1000" value="0">
          <span class="time" id="time">0.0 / 0.0</span>
        </div>
        <select id="speed" title="Скорость">
          ${[0.25, 0.5, 0.75, 1, 1.5, 2].map((s) => `<option value="${s}" ${s === 1 ? 'selected' : ''}>${s}×</option>`).join('')}
        </select>
        <a class="dl-btn" id="dl" download hidden>⬇ GLB</a>
      </div>
    </div>`;

  const backPath = { construct: '#/constructs', cub: '#/cubs', weapon: '#/weapons', enemy: '#/enemies' }[kind] || '#/';
  document.getElementById('backlink').href = backPath;

  const { title, items } = await buildModelItems(kind, slug);
  if (my !== RID) return;
  if (!items.length) {
    app.innerHTML = `<p class="muted" style="padding:30px">У «${esc(title)}» нет 3D-моделей. <a href="${backPath}">← Назад</a></p>`;
    return;
  }
  document.getElementById('mtitle').textContent = title;
  document.title = `${title} — 3D · Doxaiz`;

  // филмстрип
  const rail = document.getElementById('rail');
  rail.insertAdjacentHTML('beforeend', items.map((it, i) => `
    <button class="film-item ${it.round ? 'round' : ''} ${i === 0 ? 'active' : ''}" data-i="${i}" title="${esc(it.label)}">
      ${it.icon ? `<img loading="lazy" src="${img(it.icon, 256)}" alt="">` : '<div style="aspect-ratio:1"></div>'}
      <span class="fi-label">${esc(it.label)}</span>
    </button>`).join(''));

  // просмотрщик
  const stage = document.getElementById('stage');
  const ovl = document.getElementById('ovl');
  const ovlTitle = document.getElementById('ovl-title');
  const ovlMsg = document.getElementById('ovl-msg');
  const ovlProg = document.getElementById('ovl-prog');
  const ovlAct = document.getElementById('ovl-act');
  const prefs = loadPrefs();

  const showOverlay = (title, msg, { prog = false, act = '' } = {}) => {
    ovl.classList.remove('hidden');
    ovlTitle.textContent = title;
    ovlMsg.textContent = msg || '';
    ovlProg.hidden = !prog;
    ovlAct.innerHTML = act;
  };
  const hideOverlay = () => ovl.classList.add('hidden');

  const viewer = new ModelViewer(stage, (ev) => {
    window.__viewer = viewer; // отладочный хук
    if (ev.type === 'progress') {
      const stageName = { manifest: 'Манифест…', model: 'Загрузка модели…', parse: 'Разбор GLB…' }[ev.stage] || '…';
      if (ev.stage === 'model' && ev.total > 1) {
        const mb = (n) => (n / 1048576).toFixed(1) + ' МБ';
        showOverlay(stageName, `${mb(ev.loaded)} / ${mb(ev.total)}`, { prog: true });
        ovlProg.querySelector('i').style.width = `${Math.round(100 * ev.loaded / ev.total)}%`;
      } else {
        showOverlay(stageName, '', { prog: ev.stage !== 'parse' });
        if (ev.stage === 'manifest') ovlProg.querySelector('i').style.width = '8%';
        if (ev.stage === 'parse') ovlProg.querySelector('i').style.width = '96%';
      }
    } else if (ev.type === 'ready') {
      hideOverlay();
      fillStates();
      fillContexts();
      fillParts();
      fillMorphs();
      const dl = document.getElementById('dl');
      dl.hidden = false; dl.href = viewer.downloadUrl;
      document.getElementById('b-play').textContent = '⏸';
    } else if (ev.type === 'error') {
      showOverlay('Не удалось загрузить', ev.message, {
        act: '<button class="primary" id="retry">Повторить</button>',
      });
      document.getElementById('retry')?.addEventListener('click', () => viewer.load(currentTarget, { force: true }));
    } else if (ev.type === 'states') {
      fillStates();
      fillContexts();
    } else if (ev.type === 'state') {
      const sel = document.getElementById('state-sel');
      if (viewer.player?.current) {
        const idx = viewer.player.table.rows.indexOf(viewer.player.current);
        if (idx >= 0 && sel.value !== String(idx)) sel.value = String(idx);
      }
    } else if (ev.type === 'context') {
      fillContexts();
    } else if (ev.type === 'transport') {
      document.getElementById('b-play').textContent = ev.paused ? '▶' : '⏸';
      document.getElementById('t-pause').textContent = ev.paused ? '▶' : '⏸';
      if (ev.loop !== undefined) updateLoopBtn();
      if (ev.speed !== undefined) document.getElementById('speed').value = String(ev.speed);
    } else if (ev.type === 'tick') {
      if (!scrubbing) {
        const s = document.getElementById('scrub');
        s.value = String(Math.round(ev.progress * 1000));
        const { t, d } = viewer.timeInfo();
        document.getElementById('time').textContent = `${t.toFixed(1)} / ${d.toFixed(1)}`;
      }
    }
  });

  function fillStates() {
    const sel = document.getElementById('state-sel');
    const states = viewer.stateList();
    if (!states.length) { sel.innerHTML = '<option>— нет анимаций —</option>'; return; }
    const groups = new Map();
    for (const s of states) {
      const g = s.layer || 'Основной';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(s);
    }
    sel.innerHTML = [...groups.entries()].map(([g, arr]) =>
      `<optgroup label="${esc(g)}">${arr.map((s) =>
        `<option value="${s.index}">${esc(s.name)}${s.dud ? ' ≈' : ''}</option>`).join('')}</optgroup>`).join('');
    if (viewer.player?.current) {
      const idx = viewer.player.table.rows.indexOf(viewer.player.current);
      if (idx >= 0) sel.value = String(idx);
    }
  }

  function fillContexts() {
    const box = document.getElementById('ctx');
    const ctxs = viewer.contexts || [];
    box.innerHTML = ctxs.map((c) =>
      `<button data-c="${c}" class="${viewer.context === c ? 'active' : ''}">${esc(
        ({ fight: 'Бой', menu: 'Меню', show: 'Витрина', dorm: 'Общага' })[c] || c)}</button>`).join('');
  }

  function fillParts() {
    const box = document.getElementById('parts');
    const tags = viewer.tagList();
    const mounts = viewer.mountList();
    if (!tags.length && !mounts.length) { box.innerHTML = '<span class="muted small">нет дополнительных частей</span>'; return; }
    box.innerHTML =
      tags.map((t) => `<label class="check-row"><input type="checkbox" data-tag="${esc(t.name)}" ${t.hidden ? '' : 'checked'}> ${esc(t.label || t.name)}</label>`).join('') +
      mounts.map((m) => `<label class="check-row"><input type="checkbox" data-mount="${m.node}" ${m.hidden ? '' : 'checked'}> ${esc(m.name)}</label>`).join('');
    box.onchange = (e) => {
      const el = e.target;
      if (el.dataset.tag) viewer.setTag(el.dataset.tag, !el.checked);
      if (el.dataset.mount) viewer.setMount(Number(el.dataset.mount), !el.checked);
    };
  }

  function fillMorphs() {
    const list = viewer.morphList();
    const sect = document.getElementById('morphs-sect');
    if (!list.length) { sect.hidden = true; return; }
    sect.hidden = false;
    document.getElementById('morphs').innerHTML = list.slice(0, 40).map((m) => `
      <div class="morph-row">
        <div class="mn"><span>${esc(m.name)}</span><span class="muted">${esc(m.mesh)}</span></div>
        <input type="range" min="0" max="1" step="0.01" value="${m.value}" data-key="${m.key}">
      </div>`).join('');
    document.getElementById('morphs').oninput = (e) => {
      if (e.target.dataset.key) viewer.setMorph(e.target.dataset.key, Number(e.target.value));
    };
  }
  document.getElementById('morph-reset')?.addEventListener('click', () => {
    viewer.clearMorphs();
    document.querySelectorAll('#morphs input').forEach((i) => { i.value = '0'; });
  });

  // панель настроек
  const p = viewer.prefs;
  document.getElementById('prefs').innerHTML = `
    <div class="pref-row"><span>Фон</span>
      <select data-p="backdrop">
        ${[['dark', 'Тёмный'], ['light', 'Светлый'], ['blue', 'Синий'], ['red', 'Красный'], ['gradient', 'Градиент']]
          .map(([v, l]) => `<option value="${v}" ${p.backdrop === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select></div>
    <div class="pref-row"><span>Тени</span>
      <select data-p="shadowQuality">
        ${[['off', 'Выкл'], ['low', 'Низкое'], ['med', 'Среднее'], ['high', 'Высокое']]
          .map(([v, l]) => `<option value="${v}" ${p.shadowQuality === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select></div>
    <div class="pref-row"><span>Тень-подложка</span><input type="checkbox" data-p="groundShadow" ${p.groundShadow ? 'checked' : ''}></div>
    <div class="pref-row"><span>Сетка</span><input type="checkbox" data-p="grid" ${p.grid ? 'checked' : ''}></div>
    <div class="pref-row"><span>Сглаживание (MSAA)</span><input type="checkbox" data-p="antialias" ${p.antialias ? 'checked' : ''}></div>
    <div class="pref-row"><span>Масштаб рендера</span>
      <select data-p="renderScale">${[0.5, 0.75, 1].map((v) => `<option value="${v}" ${p.renderScale === v ? 'selected' : ''}>${Math.round(v * 100)}%</option>`).join('')}</select></div>
    <div class="pref-row"><span>Лимит FPS</span>
      <select data-p="frameCap">${[[0, 'Без лимита'], [30, '30'], [60, '60'], [120, '120']].map(([v, l]) => `<option value="${v}" ${p.frameCap === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    <div class="pref-row"><span>Пружинная физика</span><input type="checkbox" data-p="springs" ${p.springs ? 'checked' : ''}></div>
    <div class="pref-row"><span>Поворот модели</span>
      <input type="range" data-p="yaw" min="-180" max="180" step="1" value="${p.yaw}"></div>
    <div class="pref-row"><span>Автозагрузка моделей</span><input type="checkbox" data-p="autoLoad" ${p.autoLoad ? 'checked' : ''}></div>
  `;
  document.getElementById('prefs').onchange = (e) => {
    const key = e.target.dataset.p; if (!key) return;
    let v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (['renderScale', 'frameCap', 'yaw'].includes(key)) v = Number(v);
    viewer.applyPrefs({ [key]: v });
    if (key === 'yaw') viewer._applyYaw();
  };
  document.getElementById('prefs').oninput = (e) => {
    if (e.target.dataset.p === 'yaw') viewer.applyPrefs({ yaw: Number(e.target.value) });
  };

  // элементы управления
  let scrubbing = false;
  const scrub = document.getElementById('scrub');
  scrub.addEventListener('pointerdown', () => { scrubbing = true; });
  scrub.addEventListener('pointerup', () => { scrubbing = false; });
  scrub.addEventListener('input', () => viewer.seek(Number(scrub.value) / 1000));
  document.getElementById('state-sel').addEventListener('change', (e) => viewer.setState(Number(e.target.value)));
  document.getElementById('b-play').addEventListener('click', () => viewer.toggle());
  document.getElementById('t-pause').addEventListener('click', () => viewer.toggle());
  document.getElementById('t-reset').addEventListener('click', () => viewer.resetView());
  document.getElementById('speed').addEventListener('change', (e) => viewer.setSpeed(Number(e.target.value)));
  const updateLoopBtn = () => {
    const b = document.getElementById('b-loop');
    const l = viewer.prefs.loop;
    b.textContent = l === true ? '🔁' : l === false ? '➡️' : '♾️';
    b.title = l === true ? 'Всегда зациклено' : l === false ? 'Без цикла' : 'Авто (по клипу)';
  };
  document.getElementById('b-loop').addEventListener('click', () => {
    const cur = viewer.prefs.loop;
    viewer.setLoop(cur === null ? true : cur === true ? false : null);
    updateLoopBtn();
  });
  updateLoopBtn();

  const onKey = (e) => {
    if (e.code === 'Space' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) {
      e.preventDefault(); viewer.toggle();
    }
  };
  window.addEventListener('keydown', onKey);
  document.getElementById('ctx').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (b) viewer.setContext(b.dataset.c);
  });

  // филмстрип: переключение модели
  let currentTarget = items[0].target;
  rail.addEventListener('click', (e) => {
    const b = e.target.closest('.film-item'); if (!b) return;
    rail.querySelectorAll('.film-item').forEach((x) => x.classList.toggle('active', x === b));
    currentTarget = items[Number(b.dataset.i)].target;
    if (viewer.prefs.autoLoad) viewer.load(currentTarget, { force: true });
    else {
      showOverlay('Модель не загружена', '', {
        act: '<button class="primary" id="go">Загрузить модель</button>',
      });
      document.getElementById('go').addEventListener('click', () => viewer.load(currentTarget, { force: true }));
    }
  });

  // старт
  if (prefs.autoLoad) {
    viewer.load(currentTarget);
  } else {
    // уточним размер модели
    fetch(`/res/models/${currentTarget}/manifest.json`).then((r) => r.json()).then((mf) => {
      const mb = ((mf.modelStoredBytes || 0) / 1048576).toFixed(1);
      showOverlay('Модель не загружена', `≈ ${mb} МБ`, {
        act: '<button class="primary" id="go">Загрузить модель</button>',
      });
      document.getElementById('go').addEventListener('click', () => viewer.load(currentTarget, { force: true }));
    }).catch(() => showOverlay('Модель не загружена', '', {
      act: '<button class="primary" id="go">Загрузить модель</button>',
    }));
  }

  currentCleanup = () => {
    window.removeEventListener('keydown', onKey);
    viewer.dispose();
    document.title = 'Doxaiz — 3D-витрина PGR';
  };
}

// ============================================================
//  Старт
// ============================================================
document.getElementById('globalsearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const q = e.target.value.trim();
    if (q) location.hash = `#/search/${encodeURIComponent(q)}`;
  }
});
navigate();
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
