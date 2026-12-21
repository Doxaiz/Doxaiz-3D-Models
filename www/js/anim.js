// Декодер клипов Huaxu + машина состояний (порт логики оригинального просмотрщика).
// Формат клипов: tracks[].deltas (квантованные дельты, компонент-мейджор) + packing.times.

const PROP_COMPONENTS = { position: 3, quaternion: 4, scale: 3, weights: 1 };

/** Накопление дельты по кадрам: out[frame][comp] (построчно). */
function accumulate(deltas, frameCount, numComp) {
  if (deltas.length !== frameCount * numComp) {
    throw new Error(`Track: ${deltas.length} deltas, ожидалось ${frameCount * numComp}`);
  }
  const out = new Float64Array(deltas.length);
  for (let c = 0; c < numComp; c++) {
    let acc = 0;
    for (let f = 0; f < frameCount; f++) {
      acc += deltas[c * frameCount + f];
      out[f * numComp + c] = acc;
    }
  }
  return out;
}

/** Декватернион: битовая квантовация + восстановление "уроненного" компонента + непрерывность знака. */
function decodeQuaternion(track, frameCount, rotationBits) {
  const dropped = track.dropped ?? [];
  const vals = accumulate(track.deltas, frameCount, 3);
  const scale = Math.SQRT1_2 / (2 ** (rotationBits - 1) - 1);
  const out = new Float32Array(frameCount * 4);
  const q = [0, 0, 0, 0];
  let dropIdx = -1;
  let dropComp = 3; // по умолчанию восстанавливается w
  for (let f = 0; f < frameCount; f++) {
    if (dropped[dropIdx + 1]?.at === f) {
      dropIdx++;
      dropComp = dropped[dropIdx].component;
    }
    let sum = 0;
    let k = 0;
    for (let c = 0; c < 4; c++) {
      if (c !== dropComp) {
        q[c] = vals[f * 3 + k] * scale;
        k++;
        sum += q[c] * q[c];
      }
    }
    q[dropComp] = Math.sqrt(Math.max(0, 1 - sum));
    let dot = 0;
    if (f > 0) {
      for (let c = 0; c < 4; c++) dot += q[c] * out[(f - 1) * 4 + c];
    }
    const sign = dot < 0 ? -1 : 1;
    for (let c = 0; c < 4; c++) out[f * 4 + c] = q[c] * sign;
  }
  return out;
}

/** Позиция/скейл/веса: накопление и деление на 10^valueDigits. */
function decodePlain(track, frameCount, property, valueDigits) {
  const vals = accumulate(track.deltas, frameCount, PROP_COMPONENTS[property]);
  const div = 10 ** valueDigits;
  return Float32Array.from(vals, (v) => v / div);
}

/**
 * Строит THREE.AnimationClip из JSON клипа.
 * @param {object} json  содержимое anim/<Layer>/<Name>.json
 * @param {object} meta  запись manifest.clips (name, duration, ...)
 * @param {Map<number, THREE.Object3D>} nodeMap  gltf-индекс → объект
 * @param {typeof import('three')} THREE
 */
export function buildClip(json, meta, nodeMap, THREE) {
  const packing = json.packing;
  const times = packing ? Float32Array.from(packing.times) : null;
  const tracks = [];
  let missing = 0;
  for (const tr of json.tracks) {
    const node = nodeMap.get(tr.node);
    if (!node) { missing++; continue; }
    const target = `${node.uuid}.${tr.property}`;
    let values;
    let trackTimes = times;
    if (tr.value !== undefined) {
      // Статичный трек (константа на весь клип): three считает
      // ValueSize = values.length / times.length — при values из 1 ключа
      // и times из всех кадров получается дробный stride и вечный цикл
      // в PropertyMixer.saveOriginalState. Даём ровно два ключа.
      if (!times) continue;
      let t0 = times[0];
      let t1 = times[times.length - 1];
      if (!(t1 > t0)) t1 = t0 + 1 / (meta.frameRate || 30);
      trackTimes = Float32Array.from([t0, t1]);
      const comps = tr.value.length;
      const held = new Float32Array(comps * 2);
      held.set(tr.value, 0);
      held.set(tr.value, comps);
      values = held;
    } else {
      if (!times) throw new Error(`Клип ${meta.name}: нет packing для node ${tr.node}`);
      const frameCount = times.length;
      values = tr.property === 'quaternion'
        ? decodeQuaternion(tr, frameCount, packing.rotationBits)
        : decodePlain(tr, frameCount, tr.property, packing.valueDigits);
    }
    if (tr.property === 'quaternion') {
      tracks.push(new THREE.QuaternionKeyframeTrack(target, trackTimes, values));
    } else if (tr.property === 'weights') {
      // морфы: привязка к morphTargetInfluences[i], а не к несуществующему .weights
      const morphTarget = `${node.uuid}.morphTargetInfluences[${tr.target ?? 0}]`;
      tracks.push(new THREE.NumberKeyframeTrack(morphTarget, trackTimes, values));
    } else {
      tracks.push(new THREE.VectorKeyframeTrack(target, trackTimes, values));
    }
  }
  if (missing) console.warn(`Клип ${meta.name}: ${missing} треков на несуществующие ноды`);
  const clip = new THREE.AnimationClip(meta.name, meta.duration, tracks);
  clip.userData = { loop: meta.loop !== false, frameRate: meta.frameRate || 30 };
  return clip;
}

