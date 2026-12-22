// 3D-просмотрщик моделей Huaxu: GLB + кастомные клипы анимации + пружинная физика.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  buildClip, StatePlayer, orderedContexts, contextHasClips, CONTEXT_LABELS,
} from './anim.js';
import { SpringSystem } from './springs.js';

const PREFS_KEY = 'huaxuViewerPrefs';
const memStore = {};
const store = {
  get(k) {
    try { return window.localStorage.getItem(k); } catch { return memStore[k] ?? null; }
  },
  set(k, v) {
    try { window.localStorage.setItem(k, v); } catch { memStore[k] = v; }
  },
};

export const DEFAULT_PREFS = {
  backdrop: 'dark',       // dark | light | blue | red | gradient
  grid: false,
  groundShadow: true,
  shadowQuality: 'med',   // off | low | med | high
  antialias: true,
  renderScale: 1,
  frameCap: 60,           // 0 = без лимита
  autoLoad: true,
  springs: true,
  yaw: 0,                 // градусы
  speed: 1,
  loop: null,             // null = авто
};

export function loadPrefs() {
  try {
    const raw = store.get(PREFS_KEY);
    return raw ? { ...DEFAULT_PREFS, ...JSON.parse(raw) } : { ...DEFAULT_PREFS };
  } catch { return { ...DEFAULT_PREFS }; }
}
export function savePrefs(p) {
  try { store.set(PREFS_KEY, JSON.stringify(p)); } catch { /* noop */ }
}

const BACKDROPS = {
  dark: 0x0d0f13,
  light: 0xb9bec9,
  blue: 0x0a1a2e,
  red: 0x240d10,
  gradient: null,
};

const CONTEXT_TITLES = {
  fight: 'Бой', menu: 'Меню', show: 'Витрина', dorm: 'Общежитие',
};

function prettyContext(name) {
  return CONTEXT_TITLES[name] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

/** Имя состояния как в оригинале (Nm). */
const AM_LABELS = {
  '': 'Default', tx: 'Chibi', txpu: 'Chibi (PU)', mz: 'Moe War', dw: 'RPG Maker',
  gm: 'Golden Miner', planet: 'Planet Running', pbr: 'PBR', pbr2: 'PBR 2',
  fk: 'Block Puzzle', mg: 'Maze', weaponchess: 'Weapon Chess', samecolor: 'Same Color',
};
export function prettyState(label, targetName) {
  // label вида "BaseLayer/StateName"
  const slash = label.lastIndexOf('/');
  const state = slash >= 0 ? label.slice(slash + 1) : label;
  const layer = slash >= 0 ? label.slice(0, slash) : '';
  let name = state;
  const t = (targetName || '').toLowerCase();
  if (t && name.toLowerCase().startsWith(t)) name = name.slice(t.length);
  const ui = name.match(/^ui(\d*)$/);
  if (ui) name = `Menu ${ui[1] || 1}`;
  else if (AM_LABELS[name]) name = AM_LABELS[name];
  else name = name.charAt(0).toUpperCase() + name.slice(1);
  return { name, layer };
}

async function fetchBuffer(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} для ${url}`);
  const total = Number(res.headers.get('Content-Length')) || 0;
  if (!res.body) {
    const buf = await res.arrayBuffer();
    onProgress?.(buf.byteLength, buf.byteLength);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.(loaded, total || loaded);
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out.buffer;
}

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} для ${url}`);
  return res.json();
}

export class ModelViewer {
  /**
   * @param {HTMLElement} container
   * @param {(ev:{type:string,...args:any[]})=>void} emit события в UI
   */
  constructor(container, emit = () => {}) {
    this.container = container;
    this.emit = emit;
    this.prefs = loadPrefs();
    this.disposed = false;
    this.loaded = false;
    this.loading = false;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'mv-canvas';
    container.appendChild(this.canvas);

    this._initRenderer();
    this._initScene();

    this.clockPrev = performance.now();
    this._raf = 0;
    this._lastFrame = 0;
    this._morphOverrides = new Map(); // mesh.uuid+idx -> value
    this._userHiddenTags = new Set();
    this._ctxHiddenNames = [];   // скрытые контекстом записи (имена тегов и '#N')
    this._ctxParts = null;       // список частей текущего контекста (qp)
    this._mountHiddenIdx = new Set(); // скрытые монтирования (номера нод)
    this.gltfJson = null;
    this._loop = this._loop.bind(this);
    this._raf = requestAnimationFrame(this._loop);

    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(container);
    this.resize();
  }

