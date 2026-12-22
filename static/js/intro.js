/**
 * 开场画面：满屏的日出拼图，只差太阳那一片。
 * 把它放回去（拖过去、点一下，或按「开始拼图」），天就亮了，然后碎片落下，露出选图的桌面。
 */
import { TAB_REACH, makeCut, mulberry32 } from './shapes.js';

const TILT = -0.24; // 散落那片的倾斜角度
const FLY = 320, DAWN = 420, REST = 760, FALL = 950; // 各段动画的毫秒数
const FALLING = 3.2; // 每秒每秒落下几个屏幕高

const clamp = (v) => Math.min(1, Math.max(0, v));
const easeOut = (t) => 1 - (1 - t) ** 3;

export class Intro {
  /** onSnap：碎片归位；onReveal：碎片开始落下，该露出后面的界面了。 */
  constructor({ root, board, piece, onSnap, onReveal }) {
    Object.assign(this, { root, board, piece, onSnap, onReveal });
    this.ctx = board.getContext('2d');
    this.frame = this.frame.bind(this);
    this.still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.bindPiece();
  }

  open() {
    this.leaving = false;
    this.placedAt = this.fallAt = Infinity;
    this.enterAt = this.still ? -Infinity : performance.now();
    this.layout();
    this.observer = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = this.root;
      if (!this.leaving && (w !== this.w || h !== this.h)) this.layout();
    });
    this.observer.observe(this.root);
  }

  layout() {
    const w = this.w = this.root.clientWidth, h = this.h = this.root.clientHeight;
    const dpr = this.dpr = Math.min(devicePixelRatio || 1, 2, Math.sqrt(4e6 / (w * h)));
    const wide = w > h * 1.05;
    const size = Math.min(w, h) / (wide ? 4.6 : 4.3);
    const cols = Math.max(3, Math.round(w / size)), rows = Math.max(3, Math.round(h / size));
    const col = wide ? Math.floor(cols * 0.7) : 1, row = Math.max(1, Math.round(rows * 0.25) - 1);
    this.hole = row * cols + col;
    let seed = 1, cut;
    do cut = makeCut(w, h, cols, rows, seed++); while (!bulges(cut, this.hole) && seed < 400);
    this.cut = cut;
    this.home = [(col + 0.5) * cut.pw, (row + 0.5) * cut.ph];

    const textTop = this.root.querySelector('.intro-text').offsetTop;
    this.rest = this.restSpot(w, wide, textTop - 0.95 * cut.unit); // 再往下就碰到标题了

    const scene = { w, h, wide, unit: cut.unit, sun: this.home, horizon: h * (wide ? 0.6 : 0.5), textTop };
    this.margin = Math.ceil(TAB_REACH * cut.unit) + 2;
    this.cell = [cut.pw, cut.ph].map((v) => Math.ceil((v + 2 * this.margin) * dpr));
    this.dim?.remove();
    this.lit?.remove();
    this.dim = this.makeSprites(scene, false);
    this.lit = this.makeSprites(scene, true);

    const rand = mulberry32(7), far = Math.hypot(w, h) * 0.75;
    this.motion = Array.from({ length: cols * rows }, (_, i) => {
      const x = (i % cols + 0.5) * cut.pw, y = (Math.floor(i / cols) + 0.5) * cut.ph;
      return {
        x, y,
        enter: 420 * rand(),
        dawn: DAWN * clamp(Math.hypot(x - this.home[0], y - this.home[1]) / far),
        fall: 200 * (1 - y / h) + 120 * rand(),
        drift: (rand() - 0.5) * 0.5 * w,
        spin: (rand() - 0.5) * 5,
      };
    });

    this.board.width = Math.round(w * dpr);
    this.board.height = Math.round(h * dpr);
    this.board.style.width = `${w}px`;
    this.board.style.height = `${h}px`;

    const [cw, ch] = this.cell;
    this.piece.width = cw;
    this.piece.height = ch;
    this.piece.style.width = `${cw / dpr}px`;
    this.piece.style.height = `${ch / dpr}px`;
    this.piece.getContext('2d').drawImage(this.lit, ...this.cellOf(this.hole), cw, ch, 0, 0, cw, ch);
    this.moveTo(...this.rest);
    this.play();
  }

  /** 散落那片放哪：不压住文字，也不挡着空格。 */
  restSpot(w, wide, above) {
    const { pw, ph, unit } = this.cut, [hx, hy] = this.home;
    if (!wide) return [Math.min(w - 0.62 * pw, hx + 1.55 * pw), Math.min(hy + 1.1 * ph, above)];
    if (above > 0.8 * unit) return [0.3 * w, Math.min(hy, above)];
    return [hx - pw, hy + 1.6 * ph]; // 横放的手机太矮，标题上方放不下
  }

  cellOf(i) {
    const { cols } = this.cut, [cw, ch] = this.cell;
    return [(i % cols) * cw, Math.floor(i / cols) * ch];
  }

  /** 把整幅景色切成碎片，画在一张大图里。 */
  makeSprites(scene, lit) {
    const { cut, dpr, margin: m } = this, { w, h } = scene, [cw, ch] = this.cell;
    const picture = makeCanvas(w * dpr, h * dpr), p = picture.getContext('2d');
    p.scale(dpr, dpr);
    paintScene(p, scene, lit);

    const sheet = makeCanvas(cut.cols * cw, cut.rows * ch), ctx = sheet.getContext('2d');
    const line = Math.max(0.8, 0.007 * cut.unit);
    for (let i = 0; i < cut.cols * cut.rows; i++) {
      const [sx, sy] = this.cellOf(i), path = cut.piece(i);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.scale(dpr, dpr);
      ctx.translate(m - (i % cut.cols) * cut.pw, m - Math.floor(i / cut.cols) * cut.ph);
      ctx.clip(path);
      ctx.drawImage(picture, 0, 0, w, h);
      ctx.lineWidth = 2 * line;
      ctx.translate(line * 0.6, line * 0.6);
      ctx.strokeStyle = 'rgba(255,255,255,.2)';
      ctx.stroke(path);
      ctx.translate(-line * 1.2, -line * 1.2);
      ctx.strokeStyle = 'rgba(0,0,0,.4)';
      ctx.stroke(path);
      ctx.restore();
    }
    picture.width = 0; // iOS 的画布内存很紧，用完就放掉
    return sheet;
  }

  play() {
    cancelAnimationFrame(this.raf);
    this.frame(performance.now());
  }

  frame(now) {
    this.draw(now);
    if (this.leaving || now < this.enterAt + 900) this.raf = requestAnimationFrame(this.frame);
  }

  draw(now) {
    const { ctx, dpr, cut, h, margin: m } = this, [cw, ch] = this.cell;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, h);
    const placed = now >= this.placedAt;

    this.motion.forEach((p, i) => {
      if (i === this.hole && !placed) return;
      const e = easeOut(clamp((now - this.enterAt - p.enter) / 420));
      const lit = clamp((now - this.placedAt - p.dawn) / 280);
      const t = Math.max(0, now - this.fallAt - p.fall) / 1000;
      const y = p.y - (1 - e) * 0.4 * cut.ph + FALLING * h * t * t;
      if (!e || y > h + cut.ph) return;
      const turn = (1 - e) * p.spin * 0.12 + p.spin * t;
      ctx.setTransform(dpr, 0, 0, dpr, (p.x + p.drift * t) * dpr, y * dpr);
      ctx.rotate(turn);
      const box = [-cut.pw / 2 - m, -cut.ph / 2 - m, cw / dpr, ch / dpr];
      ctx.globalAlpha = e;
      if (lit < 1) ctx.drawImage(this.dim, ...this.cellOf(i), cw, ch, ...box);
      ctx.globalAlpha = e * lit;
      if (lit > 0) ctx.drawImage(this.lit, ...this.cellOf(i), cw, ch, ...box);
    });
    ctx.globalAlpha = 1;

    if (!placed) { // 空着的那一格，边上有一圈内阴影
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const path = cut.piece(this.hole);
      ctx.save();
      ctx.clip(path);
      ctx.fillStyle = 'rgba(8,24,24,.45)';
      ctx.fill(path);
      ctx.shadowColor = 'rgba(0,0,0,.9)';
      ctx.shadowBlur = 0.14 * cut.unit * dpr;
      ctx.shadowOffsetY = 0.03 * cut.unit * dpr;
      ctx.lineWidth = 2;
      ctx.stroke(path);
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- 那一片

  poseAt(x, y) {
    const far = Math.hypot(this.rest[0] - this.home[0], this.rest[1] - this.home[1]);
    const near = clamp(Math.hypot(x - this.home[0], y - this.home[1]) / far);
    const [cw, ch] = this.cell.map((v) => v / this.dpr);
    return `translate(${x - cw / 2}px, ${y - ch / 2}px) rotate(${TILT * near}rad)`; // 越靠近越摆正
  }

  moveTo(x, y) {
    this.at = [x, y];
    this.piece.style.transform = this.poseAt(x, y);
  }

  bindPiece() {
    const { piece } = this;
    let grab = null;
    piece.addEventListener('pointerdown', (e) => {
      if (this.leaving || e.button) return;
      e.preventDefault();
      piece.setPointerCapture(e.pointerId);
      grab = { id: e.pointerId, dx: this.at[0] - e.clientX, dy: this.at[1] - e.clientY, x: e.clientX, y: e.clientY, moved: false };
      piece.classList.add('held');
    });
    piece.addEventListener('pointermove', (e) => {
      if (!grab || e.pointerId !== grab.id || this.leaving) return;
      if (Math.hypot(e.clientX - grab.x, e.clientY - grab.y) > 6) grab.moved = true;
      if (grab.moved) this.moveTo(e.clientX + grab.dx, e.clientY + grab.dy);
    });
    const drop = (e) => {
      if (!grab || e.pointerId !== grab.id) return;
      const { moved } = grab;
      grab = null;
      piece.classList.remove('held');
      const off = Math.hypot(this.at[0] - this.home[0], this.at[1] - this.home[1]);
      if (e.type === 'pointerup' && (!moved || off < 0.5 * this.cut.unit)) this.place();
    };
    piece.addEventListener('pointerup', drop);
    piece.addEventListener('pointercancel', drop);
  }

  /** 碎片归位，天亮，散场。用定时器推进：页面在后台时动画会停，流程不能停。 */
  place() {
    if (this.leaving) return;
    this.leaving = true;
    this.root.classList.add('leaving');
    this.root.inert = true;
    if (this.still) {
      this.onSnap();
      this.onReveal();
      this.close();
      return;
    }
    const from = this.poseAt(...this.at), to = this.poseAt(...this.home);
    this.piece.style.transform = to;
    this.piece.animate?.([{ transform: from }, { transform: to }], { duration: FLY, easing: 'cubic-bezier(.3,.8,.4,1)' });
    setTimeout(() => {
      this.placedAt = performance.now();
      this.fallAt = this.placedAt + REST;
      this.piece.hidden = true;
      this.onSnap();
      this.play();
    }, FLY);
    setTimeout(() => this.onReveal(), FLY + REST);
    setTimeout(() => this.close(), FLY + REST + FALL);
  }

  close() {
    cancelAnimationFrame(this.raf);
    this.observer.disconnect();
    for (const canvas of [this.dim, this.lit, this.board, this.piece]) canvas.width = 0;
    this.leaving = false;
    this.root.remove();
  }
}

