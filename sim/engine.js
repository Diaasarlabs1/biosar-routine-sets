/* DIAA Dieline 3D engine: folds a carton from box.json with real board thickness,
   stacks flaps in the right layer, detects parts passing through each other,
   and renders print finishes (lamination, foil, Spot UV) under studio light. */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

const CURVE_STEPS = 12;
const QS = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
const SAMPLE_STEP = 8;   // web presentation copy: collision samples are not used here, keep construction fast
const EDGE_INSET = 0.2;    // sample this close to panel edges; crossing boards ignore their corner joint (one board) separately
const TOUCH_TOL = 0.03;    // mm: faces closer than this count as touching, not intersecting
/* Contact grading (board mechanics, not sample counts):
   - parallel boards (stacked flaps): overlap depth = T - distance between mid-planes. Up to SQUEEZE*T the board
     simply compresses (TIGHT above 0.05 mm is reported as a check); deeper over more than RUB_AREA mm2 = a clash.
   - crossing boards (an edge running into a face): the penetrating region is a strip about one board wide, so it is
     graded by its LENGTH (area / T): longer than RUB_LEN mm = a clash. The one-board corner joint is excluded.
   - a tuck against a dust flap is a flexible pair (the flap deflects as the tuck slides past): clash above FLEX_LEN mm.
   - the glue flap against the wall it is glued to is the glue joint: never a clash, a check when it is out of square
     by more than half a board.
   Pair roles come from panel flags set by the builder (tuck, dust, glue, insert); names are only a fallback.
   ?strict reports every contact as a clash. */
export const CONTACT = { SQUEEZE: 0.2, TIGHT: 0.05, RUB_AREA: 6, RUB_LEN: 4, FLEX_LEN: 20, strict: QS.has("strict") };
export const crossLen = (c, T) => c.area / T;
export const isClash = (c, T) => c.kind !== "glue" && (CONTACT.strict ||
  (c.kind === "cross" ? crossLen(c, T) > (c.flex ? CONTACT.FLEX_LEN : CONTACT.RUB_LEN)
    : c.depth > CONTACT.SQUEEZE * T && c.area > CONTACT.RUB_AREA));
/* a contact that closes but needs a look: tight stack, long rub, glue joint out of square */
export const isTight = (c, T) => !isClash(c, T) && (
  c.kind === "glue" ? c.depth > T / 2 : c.kind === "stack" ? c.depth > CONTACT.TIGHT && c.area > CONTACT.RUB_AREA
    : crossLen(c, T) > (c.flex ? CONTACT.FLEX_LEN * 0.75 : CONTACT.RUB_LEN / 2));
const isTuck = p => p.tuck ?? /tuck/i.test(p.name || ""), isDust = p => p.dust ?? /dust flap/i.test(p.name || "");
const isWall = p => p.wall ?? (!p.insert && /wall|side|back|front/i.test(p.name || ""));

export function outline(poly) {
  const pts = [];
  for (const p of poly) {
    if (Array.isArray(p)) { pts.push(p); continue; }
    const [ctrl, end] = p.c, start = pts[pts.length - 1];
    for (let i = 1; i <= CURVE_STEPS; i++) {
      const t = i / CURVE_STEPS, u = 1 - t;
      pts.push([u * u * start[0] + 2 * u * t * ctrl[0] + t * t * end[0], u * u * start[1] + 2 * u * t * ctrl[1] + t * t * end[1]]);
    }
  }
  return pts;
}

function insidePoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function edgeDistance(x, y, pts) {
  let best = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[j], [bx, by] = pts[i];
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L));
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

/* holes: [cx, cy, r] (round) or {"poly": [[x, y], ...]} (die-cut product shape, mm, closed) — 2026-11-25 */
const holeIn = (h, x, y) => Array.isArray(h) ? Math.hypot(x - h[0], y - h[1]) < h[2] : insidePoly(x, y, h.poly);
const holeDist = (h, x, y) => Array.isArray(h) ? Math.hypot(x - h[0], y - h[1]) - h[2] : (insidePoly(x, y, h.poly) ? -1 : 1) * edgeDistance(x, y, h.poly);

function inPanel(x, y, panel, outlinePts) {
  if (!insidePoly(x, y, outlinePts)) return false;
  return !(panel.holes || []).some(h => holeIn(h, x, y));
}

const centroid = pts => pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]);
export const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/* Print bump with a deboss/emboss plate: the plate height map (box.debossMap, mid grey = board level, darker = pressed in)
   with the paper grain drawn over it at the strength the plain grain had (0.12 relative to the plate strength). Canvas is shared by
   every clone of the print material, so it is filled when the image arrives. */
