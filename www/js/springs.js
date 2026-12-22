// Пружинные кости (волосы, юбки, ленты) — порт физики оригинального просмотрщика Huaxu.
// Конфигурация берётся из scenes[...].extras.springBones {presets, chains, colliders}.
import * as THREE from 'three';

const V3 = THREE.Vector3;
const Q = THREE.Quaternion;
const M4 = THREE.Matrix4;

const Sv = 60, Cv = 2, Fv = 1e-6, Iv = 0.5, Lv = 2, Rv = 1e-5, Tl = 1e5;

const clamp01 = (x) => Math.min(1, Math.max(0, x));

/** Кривая-сплайн: точки [x, y, tangentIn?, tangentOut?] (как в манифестах). */
function evalCurve(points, t) {
  if (!points || !points.length) return 0;
  const first = points[0];
  if (t <= first[0]) return first[1];
  const last = points[points.length - 1];
  if (t >= last[0]) return last[1];
  let i = 1;
  while (points[i][0] < t) i++;
  const [a, o, , s] = points[i - 1];
  const [c, l, u] = points[i];
  const d = c - a;
  if (d <= 0) return l;
  if (Math.abs(s ?? 0) >= Tl || Math.abs(u ?? 0) >= Tl) return o;
  const f = (t - a) / d, p = f * f, m = p * f;
  const h = 2 * m - 3 * p + 1;
  const g = m - 2 * p + f;
  const _ = -2 * m + 3 * p;
  const v = m - p;
  return h * o + g * (s ?? 0) * d + _ * l + v * (u ?? 0) * d;
}

const Tv = (base, curve, f) => (curve?.length && f !== null ? base * evalCurve(curve, f) : base);

/** Построение частиц цепочки: кости от root вниз + опциональный виртуальный хвост. */
function buildParticles(holder, root, exclusions, endLength, endOffset) {
  const hasTail = endLength > 0 || endOffset.lengthSq() > 0;
  const out = [];
  const push = (bone, local, parentBone, parent, boneLength) => {
    out.push({
      bone, local, parentBone, parent, boneLength,
      damping: 0, elasticity: 0, stiffness: 0, inert: 0, radius: 0,
      position: new V3(), previous: new V3(), last: new V3(), rest: new V3(),
    });
    return out.length - 1;
  };
  const ev = new V3(), dv = new V3(), hq = new Q();
  const addTail = (t, n) => {
    t.getWorldPosition(ev);
    const a = new V3();
    if (endLength > 0) {
      if (!t.parent) return;
      t.parent.getWorldPosition(dv);
      a.copy(ev).multiplyScalar(2).sub(dv);
      t.worldToLocal(a);
      a.multiplyScalar(endLength);
    } else {
      a.copy(endOffset).applyQuaternion(holder.getWorldQuaternion(hq)).add(ev);
      t.worldToLocal(a);
    }
    const len = t.localToWorld(dv.copy(a)).distanceTo(ev);
    push(null, a, t, n, out[n].boneLength + len);
  };
  const walk = (bone, parentBone, parent, boneLength) => {
    // local — ссылка на bone.position (как в оригинале): всегда актуальное анимированное значение
    const idx = push(bone, bone.position, parentBone, parent, boneLength);
    const w = bone.getWorldPosition(new V3());
    for (const child of bone.children) {
      if (exclusions.has(child)) {
        if (hasTail) addTail(bone, idx);
      } else {
        walk(child, bone, idx, boneLength + child.getWorldPosition(new V3()).distanceTo(w));
      }
    }
    if (hasTail && bone.children.length === 0) addTail(bone, idx);
    return idx;
  };
  walk(root, root, -1, 0);
  return out;
}

/** Параметры частиц из пресета (кривые вдоль длины цепочки). */
function applyPreset(particles, preset, chainCfg) {
  const maxLen = Math.max(...particles.map((p) => p.boneLength));
  for (const p of particles) {
    const f = maxLen <= 0 ? null : p.boneLength / maxLen;
    p.damping = clamp01(Tv(preset.damping, preset.dampingCurve, f));
    p.elasticity = clamp01(Tv(preset.elasticity, preset.elasticityCurve, f));
    p.stiffness = 1 + (clamp01(Tv(preset.stiffness, preset.stiffnessCurve, f)) - 1) * clamp01(preset.weight ?? 0);
    p.inert = clamp01(Tv(preset.inert, preset.inertCurve, f));
    p.radius = Math.max(Tv(chainCfg.radius ?? 0, chainCfg.radiusCurve, f), 0);
  }
}