/** Упорядоченные контексты: сначала канонические (fight/menu/show/dorm), потом остальные. */
const CONTEXT_ORDER = ['fight', 'menu', 'show', 'dorm'];
export const CONTEXT_LABELS = {
  fight: 'Бой', menu: 'Меню', show: 'Витрина', dorm: 'Общежитие',
};
export function orderedContexts(manifest) {
  const keys = Object.keys(manifest.contexts || {});
  return [...CONTEXT_ORDER.filter((k) => keys.includes(k)),
          ...keys.filter((k) => !CONTEXT_ORDER.includes(k))];
}
export function contextHasClips(manifest, ctxName) {
  const rows = buildRows(manifest, ctxName);
  return rows.rows.length > 0;
}

/**
 * Таблицы строк состояний для контекста — аналог bx() из оригинала.
 * rows: {label, state, layer, layerIndex, clip, speed, cycleOffset, dud, ownClip}
 */
export function buildRows(manifest, ctxName) {
  const ctx = manifest.contexts?.[ctxName];
  const ctrlById = new Map((manifest.controllers || []).map((c) => [c.id, c]));
  const rows = [];
  const layers = [];
  const pushState = (s) => {
    const clipMeta = manifest.clips[s.clip];
    const clipName = clipMeta ? clipMeta.name : String(s.clip);
    rows.push({ ...s, row: rows.length, ownClip: clipName === s.state,
                dud: /^Stand\d$/.test(clipName) && s.state !== clipName });
    return rows.length - 1;
  };
  const baseChain = ctx ? [ctx.base, ...(ctx.levels ?? [])].filter((x) => x !== null && x !== undefined) : [];
  for (const ctrlId of baseChain) {
    const ctrl = ctrlById.get(ctrlId);
    if (!ctrl) continue;
    ctrl.layers.forEach((layer, li) => {
      const layerKey = layers.length;
      layers.push({ key: layerKey, controller: ctrlId, index: li, layer });
      for (const [stateName, st] of Object.entries(layer.states || {})) {
        pushState({ label: `${layer.name}/${stateName}`, state: stateName,
                    layer: layerKey, layerIndex: li, clip: st.clip,
                    speed: st.speed ?? 1, cycleOffset: st.cycleOffset ?? 0,
                    mask: !!layer.mask });
      }
    });
  }
  const findRow = (ref) => {
    if (!ref) return null;
    if ('clip' in ref) {
      let idx = rows.findIndex((r) => r.layer === null && r.clip === ref.clip);
      if (idx !== -1) return idx;
      const clipMeta = manifest.clips[ref.clip];
      const name = clipMeta ? clipMeta.name : String(ref.clip);
      return pushState({ label: name, state: name, layer: null, layerIndex: null,
                         clip: ref.clip, speed: 1, cycleOffset: 0, mask: false });
    }
    const lay = layers.find((l) => l.controller === ref.controller && l.index === ref.layer);
    if (!lay) return null;
    const idx = rows.findIndex((r) => r.layer === lay.key && r.state === ref.state);
    return idx === -1 ? null : idx;
  };
  return {
    rows, layers,
    arrival: findRow(ctx?.entry ?? null),
    idle: findRow(ctx?.idle ?? null),
    transitions: ctx?.transitions ?? null,
    hiddenNodes: ctx?.hiddenNodes ?? [],
    mounts: ctx?.mounts ?? [],
    partNpcs: ctx?.partNpcs ?? [],
    rotation: ctx?.rotation ?? null,
  };
}

/** Длительность кроссфейда из таблицы transitions (аналог wx()). */
export function transitionTime(tables, layerKey, fromState, toState) {
  if (!tables) return 0.15;
  const def = tables.default ?? 0.15;
  const byLayer = tables.layers?.[layerKey];
  if (!byLayer) return def;
  const from = byLayer[fromState] ?? byLayer['*'];
  if (from && from[toState] !== undefined) return from[toState];
  if (byLayer['*'] && byLayer['*'][toState] !== undefined) return byLayer['*'][toState];
  return def;
}

/**
 * Проигрыватель состояний поверх THREE.AnimationMixer.
 * single-слойный (BaseLayer) — маски/оверлеи не используются.
 */