function debossBump(src, strength = 4) {
  const c = document.createElement("canvas"); c.width = 16; c.height = 16;
  const g = c.getContext("2d"); g.fillStyle = "#808080"; g.fillRect(0, 0, 16, 16);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.NoColorSpace;
  const img = new Image();
  img.onload = () => {
    c.width = img.width; c.height = img.height;
    g.drawImage(img, 0, 0);
    const grain = paperBump(256).image, tile = c.width / 6;
    g.globalAlpha = Math.min(1, 0.12 / strength);
    for (let x = 0; x < c.width; x += tile) for (let y = 0; y < c.height; y += tile) g.drawImage(grain, x, y, tile, tile);
    g.globalAlpha = 1;
    t.needsUpdate = true;
  };
  img.src = src;
  return t;
}

function paperBump(size = 512) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d"), img = g.createImageData(size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 128 + (Math.random() - 0.5) * 70;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  g.globalAlpha = 0.25;
  for (let k = 0; k < 900; k++) {          // a few fibres
    g.strokeStyle = Math.random() > 0.5 ? "#fff" : "#000";
    g.beginPath();
    const x = Math.random() * size, y = Math.random() * size, a = Math.random() * Math.PI;
    g.moveTo(x, y); g.lineTo(x + Math.cos(a) * 9, y + Math.sin(a) * 9); g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(6, 6);
  return t;
}

export class CartonSim {
  constructor(host, box) {
    this.box = box;
    this.host = host;
    this.T = box.fit?.caliper ?? 0.45;
    this.lamination = box.finish?.lamination || "matte";
    this.progress = 0;
    this.topOpen = false;
    this.hidden = new Set();
    this.nodes = {};
    this.#initRenderer();
    this.#initScene();
    this.#initMaterials();
    this.#prepareSamples();
    this.#build();
    this.fold(0);
  }