// --- Коллайдеры ---
function makeCollider(cfg, nodeMap) {
  const node = nodeMap.get(cfg.node);
  if (!node) return null;
  const col = { ...cfg, node, hits: 0, shape: { kind: cfg.kind } };
  if (cfg.kind === 'sphere') {
    col.shape.center = new V3().fromArray(cfg.center ?? [0, 0, 0]);
    col.shape.radius = cfg.radius;
  } else if (cfg.kind === 'capsule') {
    col.shape.a = new V3().fromArray(cfg.ends?.[0] ?? [0, 0, 0]);
    col.shape.b = new V3().fromArray(cfg.ends?.[1] ?? [0, 0, 0]);
    col.shape.radius = cfg.radius;
  } else if (cfg.kind === 'plane') {
    col.shape.center = new V3().fromArray(cfg.center ?? [0, 0, 0]);
    col.shape.normal = new V3().fromArray(cfg.normal ?? [0, 1, 0]);
  }
  col._w = { a: new V3(), b: new V3(), c: new V3(), n: new V3() };
  return col;
}

function updateColliderWorld(col) {
  const s = col.shape, w = col._w;
  if (s.kind === 'sphere') {
    w.c.copy(s.center).applyMatrix4(col.node.matrixWorld);
  } else if (s.kind === 'capsule') {
    w.a.copy(s.a).applyMatrix4(col.node.matrixWorld);
    w.b.copy(s.b).applyMatrix4(col.node.matrixWorld);
  } else if (s.kind === 'plane') {
    w.c.copy(s.center).applyMatrix4(col.node.matrixWorld);
    w.n.copy(s.normal).transformDirection(col.node.matrixWorld).normalize();
  }
}

const _ab = new V3(), _ap = new V3(), _cp = new V3();
/** Выталкивание частицы из коллайдера. true = было столкновение. */
function collide(col, pos, radius) {
  const s = col.shape, w = col._w;
  if (s.kind === 'sphere') {
    _cp.subVectors(pos, w.c);
    const d = _cp.length();
    const lim = s.radius + radius;
    if (col.bound === 'inside') {
      if (d > s.radius - radius && d > 1e-9) {
        pos.copy(w.c).addScaledVector(_cp.divideScalar(d), Math.max(s.radius - radius, 0));
        return true;
      }
    } else if (d < lim && d > 1e-9) {
      pos.copy(w.c).addScaledVector(_cp.divideScalar(d), lim);
      return true;
    }
    return false;
  }
  if (s.kind === 'capsule') {
    _ab.subVectors(w.b, w.a);
    const abLen2 = _ab.lengthSq();
    let t = abLen2 > 1e-12 ? _ap.subVectors(pos, w.a).dot(_ab) / abLen2 : 0;
    t = Math.min(1, Math.max(0, t));
    _cp.copy(w.a).addScaledVector(_ab, t); // ближайшая точка на оси
    _ap.subVectors(pos, _cp);
    const d = _ap.length();
    const lim = s.radius + radius;
    if (col.bound === 'inside') {
      if (d > s.radius - radius && d > 1e-9) {
        pos.copy(_cp).addScaledVector(_ap.divideScalar(d), Math.max(s.radius - radius, 0));
        return true;
      }
    } else if (d < lim && d > 1e-9) {
      pos.copy(_cp).addScaledVector(_ap.divideScalar(d), lim);
      return true;
    }
    return false;
  }
  if (s.kind === 'plane') {
    const dist = _cp.subVectors(pos, w.c).dot(w.n);
    const signed = col.bound === 'inside' ? -dist : dist;
    if (signed < radius) {
      pos.addScaledVector(w.n, radius - signed);
      return true;
    }
    return false;
  }
  return false;
}

// --- временные объекты ---
const _bp = new V3(), _vs = new V3(), _hd = new V3(), _uv = new V3(), _wv = new V3(),
      _gv = new V3(), _gq = new Q(), _vel = new V3(), _inert = new V3(),
      _zt = new M4(), _tgt = new V3(), _tmp = new V3(), _axis = new V3(),
      _dirRest = new V3(), _dirSim = new V3(), _rq = new Q(),
      _wbPos = new V3(), _wbQuat = new Q(), _wbQuat2 = new Q(), _wbScale = new V3(),
      _desired = new Q(), _inv = new M4();

