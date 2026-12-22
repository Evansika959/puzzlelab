// 牌桌：画布渲染、镜头和指针操作。只认识拼图和玩家，不关心网络。

import { TAB_REACH, makeCut, traceEdge } from './shapes.js';

const MOVE_INTERVAL = 33; // 拖动时发送位置的间隔（毫秒）
const CURSOR_INTERVAL = 50;
// 吸附距离：至少是单片短边的 SNAP 倍，也至少是屏幕上这么多像素；服务端最多放宽到半片
const SNAP = 0.45, SNAP_MOUSE = 18, SNAP_TOUCH = 26;
const EASE_MS = 45; // 别人移动的碎片追上目标位置的时间常数
const CAMERA_MS = 140;
const FLASH_MS = 550;
const SWEEP_MS = 1600;
const EDGE_PAN = 36; // 拖着碎片靠近屏幕边缘这么近时，镜头跟着移动
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const makeCanvas = (w, h) => Object.assign(document.createElement('canvas'), {
  width: Math.max(1, Math.ceil(w)), height: Math.max(1, Math.ceil(h)),
});

/**
 * 图集：把大小相同的小图打包进少数几张大画布，并预先缩好 1/2 和 1/4 两档。
 * 缩小显示时直接用接近的那一档，就不需要浏览器的高质量缩放。
 * 那种缩放每次绘制都要重新生成多级纹理，几百片时一帧要上百毫秒。
 */
class Atlas {
  constructor(w, h, count) {
    this.w = Math.ceil(w / 4) * 4; // 4 的倍数，缩小后格子边界仍落在整像素上
    this.h = Math.ceil(h / 4) * 4;
    this.scratch = makeCanvas(this.w, this.h).getContext('2d');
    this.perRow = Math.max(1, Math.floor(4096 / this.w));
    this.perPage = this.perRow * Math.max(1, Math.floor(2048 / this.h));
    this.pages = []; // 原尺寸的各页
    this.levels = []; // levels[档位][页]
    for (let left = count; left > 0; left -= this.perPage) {
      const n = Math.min(left, this.perPage), cols = Math.min(n, this.perRow);
      this.pages.push(makeCanvas(cols * this.w, Math.ceil(n / this.perRow) * this.h).getContext('2d'));
    }
  }

  slot(i) {
    const k = i % this.perPage;
    return [Math.floor(i / this.perPage), (k % this.perRow) * this.w, Math.floor(k / this.perRow) * this.h];
  }

  /** 先在草稿画布上画好再贴进图集，这样混合模式不会影响到别的格子。 */
  put(i, paint) {
    const s = this.scratch;
    s.save();
    s.clearRect(0, 0, this.w, this.h);
    paint(s);
    s.restore();
    const [page, x, y] = this.slot(i);
    this.pages[page].drawImage(s.canvas, x, y);
  }

  /** 全部画好之后调用，生成缩小的几档。 */
  finish() {
    this.levels = [this.pages.map((p) => p.canvas)];
    for (let n = 1; n <= 2; n++) {
      this.levels.push(this.levels[n - 1].map((src) => {
        const half = makeCanvas(src.width / 2, src.height / 2);
        half.getContext('2d').drawImage(src, 0, 0, half.width, half.height);
        return half;
      }));
    }
    this.scratch.canvas.width = 0;
    this.pages = this.scratch = null;
  }

  /** iOS 的画布总内存有限，又不会及时回收，换图时要主动释放。 */
  release() {
    for (const canvas of this.levels.flat()) canvas.width = canvas.height = 0;
  }

  /** @param shrink 屏幕像素 / 图集像素，决定用哪一档 */
  level(shrink) {
    return shrink <= 0.25 ? 2 : shrink <= 0.5 ? 1 : 0;
  }

  draw(ctx, level, i, x, y, w, h) {
    const [page, sx, sy] = this.slot(i), k = 1 / (1 << level);
    ctx.drawImage(this.levels[level][page], sx * k, sy * k, this.w * k, this.h * k, x, y, w, h);
  }
}