export class StatePlayer {
  constructor(mixer, manifest, ctxName, clipLoader) {
    this.mixer = mixer;
    this.manifest = manifest;
    this.clipLoader = clipLoader; // (clipIndex) => Promise<AnimationClip>
    this.table = buildRows(manifest, ctxName);
    this.current = null;      // текущая row
    this.action = null;
    this.speed = 1;
    this.loopOverride = null; // null = авто (по клипу)
    this.paused = false;
    this._pending = null;
    this.onStateChange = null;
    this.onNonLoopEnd = null;
    this._clipCache = new Map();
  }

  row(i) { return this.table.rows[i]; }

  async _clipFor(rowIndex) {
    const row = this.table.rows[rowIndex];
    if (!row) return null;
    if (this._clipCache.has(row.clip)) return this._clipCache.get(row.clip);
    const clip = await this.clipLoader(row.clip);
    this._clipCache.set(row.clip, clip);
    return clip;
  }

  _shouldLoop(row) {
    if (this.loopOverride !== null) return this.loopOverride;
    const meta = this.manifest.clips[row.clip];
    return meta ? meta.loop !== false : true;
  }

  async play(rowIndex, { fade = null, immediate = false } = {}) {
    if (rowIndex == null) return;
    const row = this.table.rows[rowIndex];
    if (!row) return;
    const token = ++this._pending;
    let clip;
    try {
      clip = await this._clipFor(rowIndex);
    } catch (e) {
      console.warn('Не удалось загрузить клип', e);
      return;
    }
    if (token !== this._pending) return; // уже выбрали другое состояние

    const prev = this.action;
    const action = this.mixer.clipAction(clip);
    const looping = this._shouldLoop(row);
    action.reset();
    action.setLoop(looping ? THREE_LoopRepeat : THREE_LoopOnce, Infinity);
    action.clampWhenFinished = !looping;
    action.timeScale = this.paused ? 0 : this.speed * (row.speed ?? 1);
    action.time = row.cycleOffset ? row.cycleOffset * clip.duration : 0;

    const fromState = this.current?.state;
    const dur = immediate ? 0
      : (fade !== null ? fade
        : transitionTime(this.table.transitions, row.layer ?? 0, fromState ?? row.state, row.state));
    if (prev && prev !== action && dur > 0) {
      action.play();
      prev.crossFadeTo(action, dur, false);
      setTimeout(() => { if (prev !== this.action) prev.stop(); }, dur * 1000 + 50);
    } else {
      if (prev && prev !== action) prev.stop();
      action.play();
    }
    this.action = action;
    this.current = row;
    this.onStateChange?.(row);
  }

  pause() {
    this.paused = true;
    if (this.action) this.action.timeScale = 0;
  }

  resume() {
    this.paused = false;
    if (this.action && this.current) this.action.timeScale = this.speed * (this.current.speed ?? 1);
  }

  setSpeed(s) {
    this.speed = s;
    if (this.action && this.current && !this.paused) {
      this.action.timeScale = s * (this.current.speed ?? 1);
    }
  }

  setLoop(loop) {
    this.loopOverride = loop;
    // применить немедленно к текущему действию
    if (this.action && this.current) {
      const looping = this._shouldLoop(this.current);
      this.action.setLoop(looping ? THREE_LoopRepeat : THREE_LoopOnce, Infinity);
      this.action.clampWhenFinished = !looping;
      if (!looping && this.action.time >= this.action.getClip().duration - 1e-3) {
        this.action.reset();
        this.action.play();
        this.action.timeScale = this.paused ? 0 : this.speed * (this.current.speed ?? 1);
      }
    }
  }

  /** Вызывается каждый кадр после mixer.update — следим за окончанием нецикличных клипов. */
  tick() {
    if (!this.action || !this.current || this.paused) return;
    const looping = this._shouldLoop(this.current);
    if (!looping && this.action.time >= this.action.getClip().duration - 1e-3) {
      const cb = this.onNonLoopEnd;
      const idle = this.table.idle;
      this.current = null; // action оставляем — его погасит кроссфейд на idle
      if (cb) cb();
      else if (idle != null) this.play(idle, { fade: 0.25 });
    }
  }

  /** Позиция для скраббера [0..1]. */
  progress() {
    if (!this.action) return 0;
    const d = this.action.getClip().duration || 1;
    return Math.min(1, Math.max(0, this.action.time / d));
  }

  seek(frac) {
    if (!this.action) return;
    const d = this.action.getClip().duration || 0;
    this.action.time = Math.min(d, Math.max(0, frac * d));
    this.mixer.update(0);
  }

  dispose() {
    this._pending = (this._pending ?? 0) + 1;
    if (this.action) this.action.stop();
    this._clipCache.clear();
  }
}

// Константы THREE (импорт лениво, чтобы не тянуть three в тесты)
import * as THREE_NS from 'three';
const THREE_LoopRepeat = THREE_NS.LoopRepeat;
const THREE_LoopOnce = THREE_NS.LoopOnce;