/** 四条边是不是都向外凸。太阳放在这样的一片上，才不会被凹口咬掉一块。 */
function bulges(cut, i) {
  const cx = (i % cut.cols + 0.5) * cut.pw, cy = (Math.floor(i / cut.cols) + 0.5) * cut.ph;
  return [0, 1, 2, 3].every((s) => {
    const [x, y] = cut.side(i, s)[4]; // 凸起顶端的控制点
    return s % 2 ? Math.abs(x - cx) > cut.pw / 2 : Math.abs(y - cy) > cut.ph / 2;
  });
}

function makeCanvas(w, h) {
  return Object.assign(document.createElement('canvas'), { width: Math.ceil(w), height: Math.ceil(h) });
}

// ---------------------------------------------------------------- 景色

const PALETTE = {
  dim: {
    sky: ['#0e272c', '#1c474a', '#4f827a', '#b5b48a'],
    glow: ['rgba(255,214,120,.34)', 'rgba(255,214,120,0)'],
    ridges: ['#47756d', '#2e5955', '#1b4042'],
    water: ['#5d8a7c', '#1f4b4c', '#0c2327'],
    glint: 'rgba(255,226,160,.2)',
    shore: '#0a1c20',
  },
  lit: {
    sky: ['#3c8a92', '#93bfa6', '#fbd083', '#ffe9b0'],
    glow: ['rgba(255,244,205,.95)', 'rgba(255,232,170,0)'],
    ridges: ['#e2a06c', '#ad6f5a', '#5b6156'],
    water: ['#ffd893', '#6aa395', '#1f5558'],
    glint: 'rgba(255,248,220,.8)',
    shore: '#17383b',
  },
};
const CREW = ['#ff6f59', '#4cc9f0', '#c77dff', '#80ed99']; // 和牌桌上四位玩家的颜色一致