export class Table {
  /** @param handlers { grab(id), move(id,x,y), drop(id,x,y,reach), cursor(x,y), insets() } */
  constructor(canvas, handlers) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.handlers = handlers;
    this.hitCtx = makeCanvas(1, 1).getContext('2d');
    this.layer = makeCanvas(1, 1).getContext('2d'); // 静止内容的缓存
    this.layerKey = '';
    this.revision = 0; // 碎片的归属、层次变化时加一
    canvas.style.background = `url(${makeFelt()})`;
    this.players = new Map(); // id -> { name, color }
    this.cursors = new Map(); // id -> { x, y, tx, ty }
    this.groups = new Map();
    this.view = { scale: 1, x: 0, y: 0 };
    this.pointers = new Map();
    this.enabled = false;
    this.ghost = false;
    this.me = null;
    this.drag = null;
    this.frameId = 0;
    this.bindInput();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  // ---------------------------------------------------------------- 数据

  load(puzzle, image) {
    this.puzzle = puzzle;
    this.image = image;
    this.pan = this.pinch = null;
    this.sweepStart = 0;
    this.cut = makeCut(puzzle.w, puzzle.h, puzzle.cols, puzzle.rows, puzzle.seed);
    this.margin = Math.ceil(TAB_REACH * this.cut.unit) + 3;
    this.shadowMargin = this.margin * 1.5;
    this.shadowScale = Math.min(1, 40 / this.cut.unit);

    this.sprites?.release();
    this.shadows?.release();
    const count = puzzle.cols * puzzle.rows;
    const cell = (margin, k) => [(this.cut.pw + 2 * margin) * k, (this.cut.ph + 2 * margin) * k];
    this.sprites = new Atlas(...cell(this.margin, 1), count);
    this.shadows = new Atlas(...cell(this.shadowMargin, this.shadowScale), count);
    this.paths = [];
    for (let i = 0; i < count; i++) {
      this.paths.push(this.cut.piece(i));
      this.sprites.put(i, (ctx) => this.paintSprite(ctx, i));
      this.shadows.put(i, (ctx) => this.paintShadow(ctx, i));
    }
    this.sprites.finish();
    this.shadows.finish();
    this.sync(puzzle);
    this.resize();
    this.fit();
  }

  /** 只换碎片状态，不动镜头和预渲染的图。断线重连时用。 */
  sync(puzzle) {
    this.drag = null;
    this.cursors.clear();
    this.groups.clear();
    for (const g of puzzle.groups) this.putGroup(g);
    this.invalidate();
  }

  /** 新增或更新一组。位置只改目标值，由动画平滑追过去。 */
  putGroup(data) {
    let g = this.groups.get(data.id);
    if (!g) {
      g = { id: data.id, x: data.x, y: data.y, flash: 0 };
      this.groups.set(g.id, g);
    }
    Object.assign(g, { tx: data.x, ty: data.y, z: data.z, locked: data.locked, holder: data.holder });
    if (g.pieces?.length !== data.pieces.length) {
      g.pieces = data.pieces;
      g.outline = this.outlineOf(data.pieces);
    }
    this.touch();
    return g;
  }

  /** 一组碎片的外轮廓：只取另一侧不属于本组的边。 */
  outlineOf(pieces) {
    const { cols, rows } = this.puzzle;
    const own = new Set(pieces);
    const path = new Path2D();
    for (const i of pieces) {
      const r = Math.floor(i / cols), c = i % cols;
      const next = [
        r > 0 ? i - cols : -1, c < cols - 1 ? i + 1 : -1,
        r < rows - 1 ? i + cols : -1, c > 0 ? i - 1 : -1,
      ];
      next.forEach((n, s) => {
        if (own.has(n)) return;
        const pts = this.cut.side(i, s);
        path.moveTo(...pts[0]);
        traceEdge(path, pts);
      });
    }
    return path;
  }

  onGrab({ g: id, by, z }) {
    const g = this.groups.get(id);
    if (!g) return;
    g.z = z;
    // 自己放下又立刻抓起时，迟到的确认不影响正在进行的拖动
    if (!(by === this.me && this.drag?.id !== id)) g.holder = by;
    this.touch();
  }

