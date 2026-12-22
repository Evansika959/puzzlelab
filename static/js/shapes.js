// 拼图的切割形状。所有人用同一个 seed 算出完全相同的切线，所以不需要传输形状。

/** 可复现的伪随机数。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 片数范围，和 game.py 里的限制一致。 */
export const LIMITS = { side: [2, 100], total: [4, 1000] };

/**
 * 选一个片数接近 target、每片又大致是正方形的网格。
 * 稍微拉长一点看不出来，所以形状的代价取平方，优先照顾片数。
 */
export function chooseGrid(w, h, target) {
  const [min, max] = LIMITS.side;
  let best = null;
  for (let rows = min; rows <= Math.min(max, target / min); rows++) {
    const square = (rows * w) / h; // 每片正好是正方形时的列数
    const exact = target / rows; // 片数正好时的列数
    for (const c of [Math.floor(square), Math.ceil(square), Math.floor(exact), Math.ceil(exact)]) {
      const cols = Math.min(max, Math.max(min, c));
      if (cols * rows > LIMITS.total[1]) continue;
      const miss = Math.abs(Math.log((cols * rows) / target));
      const stretch = Math.log(square / cols);
      const cost = 4 * miss + 6 * stretch * stretch;
      if (!best || cost < best.cost) best = { cols, rows, cost };
    }
  }
  return { cols: best.cols, rows: best.rows };
}

const TAB = 0.1; // 凸起大小
const JITTER = 0.035; // 每条边的随机变化

/** 凸起最多伸出单片短边的这么多。 */
export const TAB_REACH = 0.32;

/**
 * 生成一整排相连的边。每条边是 10 个控制点（三段三次贝塞尔）。
 * @param at (沿边 0~1, 垂直偏移) -> [x, y]
 */
function makeEdge(rand, prevSlope, at) {
  const j = () => (rand() * 2 - 1) * JITTER;
  const dir = rand() < 0.5 ? 1 : -1;
  // 起点的斜率接着上一条边，交叉处才不会有折角
  const a = prevSlope === null ? j() : prevSlope * dir;
  const b = j(), c = j(), d = j(), e = j();
  const t = TAB;
  const pts = [
    [0, 0], [0.2, a], [0.5 + b + d, -t + c],
    [0.5 - t + b, t + c], [0.5 - 2 * t + b - d, 3 * t + c], [0.5 + 2 * t + b - d, 3 * t + c],
    [0.5 + t + b, t + c], [0.5 + b + d, -t + c], [0.8, e], [1, 0],
  ].map(([l, w]) => at(l, w * dir));
  return { pts, slope: -e * dir };
}

/** 返回 { pw, ph, piece(i) -> Path2D, side(i, 边) }，坐标都在整幅图的坐标系里。 */
export function makeCut(w, h, cols, rows, seed) {
  const rand = mulberry32(seed);
  const pw = w / cols, ph = h / rows, unit = Math.min(pw, ph);

  // hor[r][c]：第 r 条水平线在第 c 列的一段；ver[c][r]：第 c 条竖线在第 r 行的一段
  const hor = [], ver = [];
  for (let r = 0; r <= rows; r++) {
    const y = r * ph;
    let slope = null;
    hor.push(Array.from({ length: cols }, (_, c) => {
      if (r === 0 || r === rows) return [[c * pw, y], [(c + 1) * pw, y]];
      const edge = makeEdge(rand, slope, (l, off) => [(c + l) * pw, y + off * unit]);
      slope = edge.slope;
      return edge.pts;
    }));
  }
  for (let c = 0; c <= cols; c++) {
    const x = c * pw;
    let slope = null;
    ver.push(Array.from({ length: rows }, (_, r) => {
      if (c === 0 || c === cols) return [[x, r * ph], [x, (r + 1) * ph]];
      const edge = makeEdge(rand, slope, (l, off) => [x + off * unit, (r + l) * ph]);
      slope = edge.slope;
      return edge.pts;
    }));
  }

  /** 顺时针四条边：0 上、1 右、2 下、3 左。 */
  const side = (i, s) => {
    const r = Math.floor(i / cols), c = i % cols;
    if (s === 0) return hor[r][c];
    if (s === 1) return ver[c + 1][r];
    if (s === 2) return [...hor[r + 1][c]].reverse();
    return [...ver[c][r]].reverse();
  };

  return {
    pw, ph, unit, cols, rows, side,
    piece(i) {
      const path = new Path2D();
      path.moveTo(...side(i, 0)[0]);
      for (let s = 0; s < 4; s++) traceEdge(path, side(i, s));
      path.closePath();
      return path;
    },
    /** 所有内部切线，用来在预览图上画出切法。 */
    lines() {
      const path = new Path2D();
      const add = (pts) => { path.moveTo(...pts[0]); traceEdge(path, pts); };
      hor.slice(1, -1).flat().forEach(add);
      ver.slice(1, -1).flat().forEach(add);
      return path;
    },
  };
}

export function traceEdge(path, pts) {
  if (pts.length === 2) { path.lineTo(...pts[1]); return; }
  for (let i = 1; i < pts.length; i += 3) {
    path.bezierCurveTo(...pts[i], ...pts[i + 1], ...pts[i + 2]);
  }
}