function paintScene(ctx, { w, h, wide, unit, sun: [sx, sy], horizon, textTop }, lit) {
  const c = PALETTE[lit ? 'lit' : 'dim'], u = Math.min(w, h);
  const vertical = (stops, y0, y1) => {
    const g = ctx.createLinearGradient(0, y0, 0, y1);
    stops.forEach((s, i) => g.addColorStop(i / (stops.length - 1), s));
    return g;
  };

  ctx.fillStyle = vertical(c.sky, 0, horizon);
  ctx.fillRect(0, 0, w, horizon + 1);
  const glow = (x, y, r, [inner, outer]) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, inner);
    g.addColorStop(1, outer);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  };
  const rand = mulberry32(5);
  if (lit) {
    glow(sx, sy, 1.7 * unit, c.glow);
    ctx.fillStyle = '#ffc93c';
    ctx.beginPath();
    ctx.arc(sx, sy, 0.34 * unit, 0, 7);
    ctx.fill();
    ctx.strokeStyle = '#2c5a5c';
    ctx.lineWidth = Math.max(1.5, 0.004 * u);
    ctx.lineCap = 'round';
    for (const [dx, dy, s] of [[-1.45, -0.16, 1], [-1.15, 0.12, 0.8], [-1.85, 0.08, 0.7]]) {
      const x = sx + dx * unit, y = sy + dy * unit, r = 0.07 * unit * s;
      ctx.beginPath();
      ctx.moveTo(x - r, y - r * 0.5);
      ctx.quadraticCurveTo(x - r * 0.4, y - r * 0.7, x, y);
      ctx.quadraticCurveTo(x + r * 0.4, y - r * 0.7, x + r, y - r * 0.5);
      ctx.stroke();
    }
  } else {
    glow(sx, horizon, 0.62 * u, c.glow);
    ctx.fillStyle = '#e9f3ea';
    for (let i = 0; i < (w * h) / 9000; i++) {
      const x = rand() * w, y = rand() ** 1.6 * horizon * 0.7;
      ctx.globalAlpha = (0.2 + 0.7 * rand()) * (1 - y / horizon);
      ctx.beginPath();
      ctx.arc(x, y, 0.6 + 0.9 * rand(), 0, 7);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // 远山，越近越深
  c.ridges.forEach((color, k) => {
    const base = horizon - u * [0.17, 0.1, 0.035][k], amp = u * [0.075, 0.06, 0.035][k], f = [3.1, 4.7, 7.3][k] / u;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, horizon + 1);
    for (let x = 0; x <= w + 4; x += 4) {
      const a = x * f + k * 2.1;
      ctx.lineTo(x, base - amp * (Math.sin(a) + 0.45 * Math.sin(2.3 * a + 1) + 0.16 * Math.sin(6.1 * a)));
    }
    ctx.lineTo(w + 4, horizon + 1);
    ctx.fill();
  });

  // 湖面和太阳的倒影
  ctx.fillStyle = vertical(c.water, horizon, h);
  ctx.fillRect(0, horizon, w, h - horizon);
  ctx.fillStyle = c.glint;
  const depth = h - horizon;
  for (let k = 0; k < 16; k++) {
    const t = (k + 0.6) / 16, y = horizon + depth * t ** 1.25;
    const len = unit * (0.62 - 0.36 * t) * (0.45 + 0.75 * rand()), x = sx + (rand() - 0.5) * 0.3 * unit;
    const thick = Math.max(1.5, 0.008 * u * (0.5 + t));
    ctx.beginPath();
    ctx.ellipse(x, y, len, thick / 2, 0, 0, 7);
    ctx.fill();
  }

  const boatY = horizon + depth * (wide ? 0.34 : 0.17);
  if (wide || boatY + 0.05 * u < textTop) { // 小屏幕上标题会盖住船，那就不画
    paintBoat(ctx, wide ? sx + 0.55 * unit : 0.63 * w, boatY, 0.085 * u, c.shore, lit);
  }

  // 近岸和松树：左边高，给标题垫一块深色
  ctx.fillStyle = c.shore;
  const bank = (x) => h - depth * (wide
    ? 0.2 + 0.36 * clamp(1 - x / (0.62 * w)) ** 1.5 + 0.03 * Math.sin((9 * x) / u)
    : 0.6 + 0.12 * clamp(1 - x / w) + 0.02 * Math.sin((9 * x) / u));
  ctx.beginPath();
  ctx.moveTo(0, h);
  for (let x = 0; x <= w + 4; x += 4) ctx.lineTo(x, bank(x));
  ctx.lineTo(w + 4, h);
  ctx.fill();
  const pines = wide
    ? [[0.02, 0.3], [0.065, 0.22], [0.905, 0.3], [0.945, 0.42], [0.985, 0.34]]
    : [[0.03, 0.27], [0.12, 0.19], [0.93, 0.2], [0.995, 0.3]];
  for (const [fx, size] of pines) paintPine(ctx, fx * w, bank(fx * w) + 0.012 * u + 0.08 * size * u, size * u);
}