export class SpringSystem {
  /**
   * @param {Map<number, THREE.Object3D>} nodeMap gltf-индекс → объект
   * @param {{presets:any[],chains:any[],colliders:any[]}} cfg extras.springBones
   */
  constructor(nodeMap, cfg) {
    this.chains = [];
    this.colliders = [];
    this.enabled = true;
    this.stats = { chains: 0, particles: 0, ms: 0 };
    if (!cfg) return;
    // индексы коллайдеров должны соответствовать cfg.colliders (пропуски = null)
    const byIdx = [];
    for (const c of cfg.colliders ?? []) {
      const col = makeCollider(c, nodeMap);
      byIdx.push(col ?? null);
      if (col) this.colliders.push(col);
    }

    for (const ch of cfg.chains ?? []) {
      const holder = nodeMap.get(ch.node);
      const root = nodeMap.get(ch.root);
      const preset = cfg.presets?.[ch.preset];
      if (!holder || !root || !preset) continue;
      const exclusions = new Set((ch.exclusions ?? []).map((i) => nodeMap.get(i)).filter(Boolean));
      const endOffset = new V3().fromArray(ch.endOffset ?? [0, 0, 0]);
      const particles = buildParticles(holder, root, exclusions, ch.endLength ?? 0, endOffset);
      if (particles.length < 2) continue;
      applyPreset(particles, preset, ch);
      const gravity = new V3().fromArray(preset.gravity ?? [0, 0, 0]);
      const localGravity = gravity.clone().applyQuaternion(root.getWorldQuaternion(new Q()).invert());
      this.chains.push({
        holder, root, particles,
        gravity, localGravity,
        force: new V3().fromArray(preset.force ?? [0, 0, 0]),
        holderPrevious: new V3(),
        objectScale: 1,
        colliders: (ch.colliders ?? []).flatMap((i) => byIdx[i] ?? []),
        freezeAxis: preset.freezeAxis ?? 0,
      });
      this.stats.chains++;
      this.stats.particles += particles.length;
    }
    // эталонные (bind) позиции костей — для восстановления перед анимацией
    this.bind = new Map();
    for (const chain of this.chains) {
      for (const p of chain.particles) {
        for (const b of [p.bone, p.parentBone]) {
          if (b && !this.bind.has(b)) {
            this.bind.set(b, {
              position: b.position.clone(),
              quaternion: b.quaternion.clone(),
            });
          }
        }
      }
    }
    this._first = true;
    this._prevDtN = -1;
    this.reset();
  }

  /** Восстановить bind-позу костей (вызывать ДО mixer.update). */
  restoreBind() {
    for (const [bone, b] of this.bind) {
      bone.position.copy(b.position);
      bone.quaternion.copy(b.quaternion);
    }
  }

  reset() {
    for (const chain of this.chains) {
      this._refreshRest(chain);
      for (const p of chain.particles) {
        p.position.copy(p.rest);
        p.previous.copy(p.rest);
        p.last.copy(p.rest);
      }
      chain.holder.getWorldPosition(chain.holderPrevious);
    }
    this._first = true;
    this._prevDtN = -1;
    for (const c of this.colliders) c.hits = 0;
  }

  _refreshRest(chain) {
    chain.root.updateWorldMatrix(true, true);
    for (const p of chain.particles) {
      if (p.bone) p.rest.setFromMatrixPosition(p.bone.matrixWorld);
      else p.rest.copy(p.local).applyMatrix4(p.parentBone.matrixWorld);
    }
  }

  /** Полный шаг физики. Вызывать ПОСЛЕ mixer.update и обновления matrixWorld. */
  step(dt) {
    const t0 = performance.now();
    if (!this.enabled || !this.chains.length) return;
    if (this._first) {
      this.reset();
      this._first = false;
      this._prevDtN = -1;
      // первый шаг только инициализирует
      for (const chain of this.chains) chain.holder.getWorldPosition(chain.holderPrevious);
      return;
    }
    if (dt <= 0) {
      for (const chain of this.chains) {
        this._refreshRest(chain);
        for (const p of chain.particles) { p.position.copy(p.rest); p.previous.copy(p.rest); }
        this._writeback(chain);
      }
      return;
    }
    // zv(): стабилизированный dt
    const dtN = Math.min(dt * Sv, Cv);
    const prev = this._prevDtN > Fv ? this._prevDtN : dtN;
    const velScale = Math.min(Lv, Math.max(Iv, dtN / (prev > Fv ? prev : dtN)));
    const forceCoef = 0.5 * dtN * (dtN + prev);
    this._prevDtN = dtN;

    for (const c of this.colliders) updateColliderWorld(c);
    for (const chain of this.chains) {
      this._refreshRest(chain);
      this._integrate(chain, { dtN, velScale, forceCoef });
      this._constrain(chain, { dtN });
      this._writeback(chain);
    }
    this.stats.ms = performance.now() - t0;
  }