  #initRenderer() {
    const r = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    r.setPixelRatio(Math.min(devicePixelRatio, 2));
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap; // PCF honours shadow.radius (softness slider)
    this.host.appendChild(r.domElement);
    this.renderer = r;
  }

  #initScene() {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#e9e7e3");
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
    scene.environmentIntensity = 0.9;
    const key = new THREE.DirectionalLight(0xfff8f0, 1.9);
    key.position.set(280, 560, 380);
    key.castShadow = true;
    key.shadow.mapSize.set(4096, 4096);
    key.shadow.bias = -0.0002;
    key.shadow.normalBias = 0.3;
    key.shadow.radius = 4;
    Object.assign(key.shadow.camera, { left: -420, right: 420, top: 420, bottom: -420, near: 1, far: 2500 });
    const fill = new THREE.DirectionalLight(0xe8f0ff, 0.45);
    fill.position.set(-500, 200, 300);
    const under = new THREE.DirectionalLight(0xffffff, 0.55);
    under.position.set(120, -600, 260);
    const hemi = new THREE.HemisphereLight(0xffffff, 0xd8d2c8, 0.3);
    // rim / back light: off by default, driven by the Lighting panel (sim/lighting.js)
    const rim = new THREE.DirectionalLight(0xffffff, 0);
    rim.position.set(-300, 420, -600);
    scene.add(key, key.target, fill, under, hemi, rim, rim.target);
    this.key = key;
    this.lights = { key, fill, under, hemi, rim };

    const [X0, Y0, X1, Y1] = this.box.textureRect;
    this.rect = { X0, Y0, X1, Y1 };
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(5000, 5000), new THREE.ShadowMaterial({ opacity: 0.18 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);
    this.ground = ground;
    // optional studio floor: a real surface that blends into the background through fog (Lighting panel)
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(20000, 20000), new THREE.MeshStandardMaterial({ color: "#e9e7e3", roughness: 0.92 }));
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    floor.position.y = -0.05;
    floor.visible = false;
    scene.add(floor);
    this.floor = floor;

    this.camera = new THREE.PerspectiveCamera(28, 1, 1, 8000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 60;
    this.controls.maxDistance = 2500;
    this.scene = scene;
  }

  #initMaterials() {
    const loader = new THREE.TextureLoader(), aniso = this.renderer.capabilities.getMaxAnisotropy();
    const map = loader.load(this.box.texture);
    map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = aniso;
    const finish = this.box.finishMap ? loader.load(this.box.finishMap) : null;
    if (finish) { finish.colorSpace = THREE.NoColorSpace; finish.anisotropy = aniso; }
    const bump = paperBump();
    const dbStrength = this.box.deboss?.strength ?? 4;   // box.json "deboss": {"strength": ...} = bump scale of the plate
    const printBump = this.box.debossMap ? debossBump(this.box.debossMap, dbStrength) : null;   // deboss/emboss + grain
    this.mats = {
      print: new THREE.MeshPhysicalMaterial({
        map, roughness: 0.62, metalness: finish ? 1 : 0,
        roughnessMap: finish, metalnessMap: finish,
        clearcoat: finish ? 1 : 0, clearcoatMap: finish, clearcoatRoughness: 0.05,
        sheen: 0.15, sheenRoughness: 0.8,
        bumpMap: printBump || bump, bumpScale: printBump ? -dbStrength : 0.12,   // negative: the texture's flipped v made a deboss read raised (checked 2026-11-26)   // paper grain (2026-10-21); deboss plate (2026-11-26)
      }),
      board: new THREE.MeshStandardMaterial({ color: "#ece7de", roughness: 0.95, bumpMap: bump, bumpScale: 0.6, side: THREE.BackSide }),
      edge: new THREE.MeshStandardMaterial({ color: "#f3efe7", roughness: 1, bumpMap: bump, bumpScale: 0.4 }),
      hit: new THREE.MeshBasicMaterial({ color: "#e0261b", transparent: true, opacity: 0.45, depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }),
      none: new THREE.MeshBasicMaterial({ visible: false }),
    };
    this.setLamination(this.lamination);
  }

  setLamination(kind) {
    this.lamination = kind;
    const m = this.mats.print;
    m.roughness = { matte: 0.66, gloss: 0.16, none: 0.82 }[kind] ?? 0.66;
    m.sheen = kind === "matte" ? 0.2 : 0;
    m.needsUpdate = true;
    if (this.mats.beadPrint) Object.assign(this.mats.beadPrint, { roughness: m.roughness, sheen: m.sheen, needsUpdate: true });
  }

  /* Collision sample points on each panel's mid-surface, in dieline mm (independent of caliper). */
  #prepareSamples() {
    this.outlines = {};
    this.samples = {};
    this.sampleArea = {};
    for (const p of this.box.panels) {
      const pts = outline(p.poly);
      this.outlines[p.id] = pts;
      const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
      const minDim = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      const inset = Math.min(EDGE_INSET, minDim / 4), step = Math.min(SAMPLE_STEP, Math.max(0.25, minDim / 3));
      const s = [];
      for (let x = Math.min(...xs) + inset; x <= Math.max(...xs) - inset + 1e-9; x += step)
        for (let y = Math.min(...ys) + inset; y <= Math.max(...ys) - inset + 1e-9; y += step)
          if (inPanel(x, y, p, pts) && edgeDistance(x, y, pts) >= inset - 1e-9 &&
              !(p.holes || []).some(h => holeDist(h, x, y) < inset))
            s.push([x, y, Math.min(edgeDistance(x, y, pts), ...(p.holes || []).map(h => holeDist(h, x, y)))]);
      this.samples[p.id] = s;
      this.sampleArea[p.id] = step * step;
    }
  }

  #shape(panel, origin) {
    const toLocal = ([x, y]) => new THREE.Vector2(x - origin[0], -(y - origin[1]));
    const shape = new THREE.Shape(this.outlines[panel.id].map(toLocal));
    for (const h of panel.holes || []) {
      if (!Array.isArray(h)) { shape.holes.push(new THREE.Path(h.poly.map(toLocal))); continue; }
      const [cx, cy, r] = h, hole = new THREE.Path();
      hole.absarc(cx - origin[0], -(cy - origin[1]), r, 0, Math.PI * 2, true);
      shape.holes.push(hole);
    }
    return shape;
  }

  #panelMeshes(panel, origin) {
    const { X0, Y0, X1, Y1 } = this.rect, T = this.T;
    const shape = this.#shape(panel, origin);
    const face = new THREE.ShapeGeometry(shape, 32);
    const pos = face.attributes.position, uv = face.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + origin[0], y = -pos.getY(i) + origin[1];
      uv.setXY(i, (x - X0) / (X1 - X0), 1 - (y - Y0) / (Y1 - Y0));
    }
    // box.json panel "translucent": {"opacity": 0..1} = a vellum / tracing-paper sheet: printed face seen through (2026-11-25)
    const tr = panel.translucent;
    let frontMat = this.mats.print, backMat = this.mats.board, edgeMat = this.mats.edge;
    if (tr) {
      frontMat = this.mats.print.clone();
      Object.assign(frontMat, { transparent: true, opacity: tr.opacity ?? 0.6, depthWrite: false, side: THREE.DoubleSide,
        metalness: 0, metalnessMap: null, clearcoat: 0, sheen: 0, roughness: 0.45, roughnessMap: null });
      backMat = this.mats.none; edgeMat = this.mats.none;
    }
    const front = new THREE.Mesh(face, frontMat);
    const back = new THREE.Mesh(face, backMat);
    back.position.z = -T;
    const sides = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: T, bevelEnabled: false, curveSegments: 32 }), [this.mats.none, edgeMat]);
    sides.position.z = -T;
    const hit = new THREE.Mesh(face, this.mats.hit);
    hit.position.z = 0.02;
    hit.visible = false;
    [front, back, sides].forEach(m => { m.castShadow = true; m.receiveShadow = true; });
    if (tr) front.castShadow = false;   // a translucent sheet lets the light through
    return { solid: [front, back, sides], hit };
  }

  /* Fold bead (2026-10-27): real board bends round a crease, it does not hinge on a knife edge. Without this the
     outside of every fold showed a notch that read as a gap at each corner. The bead is the board cross-section at
     the crease swept over the fold angle: the print skin (printed half from the parent side of the crease, half from
     the child side) and the board skin. Visual only: not part of the collision or fit checks. */
  #bead(n) {
    const p = n.panel;
    if (!p.hinge || p.dock) return null;
    const [h0, h1] = p.hinge, L = Math.hypot(h1[0] - h0[0], h1[1] - h0[1]);
    if (L < 0.5) return null;
    const u = [(h1[0] - h0[0]) / L, (h1[1] - h0[1]) / L];
    let nrm = [-u[1], u[0]];
    const c = centroid(this.outlines[p.id]);
    if ((c[0] - h0[0]) * nrm[0] + (c[1] - h0[1]) * nrm[1] < 0) nrm = [-nrm[0], -nrm[1]];  // nrm points into the child
    const { X0, Y0, X1, Y1 } = this.rect, off = 0.35, A = CURVE_STEPS;
    const strip = (mat, withUV) => {
      const idx = [], uvs = [];
      for (let i = 0; i <= A; i++) {
        const side = i <= A / 2 ? -off : off;             // first half samples the parent, second half the child
        for (const s of [0, 1]) {
          const x = h0[0] + u[0] * L * s + nrm[0] * side, y = h0[1] + u[1] * L * s + nrm[1] * side;
          uvs.push((x - X0) / (X1 - X0), 1 - (y - Y0) / (Y1 - Y0));
        }
      }
      for (let i = 0; i < A; i++) { const a = 2 * i; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array((A + 1) * 6), 3));
      if (withUV) g.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      g.setIndex(idx);
      const m = new THREE.Mesh(g, mat);
      m.castShadow = true; m.receiveShadow = true;
      return m;
    };
    const bead = new THREE.Group();
    if (!this.mats.beadPrint) {
      this.mats.beadPrint = this.mats.print.clone(); this.mats.beadPrint.side = THREE.DoubleSide;
      this.mats.beadBoard = this.mats.edge.clone(); this.mats.beadBoard.side = THREE.DoubleSide;
    }
    const print = strip(this.mats.beadPrint, true), board = strip(this.mats.beadBoard, false);
    bead.add(print, board);
    bead.userData = { print, board, along: new THREE.Vector3(u[0] * L, -u[1] * L, 0) };
    return bead;
  }

  #updateBead(n, rad) {
    const b = n.bead; if (!b) return;
    const T = this.T, A = CURVE_STEPS, zp = n.pivot.position.z - (n.vdzNow || 0), along = b.userData.along;
    const q = new THREE.Quaternion(), v = new THREE.Vector3();
    for (const [mesh, r] of [[b.userData.print, -zp], [b.userData.board, -zp - T]]) {
      const pos = mesh.geometry.attributes.position;
      for (let i = 0; i <= A; i++) {
        q.setFromAxisAngle(n.axis, (rad * i) / A);
        v.set(0, 0, r).applyQuaternion(q);
        pos.setXYZ(2 * i, v.x, v.y, v.z);
        pos.setXYZ(2 * i + 1, v.x + along.x, v.y + along.y, v.z + along.z);
      }
      pos.needsUpdate = true;
      mesh.geometry.computeVertexNormals();
      mesh.geometry.computeBoundingSphere();
    }
    b.visible = Math.abs(rad) > 1e-3 && !this.hidden.has(n.panel.id);
  }

  /* Fold axis oriented so a positive angle swings the panel to the unprinted (inside) side. */
  #axis(panel) {
    const [p, q] = panel.hinge;
    const axis = new THREE.Vector3(q[0] - p[0], -(q[1] - p[1]), 0).normalize();
    const c = centroid(this.outlines[panel.id]);
    const r = new THREE.Vector3(c[0] - p[0], -(c[1] - p[1]), 0);
    if (new THREE.Vector3().crossVectors(axis, r).z > 0) axis.negate();
    return axis;
  }

  /* Each panel: pivot (on the hinge, at the fold depth) -> content (flat frame of the panel).
     Fold depth: mid-board for walls; one board deeper per layer so inner flaps sit inside, touching. */
  #build() {
    if (this.world) this.scene.remove(this.world);
    this.nodes = {};
    const T = this.T;
    const root = this.box.panels.find(p => p.id === this.box.root);
    const rootOrigin = root.poly[0];
    const world = new THREE.Group();
    world.position.set(rootOrigin[0], -rootOrigin[1], 0);
    for (const panel of this.box.panels) {
      const origin = panel.hinge ? panel.hinge[0] : rootOrigin;
      const zp = panel.hinge ? -T / 2 + (panel.layer || 0) * (T + TOUCH_TOL) : 0;
      const pivot = new THREE.Group(), content = new THREE.Group();
      pivot.position.z = zp;
      content.position.z = -zp;
      pivot.add(content);
      const { solid, hit } = this.#panelMeshes(panel, origin);
      // Dust flaps: the stacking layer lifts them one board off the wall for the contact checks, but a real dust flap
      // bends flush over the wall top. Draw it there (visual only: checks read content.matrixWorld, not the meshes).
      const vdz = panel.hinge && isDust(panel) && (panel.layer || 0) > 0 ? (panel.layer || 0) * (T + TOUCH_TOL) : 0;
      solid.forEach(m => (m.userData.z0 = m.position.z));
      solid.forEach(m => content.add(m));
      content.add(hit);
      this.nodes[panel.id] = { panel, pivot, content, origin, solid, hit, vdz, axis: panel.hinge ? this.#axis(panel) : null };
    }
    for (const n of Object.values(this.nodes)) {
      if (!n.panel.parent) { world.add(n.pivot); continue; }
      const parent = this.nodes[n.panel.parent];
      parent.content.add(n.pivot);
      n.pivot.position.x = n.origin[0] - parent.origin[0];
      n.pivot.position.y = -(n.origin[1] - parent.origin[1]);
      n.bead = this.#bead(n);
      if (n.bead) { n.bead.position.copy(n.pivot.position); parent.content.add(n.bead); }
    }
    this.scene.add(world);
    this.world = world;
    this.rootPanel = root;
    this.#applyVisibility();
  }

  setCaliper(T) { this.T = T; this.#build(); this.fold(this.progress); }

  setHidden(ids, hidden) {
    ids.forEach(id => (hidden ? this.hidden.add(id) : this.hidden.delete(id)));
    this.#applyVisibility();
  }

  #applyVisibility() {
    for (const n of Object.values(this.nodes)) n.solid.forEach(m => (m.visible = !this.hidden.has(n.panel.id)));
  }

  fold(t) {
    this.progress = t;
    // panels that move for "Open top": box.json "openTop": {"lid": [...], "flaps": [...]} (default = single-carton ids)
    const ot = this.box.openTop || { lid: ["T", "TT"], flaps: ["TDB", "TDD"] }, open = [...ot.lid, ...ot.flaps];
    for (const { panel, pivot, axis } of Object.values(this.nodes)) {
      if (!axis) continue;
      let deg = this.#angleAt(panel, t);
      if (this.topOpen && t >= 0.99 && open.includes(panel.id)) {   // openAmt 0..1 = how far the lid is open (manual slider)
        const a = THREE.MathUtils.clamp(this.openAmt ?? 1, 0, 1);
        deg += ((ot.lid.includes(panel.id) ? 0 : panel.angle * 0.25) - deg) * a;
      }
      pivot.quaternion.setFromAxisAngle(axis, THREE.MathUtils.degToRad(deg) * (panel.dir || 1));
      const nd = this.nodes[panel.id];
      if (nd.vdz) {   // ease the dust flap down onto the wall top as it folds (flat sheet stays flat)
        nd.vdzNow = nd.vdz * THREE.MathUtils.clamp(Math.abs(deg) / (Math.abs(panel.angle) || 90), 0, 1);
        nd.solid.forEach(m => (m.position.z = m.userData.z0 + nd.vdzNow));
      }
      this.#updateBead(nd, THREE.MathUtils.degToRad(deg) * (panel.dir || 1));
    }
    const bottom = -Math.max(...this.rootPanel.poly.map(p => p[1]));
    this.ground.position.y = THREE.MathUtils.lerp(-this.rect.Y1 - 3, bottom - this.T - 0.6, ease(THREE.MathUtils.clamp((t - 0.5) / 0.5, 0, 1)));
    if (this.floor) this.floor.position.y = this.ground.position.y - 0.05;
    this.#dock(t);
    this.#placeProduct();
  }

  /* A separate insert card (box.json panel "dock": {"t": [t0, t1], "lift": mm, "walls": [ids]}) turns flat-side up
     and drops into the formed box: platform horizontal, legs down, centred between the walls, resting on its legs. */
  #dock(t) {
    for (const n of Object.values(this.nodes)) {
      const d = n.panel.dock; if (!d) continue;
      const k = ease(THREE.MathUtils.clamp((t - d.t[0]) / (d.t[1] - d.t[0]), 0, 1));
      if (k <= 0) { n.pivot.quaternion.identity(); n.pivot.position.set(0, 0, 0); continue; }
      this.world.updateMatrixWorld(true);
      const box = new THREE.Box3();
      for (const id of d.walls) for (const m of this.nodes[id].solid) box.expandByObject(m);
      const lo = this.world.worldToLocal(box.min.clone()), hi = this.world.worldToLocal(box.max.clone());
      const pts = n.panel.poly.filter(Array.isArray), ro = this.rootPanel.poly[0];
      const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
      const P0 = new THREE.Vector3((Math.min(...xs) + Math.max(...xs)) / 2 - ro[0], -((Math.min(...ys) + Math.max(...ys)) / 2 - ro[1]), 0);
      // rests on its legs on top of the closed bottom (outer flap + inner flaps = 3 boards)
      const Pt = new THREE.Vector3((lo.x + hi.x) / 2, Math.min(lo.y, hi.y) + (d.lift || 20) + 3.2 * this.T, (lo.z + hi.z) / 2);
      const above = Pt.clone(); above.y = Math.max(lo.y, hi.y) + 60;     // hover over the open top first
      const qT = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
      // first half: turn flat and travel to above the box; second half: lower straight down between the walls
      const k1 = THREE.MathUtils.clamp(k / 0.6, 0, 1), k2 = THREE.MathUtils.clamp((k - 0.6) / 0.4, 0, 1);
      const q = new THREE.Quaternion().slerp(qT, k1);
      const centre = k2 > 0 ? above.clone().lerp(Pt, k2) : P0.clone().lerp(above, k1);
      n.pivot.quaternion.copy(q);
      n.pivot.position.copy(centre.sub(P0.clone().applyQuaternion(q)));
    }
  }

  /* Fold angle at time t. "keys" = [[t, deg], ...] for multi-stage moves (e.g. bend a tuck further, then release it). */
  #angleAt(panel, t) {
    const keys = panel.keys || [[panel.t[0], 0], [panel.t[1], panel.angle]];
    if (t <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < keys.length; i++) {
      const [t0, d0] = keys[i - 1], [t1, d1] = keys[i];
      if (t <= t1) return d0 + (d1 - d0) * ease(THREE.MathUtils.clamp((t - t0) / (t1 - t0 || 1), 0, 1));
    }
    return keys[keys.length - 1][1];
  }

  /* Parts passing through each other. Every sample on one panel's mid-surface is tested against every other panel's board:
     parallel boards -> overlap = T - |mid-plane distance|; crossing boards -> the sample lies inside the other board.
     Corner joints (crossing boards within one board of either panel's edge) are how a carton is built, not clashes. */
  collisions() {
    this.scene.updateMatrixWorld(true);
    const T = this.T, list = [];
    const ids = Object.keys(this.nodes).filter(id => !this.hidden.has(id));
    const world = {}, inv = {}, spheres = {}, normal = {};
    for (const id of ids) {
      const n = this.nodes[id], m = n.content.matrixWorld;
      world[id] = this.samples[id].map(([x, y]) => new THREE.Vector3(x - n.origin[0], -(y - n.origin[1]), -T / 2).applyMatrix4(m));
      inv[id] = m.clone().invert();
      normal[id] = new THREE.Vector3(0, 0, 1).transformDirection(m);
      const pts = this.outlines[id].map(([x, y]) => new THREE.Vector3(x - n.origin[0], -(y - n.origin[1]), 0).applyMatrix4(m));
      spheres[id] = new THREE.Sphere().setFromPoints(pts);
      spheres[id].radius += T;
    }
    const hitPoints = [];
    const related = (a, b) => this.nodes[a].panel.parent === b || this.nodes[b].panel.parent === a;
    const corner = T + 0.05;
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const a = ids[i], b = ids[j];
      if (related(a, b) || !spheres[a].intersectsSphere(spheres[b])) continue;
      const parallel = Math.abs(normal[a].dot(normal[b])) > 0.97;
      let area = 0, depth = 0, count = 0;
      const pairPoints = [];
      for (const [p, q] of [[a, b], [b, a]]) {
        const nq = this.nodes[q], local = new THREE.Vector3(), sp = this.samples[p];
        for (let k = 0; k < sp.length; k++) {
          const w = world[p][k];
          if (!spheres[q].containsPoint(w)) continue;
          local.copy(w).applyMatrix4(inv[q]);
          const d = Math.abs(local.z + T / 2);               // distance from the other board's mid-plane
          const X = local.x + nq.origin[0], Y = nq.origin[1] - local.y;
          if (parallel) {
            if (d >= T - TOUCH_TOL) continue;
            if (!inPanel(X, Y, nq.panel, this.outlines[q])) continue;
            depth = Math.max(depth, T - d);
          } else {
            if (d >= T / 2 - TOUCH_TOL) continue;
            if (sp[k][2] < corner) continue;                  // corner joint on this panel's edge
            if (!inPanel(X, Y, nq.panel, this.outlines[q]) || edgeDistance(X, Y, this.outlines[q]) < corner) continue;
            depth = Math.max(depth, Math.min(sp[k][2], 5));   // the edge reaches at least this far through the board
          }
          count++;
          area += this.sampleArea[p];
          pairPoints.push(w.x, w.y, w.z);
        }
      }
      if (!count) continue;
      const pa = this.nodes[a].panel, pb = this.nodes[b].panel;
      const glue = parallel && ((pa.glue && isWall(pb)) || (pb.glue && isWall(pa)));
      const flex = (isTuck(pa) && isDust(pb)) || (isTuck(pb) && isDust(pa));
      const clash = { a, b, names: [pa.name, pb.name], count, area, depth, kind: glue ? "glue" : parallel ? "stack" : "cross", flex };
      list.push(clash);
      if (isClash(clash, T)) hitPoints.push(...pairPoints);
    }
    // tint only the smaller part of each clash (the one that intrudes), and mark the exact clash points
    const hitIds = new Set(list.filter(c => isClash(c, T)).map(c => (this.samples[c.a].length <= this.samples[c.b].length ? c.a : c.b)));
    for (const [id, n] of Object.entries(this.nodes)) n.hit.visible = hitIds.has(id) && !this.hidden.has(id);
    this.#showHitPoints(hitPoints);
    return list.sort((x, y) => y.area - x.area);
  }

  #showHitPoints(flat) {
    if (!this.hitCloud) {
      const g = new THREE.BufferGeometry();
      const m = new THREE.PointsMaterial({ color: "#ff2a1a", size: 2.6, sizeAttenuation: true, depthTest: false, transparent: true, opacity: 0.95 });
      this.hitCloud = new THREE.Points(g, m);
      this.hitCloud.renderOrder = 10;
      this.scene.add(this.hitCloud);
    }
    this.hitCloud.geometry.setAttribute("position", new THREE.Float32BufferAttribute(flat, 3));
    this.hitCloud.geometry.computeBoundingSphere();
    this.hitCloud.visible = flat.length > 0;
  }

  clearHits() { Object.values(this.nodes).forEach(n => (n.hit.visible = false)); }

  /* Product stand-in: tube standing cap-down on the box floor, through the holder hole. */
  setProduct(parts, holes, visible) {
    if (this.product) this.scene.remove(this.product);
    this.product = null;
    if (!visible || !parts?.tubeBody || !holes?.tube) return;
    const d = parts.tubeBody, L = parts.tubeLength || 140, capD = parts.tubeCap || d * 0.9, capH = 18, crimpH = 12;
    const g = new THREE.Group();
    const tubeMat = new THREE.MeshPhysicalMaterial({ color: "#c79287", roughness: 0.42, clearcoat: 0.5, clearcoatRoughness: 0.2 });
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(capD / 2, capD / 2, capH, 64), new THREE.MeshStandardMaterial({ color: "#bf897e", roughness: 0.55 }));
    cap.position.y = capH / 2;
    const bodyH = L - capH - crimpH;
    const body = new THREE.Mesh(new THREE.CylinderGeometry(d / 2, d / 2, bodyH, 64, 1, true), tubeMat);
    body.position.y = capH + bodyH / 2;
    const crimp = new THREE.Mesh(new THREE.BoxGeometry(Math.PI * d / 2, crimpH, 2.2), tubeMat);
    crimp.position.y = L - crimpH / 2;
    [cap, body, crimp].forEach(m => { m.castShadow = true; m.receiveShadow = true; g.add(m); });
    this.product = g;
    this.productHoles = holes;
    this.scene.add(g);
    this.#placeProduct();
  }

  #placeProduct() {
    if (!this.product) return;
    const plat = Object.values(this.nodes).find(n => n.panel.holes?.length);
    this.product.visible = this.progress > 0.97 && !!plat;
    if (!plat) return;
    this.scene.updateMatrixWorld(true);
    const [hx, hy] = this.productHoles.tube;
    const c = new THREE.Vector3(hx - plat.origin[0], -(hy - plat.origin[1]), -this.T / 2).applyMatrix4(plat.content.matrixWorld);
    const bottom = -Math.max(...this.rootPanel.poly.map(p => p[1])) + this.T;
    this.product.position.set(c.x, bottom, c.z);
  }

  view(name) {
    const c = this.rootPanel.poly;
    const cx = (Math.min(...c.map(p => p[0])) + Math.max(...c.map(p => p[0]))) / 2;
    const cy = -(Math.min(...c.map(p => p[1])) + Math.max(...c.map(p => p[1]))) / 2;
    const closed = this.progress > 0.6;
    if (name === "inside" && closed) {
      const bottom = -Math.max(...c.map(p => p[1]));
      const t = new THREE.Vector3(cx, bottom + 45, -28);
      this.controls.target.copy(t);
      this.camera.position.copy(t).add(new THREE.Vector3(-0.85, 0.75, -0.15).normalize().multiplyScalar(300));
      this.key.target.position.copy(t);
      return;
    }
    // box.json "camera": {"dist": mm, "z": mm} frames deep boxes (trays); defaults fit a standard carton (2026-11-25)
    const cam = this.box.camera || {};
    const target = closed ? new THREE.Vector3(cx, cy, cam.z ?? -28) : new THREE.Vector3((this.rect.X0 + this.rect.X1) / 2, -(this.rect.Y0 + this.rect.Y1) / 2, 0);
    const D = closed ? (cam.dist || 470) : 860;
    const dirs = { hero: [0.55, 0.3, 0.78], front: [0, 0.04, 1], back: [0.02, 0.04, -1], left: [-1, 0.06, 0.02], right: [1, 0.06, 0.02],
      top: [0.01, 1, 0.1], bottom: [0.01, -1, 0.12], inside: [-0.45, 0.8, 0.4], flat: [0, 0, 1] };
    const dv = new THREE.Vector3(...(dirs[name] || dirs.hero)).normalize().multiplyScalar(D);
    this.controls.target.copy(target);
    this.camera.position.copy(target).add(dv);
    this.key.target.position.copy(target);
    this.onView?.(target);
  }

  resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  start(onFrame) {
    this.onFrame = onFrame;   // kept so sim/photoreal.js can resume the live loop after a path-traced render
    this.renderer.setAnimationLoop(() => {
      onFrame?.(); this.controls.update();
      this.beforeRender?.();                                   // studio set + contact shadow (sim/studio.js)
      if (!this.renderHook?.()) this.renderer.render(this.scene, this.camera);   // film passes when on
    });
  }

  snapshot(scale = 2) {
    const r = this.renderer, size = r.getSize(new THREE.Vector2()), pr = r.getPixelRatio();
    r.setPixelRatio(scale * pr); r.setSize(size.x, size.y, false);
    r.render(this.scene, this.camera);
    const url = r.domElement.toDataURL("image/png");
    r.setPixelRatio(pr); r.setSize(size.x, size.y, false);
    return url;
  }
}