  onDeny({ g: id, group }) {
    if (this.drag?.id === id) this.drag = null;
    if (group) this.putGroup(group);
    this.invalidate();
  }

  onMove({ g: id, x, y }) {
    const g = this.groups.get(id);
    if (!g) return;
    g.tx = x;
    g.ty = y;
    this.invalidate();
  }

  onSettle({ group, removed, locked, done }) {
    for (const id of removed) {
      this.groups.delete(id);
      if (this.drag?.id === id) this.drag = null;
    }
    const redragging = this.drag?.id === group.id;
    const g = this.putGroup(group);
    if (redragging) {
      if (g.locked) this.drag = null;
      else g.holder = this.me;
      this.touch();
    }
    if (removed.length || locked) g.flash = performance.now();
    if (done) this.sweepStart = performance.now();
    this.updateCursorStyle();
    this.invalidate();
  }

  onCursor({ by, x, y }) {
    const c = this.cursors.get(by);
    if (c) Object.assign(c, { tx: x, ty: y });
    else this.cursors.set(by, { x, y, tx: x, ty: y });
    this.invalidate();
  }

  setPlayers(players) {
    this.players = new Map(players.map((p) => [p.id, p]));
    for (const id of this.cursors.keys()) {
      if (!this.players.get(id)?.online) this.cursors.delete(id);
    }
    this.invalidate();
  }

  setEnabled(on) {
    this.enabled = on;
    if (!on && this.drag) {
      const g = this.groups.get(this.drag.id);
      if (g) { g.tx = g.x; g.ty = g.y; g.holder = null; }
      this.drag = null;
      this.touch();
    }
    this.updateCursorStyle();
    this.invalidate();
  }

  setGhost(on) {
    this.ghost = on;
    this.invalidate();
  }

  // ---------------------------------------------------------------- 预渲染

  pieceOrigin(i) {
    const { cols } = this.puzzle;
    return [(i % cols) * this.cut.pw, Math.floor(i / cols) * this.cut.ph];
  }

  paintSprite(ctx, i) {
    const { pw, ph, unit } = this.cut, m = this.margin, path = this.paths[i];
    const [ox, oy] = this.pieceOrigin(i);
    ctx.translate(m - ox, m - oy);
    // 蒙版比实际形状胖半个像素，拼在一起时不会漏出底色细缝
    ctx.lineWidth = 1;
    ctx.fill(path);
    ctx.stroke(path);
    ctx.globalCompositeOperation = 'source-in';
    const sx = Math.max(0, ox - m), sy = Math.max(0, oy - m);
    const sw = Math.min(this.puzzle.w, ox + pw + m) - sx;
    const sh = Math.min(this.puzzle.h, oy + ph + m) - sy;
    ctx.drawImage(this.image, sx, sy, sw, sh, sx, sy, sw, sh);
    // 左上受光、右下背光，做出纸板厚度
    ctx.globalCompositeOperation = 'source-atop';
    const b = Math.max(0.8, unit * 0.014);
    ctx.lineWidth = b * 1.6;
    ctx.translate(b * 0.7, b * 0.7);
    ctx.strokeStyle = 'rgba(255,255,255,.42)';
    ctx.stroke(path);
    ctx.translate(-b * 1.4, -b * 1.4);
    ctx.strokeStyle = 'rgba(0,0,0,.38)';
    ctx.stroke(path);
  }

  /** 低分辨率的模糊剪影，画碎片前垫在下面。 */
  paintShadow(ctx, i) {
    const m = this.shadowMargin, k = this.shadowScale, away = 4 * ctx.canvas.width;
    const [ox, oy] = this.pieceOrigin(i);
    ctx.shadowColor = '#000';
    ctx.shadowBlur = 0.09 * this.cut.unit * k;
    ctx.shadowOffsetX = away; // 本体画到画布外，只留下影子
    ctx.translate(-away, 0);
    ctx.scale(k, k);
    ctx.translate(m - ox, m - oy);
    ctx.fill(this.paths[i]);
  }

  // ---------------------------------------------------------------- 镜头