  _initRenderer() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: this.prefs.antialias,
      alpha: true, // фон-градиент задаётся через setClearAlpha
      powerPreference: 'high-performance',
    });
    this.renderer.shadowMap.enabled = this.prefs.shadowQuality !== 'off';
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this._applyRenderScale();
  }

  _applyRenderScale() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * (this.prefs.renderScale || 1);
    this.renderer.setPixelRatio(Math.max(0.5, dpr));
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BACKDROPS.dark ?? 0x0d0f13);

    this.camera = new THREE.PerspectiveCamera(30, 1, 0.01, 200);
    this.camera.position.set(0, 1.4, 4);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 0.05;
    this.controls.maxDistance = 60;

    // окружение (PBR-освещение)
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.envTex;
    pmrem.dispose();

    this.hemi = new THREE.HemisphereLight(0xdfe8ff, 0x30343c, 0.55);
    this.scene.add(this.hemi);

    this.dir = new THREE.DirectionalLight(0xffffff, 2.1);
    this.dir.castShadow = true;
    this.dir.shadow.mapSize.set(1024, 1024);
    this.dir.shadow.camera.near = 0.1;
    this.dir.shadow.camera.far = 30;
    this.dir.shadow.bias = -0.0004;
    this.dir.shadow.normalBias = 0.025; // полосы shadow-acne на скинах
    this.scene.add(this.dir);
    this.scene.add(this.dir.target);

    // подложка-приёмник теней
    this.ground = new THREE.Mesh(
      new THREE.CircleGeometry(3, 64),
      new THREE.ShadowMaterial({ opacity: 0.42 }),
    );
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);

    this.grid = new THREE.GridHelper(6, 24, 0x3a4150, 0x232833);
    this.grid.visible = false;
    this.scene.add(this.grid);

    this.modelRoot = new THREE.Group();
    this.scene.add(this.modelRoot);

    this._applyBackdrop();
    this._applyShadowQuality();
  }

  // ---------- настройки ----------
  applyPrefs(patch) {
    const prev = { ...this.prefs };
    this.prefs = { ...this.prefs, ...patch };
    savePrefs(this.prefs);

    if (patch.backdrop !== undefined && patch.backdrop !== prev.backdrop) this._applyBackdrop();
    if (patch.shadowQuality !== undefined && patch.shadowQuality !== prev.shadowQuality) {
      this._applyShadowQuality();
      this._applyGround();
    }
    if (patch.groundShadow !== undefined) this._applyGround();
    if (patch.grid !== undefined) this.grid.visible = !!this.prefs.grid;
    if (patch.antialias !== undefined && patch.antialias !== prev.antialias) this._recreateRenderer();
    if (patch.renderScale !== undefined && patch.renderScale !== prev.renderScale) this._applyRenderScale();
    if (patch.springs !== undefined && this.springSystem) {
      this.springSystem.enabled = !!this.prefs.springs;
      if (!this.prefs.springs) this.springSystem.restoreBind();
    }
    if (patch.yaw !== undefined && patch.yaw !== prev.yaw) this._applyYaw();
    this.emit({ type: 'prefs', prefs: this.prefs });
  }

  _applyBackdrop() {
    const b = this.prefs.backdrop;
    if (b === 'gradient') {
      this.scene.background = null;
      this.renderer.setClearAlpha(0);
      this.container.classList.add('bg-gradient');
    } else {
      this.container.classList.remove('bg-gradient');
      this.scene.background = new THREE.Color(BACKDROPS[b] ?? 0x0d0f13);
      this.renderer.setClearAlpha(1);
    }
  }

  _applyShadowQuality() {
    const q = this.prefs.shadowQuality;
    const size = q === 'off' ? 0 : q === 'low' ? 512 : q === 'med' ? 1024 : 2048;
    this.renderer.shadowMap.enabled = size > 0;
    this.dir.castShadow = size > 0;
    if (size > 0) {
      this.dir.shadow.mapSize.set(size, size);
      if (this.dir.shadow.map) { this.dir.shadow.map.dispose(); this.dir.shadow.map = null; }
    }
    this._applyGround();
  }

  _applyGround() {
    this.ground.visible = this.prefs.groundShadow && this.prefs.shadowQuality !== 'off';
    if (this.grid) this.grid.visible = !!this.prefs.grid;
  }

  _applyYaw() {
    const yaw = (this.prefs.yaw || 0) * Math.PI / 180;
    const ctxQ = this._contextQuat ?? new THREE.Quaternion();
    this.modelRoot.quaternion.copy(ctxQ).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw));
  }

  _recreateRenderer() {
    const old = this.renderer;
    const parents = this.canvas.parentNode;
    // новый canvas
    const nc = document.createElement('canvas');
    nc.className = 'mv-canvas';
    parents.replaceChild(nc, this.canvas);
    this.canvas = nc;
    this._initRenderer();
    this._applyBackdrop();
    this._applyShadowQuality();
    this.resize();
    old.dispose();
  }

  // ---------- загрузка ----------
  async load(target, { force = false } = {}) {
    if (this.loading) return;
    if (this.loaded && this.target === target && !force) return;
    this.loading = true;
    this.emit({ type: 'progress', stage: 'manifest', loaded: 0, total: 1, target });
    try {
      this._teardownModel();
      this.target = target;
      const manifestUrl = `/res/models/${target}/manifest.json`;
      const manifest = await fetchJSON(manifestUrl);
      this.manifest = manifest;
      if (!manifest.model) throw new Error('У модели нет файла');

      const modelUrl = `/res/models/${target}/${manifest.model}`;
      this.downloadUrl = modelUrl;
      this.emit({ type: 'progress', stage: 'model', loaded: 0, total: 1, target });
      const buf = await fetchBuffer(modelUrl, (loaded, total) =>
        this.emit({ type: 'progress', stage: 'model', loaded, total, target }));
      this.emit({ type: 'progress', stage: 'parse', loaded: 1, total: 1, target });

      const gltf = await new GLTFLoader().parseAsync(buf, '');
      this.gltf = gltf;
      this.gltfJson = gltf.json || null;
      this.scene3 = gltf.scene;

      // карта gltf-индекс → объект
      this.nodeMap = new Map();
      gltf.scene.traverse((o) => {
        const idx = gltf.parser.associations.get(o)?.nodes;
        if (idx !== undefined) this.nodeMap.set(idx, o);
      });

      // метаданные из scene extras
      const json = gltf.parser.json;
      const extras = json.scenes?.[json.scene ?? 0]?.extras ?? {};
      this.extras = {
        objectTags: extras.objectTags ?? [],
        springBones: extras.springBones ?? null,
        alternates: extras.alternates ?? {},
        anchors: extras.anchors ?? {},
        selfShadow: extras.selfShadow ?? null,
      };

      this.modelRoot.add(gltf.scene);
      gltf.scene.updateMatrixWorld(true);

      // тени: кастят всё, кроме нод с extras.castsShadow === false
      const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
      gltf.scene.traverse((o) => {
        if (o.isMesh || o.isSkinnedMesh) {
          o.castShadow = true;
          o.receiveShadow = false;
          // скиннинг ломает границы бокса → меш исчезал/мигал при анимации
          if (o.isSkinnedMesh) o.frustumCulled = false;
        }
        // резкость текстур под любым углом (иначе мерцание/«артефакты»)
        const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
        for (const m of mats) {
          if (!m) continue;
          for (const v of Object.values(m)) {
            if (v && v.isTexture && v.anisotropy !== maxAniso) {
              v.anisotropy = maxAniso;
              v.needsUpdate = true;
            }
          }
        }
      });
      json.nodes?.forEach((n, i) => {
        if (n.extras?.castsShadow === false) {
          const obj = this.nodeMap.get(i);
          obj?.traverse((c) => { if (c.isMesh) c.castShadow = false; });
        }
      });

      this.springSystem = new SpringSystem(this.nodeMap, this.extras.springBones);
      this.springSystem.enabled = !!this.prefs.springs;

      this.mixer = new THREE.AnimationMixer(gltf.scene);
      this._clipCache = new Map();
      this.player = new StatePlayer(this.mixer, manifest, null, (i) => this._loadClip(i));

      // контексты
      const all = orderedContexts(manifest);
      this.contexts = all.filter((c) => contextHasClips(manifest, c));
      if (!this.contexts.length) this.contexts = all.length ? all : ['fight'];
      let start = this.target.startsWith('weaponprefab/') && this.contexts.includes('show')
        ? 'show'
        : (['fight', manifest.defaultContext].find((c) => c && this.contexts.includes(c))
          ?? this.contexts[0] ?? 'fight');
      this.setContext(start, { silent: true });

      this._applyYaw();
      this._frameModel();
      this._applyGround();

      this.loaded = true;
      this.loading = false;
      this.emit({ type: 'ready', target, player: this });
      // префетч стартовых клипов
      const t = this.player.table;
      if (t.arrival != null) this._loadClip(t.rows[t.arrival].clip).catch(() => {});
      if (t.idle != null) this._loadClip(t.rows[t.idle].clip).catch(() => {});
    } catch (e) {
      this.loading = false;
      this.loaded = false;
      console.error(e);
      this.emit({ type: 'error', message: String(e.message || e), target });
    }
  }

  async _loadClip(i) {
    if (this._clipCache.has(i)) return this._clipCache.get(i);
    const meta = this.manifest.clips[i];
    if (!meta) throw new Error(`Нет клипа ${i}`);
    const url = `/res/models/${this.target}/${meta.file}`;
    const json = await fetchJSON(url);
    const clip = buildClip(json, meta, this.nodeMap, THREE);
    this._clipCache.set(i, clip);
    return clip;
  }

  // ---------- контекст / состояния ----------
  setContext(name, { silent = false } = {}) {
    if (!this.manifest) return;
    if (!this.manifest.contexts[name]) return;
    this.context = name;
    // пересобрать таблицу состояний под контекст
    if (this.player) {
      const old = this.player;
      old.dispose();
      this.player = new StatePlayer(this.mixer, this.manifest, name, (i) => this._loadClip(i));
      this.player.speed = this.prefs.speed;
      if (this.prefs.loop !== null) this.player.setLoop(this.prefs.loop);
    }

    // скрытые ноды контекста — семантика оригинала qp():
    // hiddenNodes (номера нод) → поддеревья; guard «скрывается всё → скрываем ничего»;
    // список частей — Kp() (без ModelCase, без тегов без мешей, дедуп по подписи мешей)
    {
      const nums = this.manifest.contexts?.[name]?.hiddenNodes ?? [];
      const res = this._qp(nums);
      this._ctxHiddenNames = res.hidden;
      this._ctxParts = res.parts;
    }
    // поворот контекста (например, витрина оружия)
    const rot = this.manifest.contexts[name]?.rotation ?? null;
    this._contextQuat = rot ? new THREE.Quaternion().fromArray(rot) : new THREE.Quaternion();
    this._applyYaw();
    this._applyVisibility();

    // витрина: медленное вращение
    const isWeaponShow = this.target?.startsWith('weaponprefab/') && name === 'show';
    this.controls.autoRotate = isWeaponShow;
    this.controls.autoRotateSpeed = 2;

    if (!silent) {
      this.emit({ type: 'context', context: name, contexts: this.contexts, pretty: prettyContext(name) });
      if (this.player && this.player.table.idle != null) {
        this.player.play(this.player.table.arrival ?? this.player.table.idle, { immediate: true });
      } else if (this.player) {
        // оружие без анимаций — статичная поза
        this.mixer.stopAllAction();
      }
    } else if (this.player && this.player.table.idle != null) {
      this.player.play(this.player.table.idle, { immediate: true });
    }
    this.emit({ type: 'states', states: this.stateList(), context: name });
  }

  stateList() {
    if (!this.player) return [];
    const targetName = (this.manifest?.target || '').toLowerCase().replace(/md\d+$/, '');
    return this.player.table.rows.map((r, i) => {
      const p = prettyState(r.label, targetName);
      return {
        index: i, state: r.state, clip: r.clip,
        name: p.name, layer: p.layer, mask: !!r.mask,
        dud: r.dud, loop: this.manifest.clips[r.clip]?.loop !== false,
      };
    }).filter((s) => !s.mask); // маскирующие слои не показываем
  }

  /** Текущее время и длительность клипа (для таймкода). */
  timeInfo() {
    const a = this.player?.action;
    if (!a) return { t: 0, d: 0 };
    return { t: a.time, d: a.getClip().duration || 0 };
  }

  async setState(index, opts) {
    if (!this.player) return;
    await this.player.play(index, opts);
    this.emit({ type: 'state', row: this.player.current });
  }

  play() { this.player?.resume(); this.emit({ type: 'transport', paused: false }); }
  pause() { this.player?.pause(); this.emit({ type: 'transport', paused: true }); }
  toggle() { this.player?.paused ? this.play() : this.pause(); }
  setSpeed(s) {
    this.prefs.speed = s; savePrefs(this.prefs);
    this.player?.setSpeed(s);
    this.emit({ type: 'transport', speed: s });
  }
  setLoop(l) {
    this.prefs.loop = l; savePrefs(this.prefs);
    this.player?.setLoop(l);
    this.emit({ type: 'transport', loop: l });
  }
  seek(frac) { this.player?.seek(frac); }
  progress() { return this.player?.progress() ?? 0; }

  // ---------- части / морфы ----------
  tagList() {
    const parts = this._ctxParts ?? this._qp([]).parts;
    return parts.map((name) => ({
      name,
      label: (typeof name === 'string' && name.startsWith('#'))
        ? (this.gltfJson?.nodes?.[Number(name.slice(1))]?.name ?? name)
        : name,
      hidden: this._userHiddenTags.has(name),
    }));
  }

  setTag(name, hidden) {
    if (hidden) this._userHiddenTags.add(name);
    else this._userHiddenTags.delete(name);
    this._applyVisibility();
  }

  mountList() {
    return (this.player?.table.mounts ?? []).map((m) => ({
      name: m.name, node: m.node,
      hidden: this._mountHiddenIdx.has(m.node),
    }));
  }

  setMount(nodeIdx, hidden) {
    if (hidden) this._mountHiddenIdx.add(nodeIdx);
    else this._mountHiddenIdx.delete(nodeIdx);
    this._applyVisibility();
  }

  _applyVisibility() {
    if (!this.nodeMap) return;
    const hiddenIdx = new Set();
    for (const entry of this._ctxHiddenNames) {
      for (const i of this._entryNodeSet(entry)) hiddenIdx.add(i);
    }
    for (const entry of this._userHiddenTags) {
      for (const i of this._entryNodeSet(entry)) hiddenIdx.add(i);
    }
    for (const idx of this._mountHiddenIdx) {
      for (const i of this._entryNodeSet(`#${idx}`)) hiddenIdx.add(i);
    }
    for (const [i, obj] of this.nodeMap) {
      obj.visible = !hiddenIdx.has(i);
    }
  }

  // ---------- семантика оригинала (qp/Kp/Wp/Vp/Up) ----------
  /** Vp: '#N' → индекс ноды; имя тега → его ноды (последнее совпадение). */
  _tagNodes(entry) {
    if (typeof entry === 'string' && entry.startsWith('#')) {
      const n = Number(entry.slice(1));
      return Number.isInteger(n) ? [n] : [];
    }
    const tags = this.extras?.objectTags ?? [];
    for (let i = tags.length - 1; i >= 0; i--) {
      if (tags[i].name === entry) return tags[i].nodes ?? [];
    }
    return [];
  }

  /** Up: поддерево нод (по gltf.json children). */
  _subtree(idx, out = new Set()) {
    const jn = this.gltfJson?.nodes ?? [];
    const walk = (i) => {
      if (out.has(i)) return;
      out.add(i);
      for (const c of (jn[i]?.children ?? [])) walk(c);
    };
    walk(idx);
    return out;
  }

  _entryNodeSet(entry) {
    const out = new Set();
    for (const i of this._tagNodes(entry)) this._subtree(i, out);
    return out;
  }

  /** Mesh-ноды записи (тега или '#N'). */
  _meshNodesOf(entry) {
    const jn = this.gltfJson?.nodes ?? [];
    return [...this._entryNodeSet(entry)].filter((i) => jn[i]?.mesh !== undefined);
  }

  /** Kp: список частей — без ModelCase, без тегов без мешей, дедуп по подписи mesh-нод. */
  _kpParts() {
    const jn = this.gltfJson?.nodes ?? [];
    const tags = this.extras?.objectTags ?? [];
    const names = [...new Set(tags.map((t) => t.name))].filter((n) => n !== 'ModelCase');
    const bySig = new Map();
    for (const name of names) {
      const all = [...this._entryNodeSet(name)];
      const meshes = all.filter((i) => jn[i]?.mesh !== undefined);
      if (!meshes.length) continue;
      const key = meshes.slice().sort((a, b) => a - b).join(',');
      const cur = bySig.get(key);
      if (!cur || all.length < cur.size) bySig.set(key, { name, size: all.length });
    }
    const chosen = new Set([...bySig.values()].map((v) => v.name));
    return names.filter((n) => chosen.has(n));
  }

  /** qp(context.hiddenNodes) → {parts, hidden} (1-в-1 с оригиналом). */
  _qp(hiddenNums) {
    const jn = this.gltfJson?.nodes ?? [];
    const r = new Set();
    for (const n of hiddenNums ?? []) {
      for (const i of this._entryNodeSet(`#${n}`)) r.add(i);
    }
    const parts = this._kpParts();
    if (jn.every((nd, i) => nd.mesh === undefined || r.has(i))) {
      return { parts, hidden: [] }; // guard: скрывается вся модель → ничего не скрываем
    }
    const a = [];
    const covered = new Set();
    const sorted = parts.slice().sort((x, y) => this._meshNodesOf(y).length - this._meshNodesOf(x).length);
    for (const tag of sorted) {
      const ms = this._meshNodesOf(tag);
      if (!ms.length) continue;
      if (!ms.every((i) => r.has(i))) continue;
      if (ms.every((i) => covered.has(i))) continue;
      a.push(tag);
      for (const i of ms) covered.add(i);
    }
    const uniq = [...new Set(hiddenNums ?? [])].map((n) => `#${n}`);
    const s = uniq.filter((entry) => {
      const ms = this._meshNodesOf(entry);
      return !ms.length || !ms.every((i) => covered.has(i));
    });
    const c = s.filter((entry) => this._meshNodesOf(entry).length);
    return { parts: [...parts, ...c], hidden: [...a, ...s] };
  }

  morphList() {
    const out = [];
    if (!this.gltf) return out;
    const seen = new Set();
    this.gltf.scene.traverse((m) => {
      if (!m.isMesh || !m.morphTargetInfluences || !m.morphTargetDictionary) return;
      if (seen.has(m.uuid)) return;
      seen.add(m.uuid);
      for (const [name, idx] of Object.entries(m.morphTargetDictionary)) {
        out.push({
          key: `${m.uuid}:${idx}`,
          mesh: m.name || 'mesh',
          name,
          value: m.morphTargetInfluences[idx] ?? 0,
        });
      }
    });
    return out;
  }

  setMorph(key, value) {
    const [uuid, idxS] = key.split(':');
    const idx = Number(idxS);
    if (!this.gltf) return;
    this.gltf.scene.traverse((m) => {
      if (m.uuid === uuid && m.morphTargetInfluences) {
        m.morphTargetInfluences[idx] = value;
        this._morphOverrides.set(key, { mesh: m, idx, value });
      }
    });
  }

  clearMorphs() {
    for (const { mesh, idx } of this._morphOverrides.values()) {
      if (mesh.morphTargetInfluences) mesh.morphTargetInfluences[idx] = 0;
    }
    this._morphOverrides.clear();
  }

  _applyMorphOverrides() {
    if (!this._morphOverrides.size) return;
    for (const { mesh, idx, value } of this._morphOverrides.values()) {
      if (mesh.morphTargetInfluences) mesh.morphTargetInfluences[idx] = value;
    }
  }

  // ---------- кадр ----------
  resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  _frameModel() {
    if (!this.gltf) return;
    this.gltf.scene.updateMatrixWorld(true);
    this.gltf.scene.traverse((o) => { if (o.isSkinnedMesh && o.skeleton) o.skeleton.update(); });
    const box = new THREE.Box3().setFromObject(this.gltf.scene);
    if (!isFinite(box.min.x)) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 0.1);
    const fov = this.camera.fov * Math.PI / 180;
    const dist = (maxDim / 2) / Math.tan(fov / 2) * 1.35;
    this.controls.target.copy(center);
    const dir = new THREE.Vector3(0.35, 0.25, 1).normalize();
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.camera.near = Math.max(dist / 100, 0.01);
    this.camera.far = dist * 20 + 50;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    // подложка и свет — по низу модели
    const y = box.min.y - 0.002;
    this.ground.position.y = y;
    this.grid.position.y = y;
    const r = Math.max(size.x, size.z, 0.5) * 2.2;
    this.dir.shadow.camera.left = -r;
    this.dir.shadow.camera.right = r;
    this.dir.shadow.camera.top = r;
    this.dir.shadow.camera.bottom = -r;
    this.dir.shadow.camera.updateProjectionMatrix();
    // normalBias пропорционален размеру модели — без этого большие модели
    // получают полосы shadow-acne, а мелкие — паразитный «парящий» контур
    this.dir.shadow.normalBias = Math.min(0.12, Math.max(0.02, maxDim * 0.02));
    this._lightPitch = (this.extras?.selfShadow?.pitch ?? 35) * Math.PI / 180;
    this._placeLight(center, maxDim);
  }

  _placeLight(center, maxDim) {
    const pitch = this._lightPitch ?? 0.6;
    const yaw = -0.7;
    const d = maxDim * 2.5 + 1;
    this.dir.position.set(
      center.x + Math.sin(yaw) * Math.cos(pitch) * d,
      center.y + Math.sin(pitch) * d,
      center.z + Math.cos(yaw) * Math.cos(pitch) * d,
    );
    this.dir.target.position.copy(center);
    this.dir.target.updateMatrixWorld();
  }

  resetView() { this._frameModel(); }

  _loop(now) {
    if (this.disposed) return;
    this._raf = requestAnimationFrame(this._loop);
    const cap = this.prefs.frameCap || 0;
    if (cap > 0 && now - this._lastFrame < 1000 / cap - 1) return;
    this._lastFrame = now;

    let dt = (now - this.clockPrev) / 1000;
    this.clockPrev = now;
    if (dt > 0.05) dt = 0.05;
    if (dt < 0) dt = 0;

    this.frames = (this.frames || 0) + 1;
    if (this.loaded && this.mixer) {
      if (this.springSystem && this.prefs.springs) this.springSystem.restoreBind();
      this.mixer.update(dt);
      this._applyMorphOverrides();
      this.gltf.scene.updateMatrixWorld(true);
      if (this.springSystem && this.prefs.springs) this.springSystem.step(dt);
      this.player?.tick();
      this.emit({ type: 'tick', progress: this.progress() });
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  _teardownModel() {
    if (this.player) this.player.dispose();
    if (this.mixer) this.mixer.stopAllAction();
    if (this.springSystem) this.springSystem.dispose();
    if (this.gltf) {
      this.gltf.scene.traverse((o) => {
        if (o.isMesh) {
          o.geometry?.dispose();
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (const m of mats) {
            if (!m) continue;
            for (const v of Object.values(m)) {
              if (v && v.isTexture) v.dispose();
            }
            m.dispose();
          }
        }
      });
      this.modelRoot.remove(this.gltf.scene);
    }
    this.mixer = null;
    this.player = null;
    this.springSystem = null;
    this.gltf = null;
    this.nodeMap = null;
    this.manifest = null;
    this.extras = null;
    this._clipCache = null;
    this._morphOverrides.clear();
    this._userHiddenTags.clear();
    this._ctxHiddenNames = [];
    this._ctxParts = null;
    this._mountHiddenIdx.clear();
    this.gltfJson = null;
    this.loaded = false;
    this.target = null;
    this._contextQuat = new THREE.Quaternion();
    this.controls.autoRotate = false;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this._raf);
    this._ro?.disconnect();
    this._teardownModel();
    this.controls.dispose();
    this.renderer.dispose();
    this.canvas.remove();
  }
}

export { prettyContext, CONTEXT_LABELS };