  _integrate(chain, t) {
    const { holder, root, particles } = chain;
    holder.getWorldPosition(_bp);
    chain.objectScale = Math.abs(holder.getWorldScale(_vs).x);
    _hd.subVectors(_bp, chain.holderPrevious);
    chain.holderPrevious.copy(_bp);
    // гравитация: базовая составляющая вычитается (как в оригинале)
    _uv.copy(chain.gravity);
    _wv.copy(chain.gravity);
    if (_wv.length() > Rv) _wv.normalize(); else _wv.set(0, 0, 0);
    _gv.copy(chain.localGravity).applyQuaternion(root.getWorldQuaternion(_gq));
    _uv.addScaledVector(_wv, -Math.max(_gv.dot(_wv), 0));
    _uv.add(chain.force).multiplyScalar(chain.objectScale * t.forceCoef);

    for (const p of particles) {
      if (p.parent < 0) {
        p.previous.copy(p.position);
        p.position.copy(p.rest);
        continue;
      }
      _vel.subVectors(p.position, p.previous);
      _inert.copy(_hd).multiplyScalar(p.inert);
      p.previous.copy(p.position).add(_inert);
      p.position.addScaledVector(_vel, t.velScale * (1 - p.damping)).add(_uv).add(_inert);
    }
  }

  _constrain(chain, t) {
    const { particles, colliders, freezeAxis } = chain;
    for (let i = 1; i < particles.length; i++) {
      const p = particles[i];
      const a = particles[p.parent];
      const o = a.rest.distanceTo(p.rest);
      if (p.stiffness > 0 || p.elasticity > 0) {
        _zt.copy(p.parentBone.matrixWorld).setPosition(a.position);
        _tgt.copy(p.local).applyMatrix4(_zt);
        p.position.addScaledVector(_tmp.subVectors(_tgt, p.position), p.elasticity * t.dtN);
        if (p.stiffness > 0) {
          _tmp.subVectors(_tgt, p.position);
          const dist = _tmp.length();
          const maxD = o * (1 - p.stiffness) * 2;
          if (dist > maxD) p.position.addScaledVector(_tmp, (dist - maxD) / dist);
        }
      }
      const s = p.radius * chain.objectScale;
      for (const col of colliders) {
        if (collide(col, p.position, s)) col.hits++;
      }
      if (freezeAxis >= 1 && freezeAxis <= 3) {
        _axis.setFromMatrixColumn(p.parentBone.matrixWorld, freezeAxis - 1).normalize();
        const d = _tmp.subVectors(p.position, a.position).dot(_axis);
        p.position.addScaledVector(_axis, -d);
      }
      _tmp.subVectors(a.position, p.position);
      const c = _tmp.length();
      if (c > 0) p.position.addScaledVector(_tmp, (o - c) / c);
      // Защита от «взрыва» цепочки: частица не уходит дальше 5 длин звена
      // от эталонной позиции (иначе ошибка накапливается кадр за кадром).
      _tmp.subVectors(p.position, p.rest);
      const rd = _tmp.length();
      const cap = o * 5 + 0.25;
      if (rd > cap) p.position.copy(p.rest);
    }
  }

  _writeback(chain) {
    const { particles } = chain;
    for (let i = 1; i < particles.length; i++) {
      const p = particles[i];
      const r = particles[p.parent];
      const bone = p.parentBone;
      if (bone.children.length <= 1) {
        bone.matrixWorld.decompose(_wbPos, _wbQuat, _wbScale);
        _dirRest.copy(p.local).applyQuaternion(_wbQuat);   // анимированное направление (world)
        _dirSim.subVectors(p.position, r.position);        // симулированное направление (world)
        if (_dirRest.lengthSq() > 0 && _dirSim.lengthSq() > 0) {
          _rq.setFromUnitVectors(_dirRest.normalize(), _dirSim.normalize());
          _desired.copy(_rq).multiply(_wbQuat);            // desired world quat = ry ⊗ oldWorld
          if (bone.parent) {
            bone.parent.matrixWorld.decompose(_wbPos, _wbQuat2, _wbScale);
            _wbQuat2.invert();
            bone.quaternion.copy(_wbQuat2.multiply(_desired));
          } else {
            bone.quaternion.copy(_desired);
          }
          bone.updateWorldMatrix(false, false);
        }
      }
      if (p.bone) {
        _inv.copy(bone.matrixWorld).invert();
        p.bone.position.copy(p.position).applyMatrix4(_inv);
        p.bone.updateWorldMatrix(false, false);
      }
    }
  }

  dispose() {
    this.chains = [];
    this.colliders = [];
    this.bind.clear();
  }
}