  resize() {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const old = this.size;
    this.size = { w, h, dpr };
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (this.puzzle) {
      if (!old) this.framing = 'table';
      if (this.framing) this.reframe();
      else { // 自己缩放过的只保持中心不动
        this.fitScale = this.viewFor(...this.puzzle.table).scale; // 缩放上下限跟着屏幕变
        this.view.x += (w - old.w) / 2;
        this.view.y += (h - old.h) / 2;
      }
      this.draw(performance.now()); // 改画布尺寸会清空内容，立即补画避免闪烁
    }
  }

  /** 屏幕旋转、排行榜开合之后，按原来的取景重新摆好。自己缩放过的不去动它。 */
  reframe() {
    if (this.framing === 'table') this.fit();
    else if (this.framing === 'board') {
      this.focusBoard();
      this.view = this.viewTarget;
      this.viewTarget = null;
    }
  }

  /** 让整张桌子刚好放进屏幕。 */
  fit() {
    if (!this.size || !this.puzzle) return;
    this.view = this.viewFor(...this.puzzle.table);
    this.fitScale = this.view.scale;
    this.framing = 'table';
    this.viewTarget = null;
    this.invalidate();
  }

  /** 让一块矩形（拼图坐标）刚好放进屏幕上没被按钮挡住的区域。 */
  viewFor(x0, y0, x1, y1) {
    const views = this.handlers.insets().map(({ top, right, bottom, left }) => {
      const w = Math.max(80, this.size.w - left - right), h = Math.max(80, this.size.h - top - bottom);
      const scale = Math.min(w / (x1 - x0), h / (y1 - y0));
      return {
        scale,
        x: left + w / 2 - ((x0 + x1) / 2) * scale,
        y: top + h / 2 - ((y0 + y1) / 2) * scale,
      };
    });
    return views.reduce((a, b) => (b.scale > a.scale ? b : a)); // 哪种让法显得大就用哪种
  }

  /** 单片在屏幕上的大小（像素）。 */
  get pieceSize() {
    return this.cut.unit * this.view.scale;
  }

  /** 镜头平滑移到底板上，让整幅图完整可见。 */
  focusBoard() {
    this.viewTarget = this.viewFor(0, 0, this.puzzle.w, this.puzzle.h);
    this.framing = 'board';
    this.invalidate();
  }

  zoomAt(px, py, factor) {
    this.viewTarget = null;
    const v = this.view;
    const scale = Math.min(Math.max(v.scale * factor, this.fitScale * 0.6), Math.max(2, this.fitScale * 6));
    v.x = px - ((px - v.x) * scale) / v.scale;
    v.y = py - ((py - v.y) * scale) / v.scale;
    v.scale = scale;
    this.framing = null;
    this.invalidate();
  }

  panBy(dx, dy) {
    this.viewTarget = null;
    this.view.x += dx;
    this.view.y += dy;
    this.framing = null;
    this.invalidate();
  }

  toWorld(px, py) {
    const v = this.view;
    return [(px - v.x) / v.scale, (py - v.y) / v.scale];
  }

  // ---------------------------------------------------------------- 指针

  bindInput() {
    const cv = this.canvas;
    const at = (e) => {
      const r = cv.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };

    cv.addEventListener('pointerdown', (e) => {
      if (!this.puzzle) return;
      const [px, py] = at(e);
      if (e.isPrimary) this.letGo(); // 系统手势有时会吞掉抬手事件，别留下残余的手指
      cv.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, [px, py]);
      if (this.pointers.size === 2) {
        // 第二根手指落下：放开碎片，改成双指缩放
        this.endDrag();
        this.pan = null;
        this.pinch = this.pinchState();
      } else if (this.pointers.size === 1) {
        const id = e.button === 0 ? this.hit(px, py, e.pointerType !== 'mouse') : undefined;
        if (id === undefined) this.pan = [px, py];
        else if (id !== null) this.startDrag(id, px, py, e.pointerType !== 'mouse'); // 对方正拿着的：不动，也不平移桌面
      }
      this.updateCursorStyle();
    });