function paintPine(ctx, x, y, size) {
  ctx.beginPath();
  ctx.moveTo(x, y - size);
  for (const side of [1, -1]) {
    for (let k = 0; k < 6; k++) {
      const i = side > 0 ? k + 1 : 6 - k, r = 0.045 + 0.034 * i;
      const out = [x + side * r * size, y - size * (1 - i * 0.155)], notch = [x + side * r * 0.45 * size, out[1] - 0.02 * size];
      ctx.lineTo(...(side > 0 ? out : notch));
      ctx.lineTo(...(side > 0 ? notch : out));
    }
  }
  ctx.fill();
  ctx.fillRect(x - 0.018 * size, y - 0.1 * size, 0.036 * size, 0.12 * size);
}

/** 船上天亮前坐着三个人，空一个位子；天亮后四个人到齐。 */
function paintBoat(ctx, x, y, s, hull, lit) {
  CREW.forEach((color, i) => {
    if (!lit && i === 2) return;
    const px = x + (i - 1.5) * 0.62 * s, py = y - 0.12 * s;
    ctx.fillStyle = lit ? color : mix(color, '#12292b', 0.42);
    ctx.beginPath();
    ctx.ellipse(px, py, 0.22 * s, 0.42 * s, 0, Math.PI, 0);
    ctx.fill();
    ctx.fillStyle = lit ? '#ffe3bd' : '#8fa08c';
    ctx.beginPath();
    ctx.arc(px, py - 0.54 * s, 0.17 * s, 0, 7);
    ctx.fill();
  });
  ctx.fillStyle = hull;
  ctx.beginPath();
  ctx.moveTo(x - 1.75 * s, y - 0.34 * s);
  ctx.quadraticCurveTo(x, y + 0.1 * s, x + 1.75 * s, y - 0.34 * s);
  ctx.quadraticCurveTo(x + 1.35 * s, y + 0.42 * s, x + 0.9 * s, y + 0.42 * s);
  ctx.lineTo(x - 0.9 * s, y + 0.42 * s);
  ctx.quadraticCurveTo(x - 1.35 * s, y + 0.42 * s, x - 1.75 * s, y - 0.34 * s);
  ctx.fill();
}

function mix(a, b, t) {
  const at = (hex, i) => parseInt(hex.slice(i, i + 2), 16);
  return `rgb(${[1, 3, 5].map((i) => Math.round(at(a, i) * (1 - t) + at(b, i) * t)).join(' ')})`;
}