    cv.addEventListener('pointermove', (e) => {
      if (!this.puzzle) return;
      const [px, py] = at(e);
      this.hover = e.pointerType === 'mouse' ? [px, py] : null;
      if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, [px, py]);
      if (this.pinch) {
        if (this.pointers.size < 2) return;
        const next = this.pinchState();
        this.panBy(next.x - this.pinch.x, next.y - this.pinch.y);
        this.zoomAt(next.x, next.y, next.dist / this.pinch.dist);
        this.pinch = next;
      } else if (this.drag) {
        Object.assign(this.drag, { px, py });
        this.moveDragged();
      } else if (this.pan) {
        this.panBy(px - this.pan[0], py - this.pan[1]);
        this.pan = [px, py];
      } else {
        this.updateCursorStyle();
      }
      const now = performance.now();
      if (this.enabled && now - (this.cursorSent || 0) > CURSOR_INTERVAL) {
        this.cursorSent = now;
        this.handlers.cursor(...this.toWorld(px, py));
      }
    });

    const up = (e) => {
      if (!this.pointers.delete(e.pointerId)) return;
      if (this.pinch) {
        // 双指缩放结束后，剩下的那根手指继续平移
        if (this.pointers.size < 2) {
          this.pinch = null;
          this.pan = this.pointers.size ? [...this.pointers.values()][0] : null;
        } else {
          this.pinch = this.pinchState(); // 三指变两指，换一对手指重新起算
        }
      } else {
        this.endDrag();
        this.pan = null;
      }
      this.updateCursorStyle();
    };
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    // iOS：不拦的话，从屏幕左边缘拖碎片会变成「返回上一页」，长按会弹出放大镜
    cv.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    // Safari 的触控板捏合走单独的 gesture 事件；手指捏合已经由上面处理了
    let gesture = 1;
    cv.addEventListener('gesturestart', (e) => {
      e.preventDefault();
      gesture = 1;
    });
    cv.addEventListener('gesturechange', (e) => {
      e.preventDefault();
      if (!this.puzzle || this.pointers.size) return;
      this.zoomAt(...at(e), e.scale / gesture);
      gesture = e.scale;
    });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!this.puzzle) return;
      const unit = e.deltaMode === 1 ? 33 : 1; // Firefox 的滚轮按行计
      const speed = e.ctrlKey ? 0.01 : 0.0015; // 触控板捏合的 delta 很小
      const delta = Math.max(-150, Math.min(150, e.deltaY * unit));
      this.zoomAt(...at(e), Math.exp(-delta * speed));
      if (this.drag) this.moveDragged();
    }, { passive: false });
  }

  pinchState() {
    const [a, b] = [...this.pointers.values()];
    return {
      x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2,
      dist: Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1])),
    };
  }

  startDrag(id, px, py, touch) {
    const g = this.groups.get(id);
    const [wx, wy] = this.toWorld(px, py);
    this.drag = { id, dx: g.x - wx, dy: g.y - wy, px, py, sent: 0, moved: false, touch, from: [g.x, g.y] };
    g.holder = this.me; // 先在本地拿起来，服务端拒绝时再退回
    this.touch();
    this.handlers.grab(id);
  }

  moveDragged() {
    const d = this.drag, g = this.groups.get(d.id);
    const [wx, wy] = this.toWorld(d.px, d.py);
    g.x = g.tx = wx + d.dx;
    g.y = g.ty = wy + d.dy;
    d.moved = true;
    this.invalidate();
  }

  /** 放下手里的一切：碎片、平移、缩放。 */
  letGo() {
    this.endDrag();
    this.pointers.clear();
    this.pan = this.pinch = null;
  }

  endDrag() {
    if (!this.drag) return;
    const d = this.drag, g = this.groups.get(d.id);
    this.drag = null;
    g.holder = null;
    this.touch();
    this.handlers.drop(g.id, g.x, g.y, this.reach(d, g));
  }

  /** 松手时离正确位置多近算对上（图片像素）。按屏幕上的手感算，缩小看全桌时也一样好对。 */
  reach({ touch, from }, g) {
    const { scale } = this.view;
    if (Math.hypot(g.x - from[0], g.y - from[1]) * scale < 4) return 0; // 只是点了一下，没想拼
    return Math.max(SNAP * this.cut.unit, (touch ? SNAP_TOUCH : SNAP_MOUSE) / scale);
  }

  /**
   * 屏幕坐标下最上面那组碎片。手指不够准，点空时在周围再找一圈。
   * undefined：什么都没碰到；null：碰到了别人拿着的；数字：可以拿的组。
   */
  hit(px, py, fuzzy = false) {
    if (!this.enabled) return undefined;
    const found = this.hitExact(px, py);
    if (found !== undefined || !fuzzy) return found;
    for (const r of [8, 16]) {
      for (let k = 0; k < 8; k++) {
        const a = (k * Math.PI) / 4;
        const id = this.hitExact(px + r * Math.cos(a), py + r * Math.sin(a));
        if (id != null) return id;
      }
    }
    return undefined;
  }

  hitExact(px, py) {
    const { cols, rows } = this.puzzle, { pw, ph } = this.cut;
    const [wx, wy] = this.toWorld(px, py);
    const order = this.sorted();
    for (let k = order.length - 1; k >= 0; k--) {
      const g = order[k];
      if (g.locked) break; // 固定的都排在最下面
      const x = wx - g.x, y = wy - g.y;
      const c0 = Math.floor(x / pw), r0 = Math.floor(y / ph);
      for (let r = Math.max(0, r0 - 1); r <= Math.min(rows - 1, r0 + 1); r++) {
        for (let c = Math.max(0, c0 - 1); c <= Math.min(cols - 1, c0 + 1); c++) {
          const i = r * cols + c;
          if (g.pieces.includes(i) && this.hitCtx.isPointInPath(this.paths[i], x, y)) {
            return g.holder === null || g.holder === this.me ? g.id : null;
          }
        }
      }
    }
    return undefined;
  }

  updateCursorStyle() {
    let style = 'default';
    if (this.drag || this.pan) style = 'grabbing';
    else if (this.hover && this.puzzle) {
      const id = this.hit(...this.hover);
      if (id !== undefined) style = id === null ? 'not-allowed' : 'grab';
    }
    if (style !== this.cursorStyle) this.canvas.style.cursor = this.cursorStyle = style;
  }

  // ---------------------------------------------------------------- 渲染

  /** 从下到上：固定的 → 大块 → 小块 → 正被拿着的。小碎片因此永远不会被大块盖住。 */
  sorted() {
    const rank = (g) => (g.locked ? 0 : g.holder === null ? 1 : 2);
    this.order ??= [...this.groups.values()].sort((a, b) =>
      rank(a) - rank(b) || b.pieces.length - a.pieces.length || a.z - b.z);
    return this.order;
  }

  /** 碎片的归属、层次或位置有变化：重排层次，静止层作废。 */
  touch() {
    this.order = null;
    this.revision++;
    this.invalidate();
  }

  invalidate() {
    this.frameId ||= requestAnimationFrame((now) => this.frame(now));
  }

  frame(now) {
    this.frameId = 0;
    if (!this.puzzle || !this.size) return;
    const dt = Math.min(100, now - (this.lastFrame || now - 16));
    this.lastFrame = now;
    let busy = false;

    if (this.drag) {
      busy = true;
      this.edgePan(dt);
      const d = this.drag, g = this.groups.get(d.id);
      if (d.moved && now - d.sent > MOVE_INTERVAL) {
        d.sent = now;
        d.moved = false;
        this.handlers.move(g.id, g.x, g.y);
      }
    }

    const ease = 1 - Math.exp(-dt / EASE_MS);
    const chase = (o) => {
      const dx = o.tx - o.x, dy = o.ty - o.y;
      if (dx === 0 && dy === 0) return;
      if (Math.hypot(dx, dy) * this.view.scale < 0.3) { o.x = o.tx; o.y = o.ty; return; }
      o.x += dx * ease;
      o.y += dy * ease;
      busy = true;
    };
    for (const g of this.groups.values()) if (g.id !== this.drag?.id) chase(g);
    for (const c of this.cursors.values()) chase(c);

    if (this.viewTarget) {
      const v = this.view, to = this.viewTarget;
      const near = Math.abs(to.scale / v.scale - 1) < 0.002 && Math.hypot(to.x - v.x, to.y - v.y) < 0.5;
      const step = near || reducedMotion.matches ? 1 : 1 - Math.exp(-dt / CAMERA_MS);
      for (const key of ['scale', 'x', 'y']) v[key] += (to[key] - v[key]) * step;
      if (step === 1) this.viewTarget = null;
      busy = true;
    }

    if (this.draw(now)) busy = true;
    if (busy) this.invalidate();
    else this.lastFrame = 0;
  }

  /** 放大后拖到屏幕边缘时移动镜头；那一侧已经看到桌边就不动。 */
  edgePan(dt) {
    const d = this.drag, { w, h } = this.size, v = this.view;
    const [x0, y0, x1, y1] = this.puzzle.table;
    const push = (p, size, lo, hi) => {
      if (p < EDGE_PAN && lo < 0) return (EDGE_PAN - Math.max(0, p)) / EDGE_PAN;
      if (p > size - EDGE_PAN && hi > size) return -(EDGE_PAN - Math.max(0, size - p)) / EDGE_PAN;
      return 0;
    };
    const dx = push(d.px, w, x0 * v.scale + v.x, x1 * v.scale + v.x);
    const dy = push(d.py, h, y0 * v.scale + v.y, y1 * v.scale + v.y);
    if (!dx && !dy) return;
    this.panBy(dx * dt * 0.7, dy * dt * 0.7);
    this.moveDragged();
  }

  /** 把 ctx 的坐标系设成某个偏移下的拼图坐标。 */
  toGroup(ctx, gx = 0, gy = 0) {
    const v = this.view, { dpr } = this.size, k = v.scale * dpr;
    ctx.setTransform(k, 0, 0, k, (v.x + gx * v.scale) * dpr, (v.y + gy * v.scale) * dpr);
  }

  /** 画一帧，返回是否还有进行中的特效。 */
  draw(now) {
    const { ctx, canvas, view: v } = this, { dpr } = this.size;
    let effects = false;

    // 正在动的单独画，其余的进静止层。拖动时每帧只需贴一张图加画几片
    const active = this.sorted().filter((g) => g.holder !== null || g.x !== g.tx || g.y !== g.ty);
    const key = [v.scale, v.x, v.y, canvas.width, canvas.height, this.ghost, this.revision, ...active.map((g) => g.id)].join();
    if (key !== this.layerKey) {
      this.layerKey = key;
      this.drawLayer(new Set(active));
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(this.layer.canvas, 0, 0);
    for (const g of active) this.drawGroup(ctx, g);

    for (const g of this.groups.values()) {
      if (!g.flash) continue;
      const t = (now - g.flash) / FLASH_MS;
      if (t >= 1) { g.flash = 0; continue; }
      effects = true;
      this.toGroup(ctx, g.x, g.y);
      ctx.globalAlpha = 1 - Math.max(0, t);
      ctx.lineWidth = 4 / v.scale;
      ctx.strokeStyle = '#ffd449';
      ctx.stroke(g.outline);
      ctx.globalAlpha = 1;
    }

    if (this.sweepStart && !reducedMotion.matches) {
      const t = (now - this.sweepStart) / SWEEP_MS;
      if (t >= 1) this.sweepStart = 0;
      else {
        effects = true;
        this.drawSweep(ctx, Math.max(0, t));
      }
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const [id, c] of this.cursors) {
      const player = this.players.get(id);
      if (player) drawCursor(ctx, c.x * v.scale + v.x, c.y * v.scale + v.y, player);
    }
    return effects;
  }

  /** 静止层：底板和所有没在动的碎片。 */
  drawLayer(active) {
    const ctx = this.layer, cv = ctx.canvas, { w, h } = this.puzzle;
    if (cv.width !== this.canvas.width || cv.height !== this.canvas.height) {
      cv.width = this.canvas.width;
      cv.height = this.canvas.height;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);

    this.toGroup(ctx);
    ctx.fillStyle = 'rgba(0,0,0,.17)';
    ctx.fillRect(0, 0, w, h);
    if (this.ghost) {
      ctx.globalAlpha = 0.22;
      ctx.drawImage(this.image, 0, 0, w, h);
      ctx.globalAlpha = 1;
    }
    ctx.lineWidth = 1.5 / this.view.scale;
    ctx.strokeStyle = 'rgba(255,255,255,.28)';
    ctx.strokeRect(0, 0, w, h);

    for (const g of this.sorted()) if (!active.has(g)) this.drawGroup(ctx, g);
  }

  drawGroup(ctx, g) {
    const { sprites, shadows, margin: m, shadowMargin: sm, shadowScale } = this;
    const { pw, ph, unit } = this.cut, { w, h, dpr } = this.size;
    const [vx0, vy0] = this.toWorld(0, 0), [vx1, vy1] = this.toWorld(w, h);
    const visible = [];
    for (const i of g.pieces) {
      const [ox, oy] = this.pieceOrigin(i), x = ox + g.x, y = oy + g.y;
      if (x + pw + sm > vx0 && x - sm < vx1 && y + ph + sm > vy0 && y - sm < vy1) visible.push([i, ox, oy]);
    }
    if (!visible.length) return;

    const held = g.holder !== null, k = this.view.scale * dpr;
    ctx.imageSmoothingQuality = 'low';
    if (!g.locked) {
      const lift = held ? 0.13 * unit : 0.035 * unit;
      const level = shadows.level(k / shadowScale);
      const sw = shadows.w / shadowScale, sh = shadows.h / shadowScale;
      this.toGroup(ctx, g.x + lift * 0.6, g.y + lift);
      ctx.globalAlpha = held ? 0.4 : 0.55;
      for (const [i, ox, oy] of visible) shadows.draw(ctx, level, i, ox - sm, oy - sm, sw, sh);
      ctx.globalAlpha = 1;
    }
    this.toGroup(ctx, g.x, g.y);
    const level = sprites.level(k);
    for (const [i, ox, oy] of visible) sprites.draw(ctx, level, i, ox - m, oy - m, sprites.w, sprites.h);

    if (held && g.holder !== this.me) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3 / this.view.scale;
      ctx.strokeStyle = this.players.get(g.holder)?.color ?? '#fff';
      ctx.stroke(g.outline);
    }
  }

  /** 拼完时一道光扫过整幅图。 */
  drawSweep(ctx, t) {
    const { w, h } = this.puzzle, band = w * 0.35;
    const x = -band + t * (w + h * 0.4 + 2 * band);
    this.toGroup(ctx);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    ctx.transform(1, 0, -0.4, 1, 0, 0);
    const grad = ctx.createLinearGradient(x - band, 0, x, 0);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(0.5, 'rgba(255,255,255,.6)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(x - band, 0, band, h);
    ctx.restore();
  }
}

/** 带细微噪点的绒布纹理。做成 CSS 背景，不必每帧重画。 */
function makeFelt() {
  const size = 256, tile = makeCanvas(size, size), t = tile.getContext('2d');
  t.fillStyle = '#2f5551';
  t.fillRect(0, 0, size, size);
  const image = t.getImageData(0, 0, size, size), px = image.data;
  for (let i = 0; i < px.length; i += 4) {
    const n = (Math.random() - 0.5) * 10;
    for (let c = 0; c < 3; c++) px[i + c] += n;
  }
  t.putImageData(image, 0, 0);
  return tile.toDataURL();
}

function drawCursor(ctx, x, y, { name, color }) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 17);
  ctx.lineTo(4.6, 12.8);
  ctx.lineTo(12, 12.4);
  ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#14211f';
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.font = '600 12px "PingFang SC","Microsoft YaHei UI","Microsoft YaHei",sans-serif';
  const w = ctx.measureText(name).width + 12;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(11, 16, w, 20, 6);
  else ctx.rect(11, 16, w, 20); // iOS 15 还没有 roundRect
  ctx.fill();
  ctx.fillStyle = '#14211f';
  ctx.textBaseline = 'middle';
  ctx.fillText(name, 17, 26.5);
  ctx.restore();
}
