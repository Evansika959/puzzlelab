import { LIMITS, chooseGrid, makeCut } from './shapes.js';
import { Connection } from './net.js';
import { Table } from './table.js';
import { Intro } from './intro.js';

const $ = (id) => document.getElementById(id);
const MIN_LONG_SIDE = 1200; // 太小的图放大一些，碎片边缘才清晰
const MAX_LONG_SIDE = 2000;
const MAX_ASPECT = 6;

// ---------------------------------------------------------------- 小工具

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** 本地存储可能被浏览器禁用，那就只是记不住而已。 */
const store = {
  get(area, key) { try { return window[area].getItem(key); } catch { return null; } },
  set(area, key, value) { try { window[area].setItem(key, value); } catch { /* 忽略 */ } },
};

/** 每个标签页一个身份，刷新后还是同一个人。局域网 http 下没有 crypto.randomUUID。 */
function getToken() {
  let token = store.get('sessionStorage', 'token');
  if (!token) {
    token = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    store.set('sessionStorage', 'token', token);
  }
  return token;
}

/** navigator.clipboard 只在 https 或 localhost 下可用，局域网地址要走老办法。 */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = el('textarea', { value: text, readOnly: true }); // 只读，免得弹出键盘
    box.style.cssText = 'position:fixed;top:0;opacity:0;font-size:16px';
    document.body.append(box);
    box.select();
    box.setSelectionRange(0, text.length); // iOS 上只有 select() 不够
    const ok = document.execCommand('copy');
    box.remove();
    return ok;
  }
}

/** 不用 img.decode()：页面在后台时它会一直等到页面显示出来。 */
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function api(path, options) {
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new Error('连不上服务器，请确认它还在运行');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || (res.status === 413 ? '图片太大了' : `请求失败（${res.status}）`));
  return data;
}

function formatTime(seconds) {
  const s = Math.floor(seconds), pad = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

let toastTimer;
function toast(text, ms = 2600) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), ms);
}

function showScreen(name) {
  document.body.dataset.screen = name;
}

// ---------------------------------------------------------------- 盒盖预览

/** 把图片和切线画到盒盖上。没有图片时画一张空盒盖。 */
function drawLid(canvas, image, { w, h, cols, rows, seed }) {
  const k = Math.min(1, 1200 / Math.max(w, h));
  canvas.width = Math.round(w * k);
  canvas.height = Math.round(h * k);
  const ctx = canvas.getContext('2d');
  ctx.scale(k, k);
  if (image) ctx.drawImage(image, 0, 0, w, h);
  const lines = makeCut(w, h, cols, rows, seed).lines();
  ctx.lineWidth = 3.4 / k;
  ctx.strokeStyle = image ? 'rgba(0,0,0,.28)' : 'rgba(20,33,31,.07)';
  ctx.stroke(lines);
  ctx.lineWidth = 1.3 / k;
  ctx.strokeStyle = image ? 'rgba(255,255,255,.75)' : 'rgba(20,33,31,.22)';
  ctx.stroke(lines);
}

const newSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];

// ---------------------------------------------------------------- 选图、切分、开房

const creator = {
  picture: null, // { blob, image, w, h }
  seed: newSeed(),
  room: null, // 有值时表示给这个房间换图
  target: 48, // 想要的片数；自己指定了横竖时为 null
  cols: 8,
  rows: 6,

  get grid() {
    const { w, h } = this.picture ?? { w: 1200, h: 900 };
    return { w, h, seed: this.seed, cols: this.cols, rows: this.rows };
  },

  /** 按总片数切，行列数由图片比例决定。 */
  setTotal(target) {
    const { w, h } = this.grid;
    Object.assign(this, { target }, chooseGrid(w, h, target));
  },

  /**
   * 总数、横、竖三个输入框。输入过程中合法才生效，也不改动正在打的字；
   * 离开输入框时（commit）再把数字收进范围内。
   */
  editCount(input, commit) {
    const isTotal = input.id === 'total';
    const other = input.id === 'cols' ? this.rows : this.cols;
    const [min, max] = isTotal ? LIMITS.total
      : [LIMITS.side[0], Math.min(LIMITS.side[1], Math.floor(LIMITS.total[1] / other))];
    let value = Math.round(Number(input.value));
    let hint = '';
    if (!input.value || value < min || value > max) {
      hint = `这里可以填 ${min} 到 ${max}`;
      if (!commit) return this.hint(hint);
      value = input.value ? Math.min(max, Math.max(min, value)) : null; // 清空了就恢复原来的数
    }
    if (isTotal && value !== null) {
      this.setTotal(value);
      const actual = this.cols * this.rows;
      if (actual !== value) hint = `按图片比例切成了 ${actual} 片。想要别的切法，可以直接填横竖`;
    } else if (value !== null && value !== this[input.id]) {
      this[input.id] = value;
      this.target = null;
    }
    this.hint(hint);
    this.render(commit ? null : input);
  },

  hint(text) {
    $('count-hint').textContent = text;
  },

  /** @param typing 正在输入的框，不要覆盖它的内容 */
  render(typing) {
    const grid = this.grid, total = grid.cols * grid.rows;
    for (const [id, value] of Object.entries({ total, cols: grid.cols, rows: grid.rows })) {
      if ($(id) !== typing) $(id).value = value;
    }
    for (const radio of $('creator').elements.count) radio.checked = Number(radio.value) === this.target;
    drawLid($('lid-canvas'), this.picture?.image, grid);
    $('lid').classList.toggle('filled', !!this.picture);
    $('lid-count').textContent = total;
    $('lid-grid').textContent = `${grid.cols} × ${grid.rows}`;
    $('create').disabled = !this.picture;
  },

  async pick(file) {
    if (!file) return;
    this.error('');
    const turn = this.turn = (this.turn ?? 0) + 1;
    markGallery(null);
    try {
      const picture = await prepareImage(await file);
      if (turn !== this.turn) return; // 处理期间又选了别的图
      this.picture = picture;
      this.seed = newSeed();
      if (this.target) this.setTotal(this.target); // 图片比例变了，重新算行列数
      this.hint('');
      this.render();
    } catch (e) {
      if (turn !== this.turn) return;
      markGallery(null);
      this.error(e.message);
    }
  },

  error(text) {
    $('create-error').textContent = text;
  },

  async submit() {
    if (!this.picture) return;
    const { w, h, cols, rows, seed } = this.grid;
    const path = this.room ? `/api/rooms/${this.room}/puzzle` : '/api/rooms';
    const button = $('create'), label = button.textContent;
    button.disabled = true;
    button.textContent = '正在上传…';
    this.error('');
    try {
      const { code } = await api(`${path}?${new URLSearchParams({ w, h, cols, rows, seed })}`, {
        method: 'POST',
        body: this.picture.blob,
        headers: { 'Content-Type': this.picture.blob.type, 'X-Player-Token': getToken() },
      });
      if (this.room) {
        $('swap').close();
      } else {
        history.pushState(null, '', `?room=${code}`);
        this.picture = null; // 大图用完就放掉，手机内存紧
        enterRoom(code, readName('name', '房主'));
      }
    } catch (e) {
      this.error(e.message);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  },

  /** 同一份表单在首页和「换图」对话框之间搬动。 */
  mount(parent, room) {
    this.room = room;
    this.picture = null;
    this.turn = (this.turn ?? 0) + 1; // 还在处理的图作废
    markGallery(null);
    $('file').value = '';
    parent.append($('creator'));
    $('create').textContent = room ? '换成这张' : '开房间';
    $('name-field').hidden = !!room;
    this.error('');
    this.hint('');
    this.render();
  },
};

// ---------------------------------------------------------------- 图库

function markGallery(chosen) {
  for (const b of $('gallery').children) b.setAttribute('aria-pressed', b === chosen);
}

async function loadGallery() {
  const { images } = await api('/api/gallery').catch(() => ({ images: [] })); // 没有图库也能自己上传
  $('gallery').replaceChildren(...images.map(({ title, src }) => {
    const button = el('button', { type: 'button' },
      el('img', { src, alt: '', loading: 'lazy', draggable: false }), title);
    button.setAttribute('aria-pressed', 'false');
    button.onclick = () => {
      $('file').value = ''; // 不然再选回刚才那个文件时不会触发 change
      creator.pick(fetchImage(src));
      markGallery(button);
    };
    return button;
  }));
  $('gallery').hidden = !images.length;
}

async function fetchImage(src) {
  const res = await fetch(src).catch(() => null);
  if (!res?.ok) throw new Error('这张图没加载出来，再点一次试试');
  return res.blob();
}

/** 缩放并重新编码成 JPEG：统一格式、控制体积，顺带去掉照片里的定位等隐私信息。 */
async function prepareImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = await loadImage(url).catch(() => {
      throw new Error('浏览器打不开这个文件，请换成 JPG、PNG 或 WebP 图片');
    });
    const { naturalWidth: nw, naturalHeight: nh } = image;
    if (!nw || !nh) throw new Error('读不出这张图片的尺寸，请换一张');
    if (Math.max(nw / nh, nh / nw) > MAX_ASPECT) throw new Error('这张图太细长了，请先裁剪一下');
    const long = Math.max(nw, nh);
    const k = Math.min(MAX_LONG_SIDE, Math.max(MIN_LONG_SIDE, long)) / long;
    const w = Math.round(nw * k), h = Math.round(nh * k);
    const canvas = el('canvas', { width: w, height: h });
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // 透明图片垫白底
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, w, h);
    const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.9));
    if (!blob) throw new Error('图片处理失败，请换一张试试');
    return { blob, image: canvas, w, h };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function readName(id, fallback) {
  const name = $(id).value.trim();
  store.set('localStorage', 'name', name);
  return name || fallback;
}

// ---------------------------------------------------------------- 房间

const table = new Table($('table'), {
  grab: (g) => game.net?.send('grab', { g }),
  move: (g, x, y) => game.net?.send('move', { g, x, y }),
  drop: (g, x, y, reach) => game.net?.send('drop', { g, x, y, reach }),
  cursor: (x, y) => game.net?.send('cursor', { x, y }),
  insets: measureInsets,
});

/**
 * 按钮、刘海和结算卡片占掉的边距。直接量它们的实际位置，
 * 这样横竖屏、刘海、iPad 分屏都由样式决定，这里不用分情况。
 * 返回一种或几种让法，由牌桌挑能显示得最大的。
 */
function measureInsets() {
  const gap = 12, W = $('table').clientWidth, H = $('table').clientHeight;
  const top = document.querySelector('.top').getBoundingClientRect();
  const inset = { top: top.bottom + gap, right: W - top.right, bottom: gap, left: top.left };

  const tools = [...document.querySelectorAll('.tools button')].map((b) => b.getBoundingClientRect());
  const first = tools[0], last = tools[tools.length - 1];
  if (last.top > first.top) inset.right = W - first.left + gap; // 竖着排在右边
  else inset.bottom = H - first.top + gap;

  const card = $('finish');
  if (!card.hidden) {
    const right = card.offsetLeft + card.offsetWidth;
    if (right < W * 0.6) inset.left = right + gap; // 横屏手机上卡片靠左
    else inset.bottom = H - card.offsetTop + gap;
  }

  if ($('ranks').hidden) return [inset];
  // 排行榜可以从上面让开，也可以从它所在的那一侧让开
  const ranks = $('ranks').getBoundingClientRect();
  const beside = ranks.left + ranks.right > W
    ? { right: Math.max(inset.right, W - ranks.left + gap) }
    : { left: Math.max(inset.left, ranks.right + gap) };
  return [{ ...inset, top: ranks.bottom + gap }, { ...inset, ...beside }];
}

const game = {
  net: null,
  code: '',
  me: null,
  max: 4,
  players: [],
  loadId: 0,

  async load({ v, puzzle, image, elapsed }) {
    const id = ++this.loadId;
    this.pending = []; // 图片下载期间到达的消息先排队，免得丢掉
    this.setClock(elapsed, puzzle.done);
    this.setProgress(puzzle.progress);
    if (v === this.loaded) { // 断线重连，还是同一张图
      this.pending = null;
      table.sync(puzzle);
      table.setEnabled(true);
      if (puzzle.done) this.showFinish();
      return;
    }
    $('finish').hidden = true;
    this.showRanks();
    let img;
    try {
      img = await loadImage(image);
    } catch {
      if (id === this.loadId) toast('图片加载失败，请刷新页面');
      return;
    }
    if (id !== this.loadId) return; // 等待期间又换了一张
    table.load(puzzle, img);
    this.loaded = v;
    if (matchMedia('(pointer: coarse)').matches && table.pieceSize < 40 && !store.get('sessionStorage', 'zoom-hint')) {
      store.set('sessionStorage', 'zoom-hint', '1');
      toast('碎片太小？双指可以放大桌面', 4500);
    }
    $('reference-img').src = image;
    const queued = this.pending;
    this.pending = null;
    table.setEnabled(this.connected);
    queued.forEach((m) => this.receive(m));
    if (puzzle.done) this.showFinish();
  },

  receive(msg) {
    // 牌桌准备好之前，只有这些消息可以立即处理
    if (this.pending && !['welcome', 'puzzle', 'players', 'error'].includes(msg.t)) {
      this.pending.push(msg);
      return;
    }
    switch (msg.t) {
      case 'welcome':
        this.me = table.me = msg.you;
        this.max = msg.max;
        this.setPlayers(msg.players);
        if (this.onlineCount < 2 && !msg.puzzle.done) openShare(true);
        this.load(msg);
        break;
      case 'puzzle':
        toast(`${this.nameOf(msg.by)}换了一张图`);
        table.setEnabled(false);
        this.load(msg);
        break;
      case 'players': {
        const before = new Set(this.players.filter((p) => p.online).map((p) => p.id));
        const old = this.players;
        this.setPlayers(msg.players);
        for (const p of msg.players) {
          if (p.id !== this.me && p.online && !before.has(p.id)) {
            toast(`${p.name} 加入了`);
            openShare(false);
          }
        }
        for (const p of old) {
          const now = msg.players.find((q) => q.id === p.id);
          if (p.id !== this.me && p.online && !now?.online) toast(`${p.name} 离开了`);
        }
        break;
      }
      case 'grab': table.onGrab(msg); break;
      case 'deny': table.onDeny(msg); break;
      case 'move': table.onMove(msg); break;
      case 'cursor': table.onCursor(msg); break;
      case 'settle': {
        table.onSettle(msg);
        const p = this.players.find((q) => q.id === msg.by);
        if (p && p.pieces !== msg.pieces) {
          p.pieces = msg.pieces;
          this.renderPlayers();
        }
        this.setProgress(msg.progress);
        if (msg.done) {
          this.setClock(msg.elapsed, true);
          sound.finish();
          setTimeout(() => this.done && this.showFinish(), 1500);
        } else if (msg.removed.length || msg.locked) {
          sound.snap();
        }
        break;
      }
      case 'error':
        this.leave();
        showProblem(msg.message);
        break;
    }
  },

  leave() {
    this.net?.close();
    this.net = null;
    this.loadId++;
    table.setEnabled(false);
    if ($('swap').open) $('swap').close();
  },

  get onlineCount() { return this.players.filter((p) => p.online).length; },
  nameOf(id) { return id === this.me ? '你' : `${this.players.find((p) => p.id === id)?.name ?? '有人'} `; },

  setStatus(connected) {
    this.connected = connected;
    $('offline').hidden = connected;
    if (!connected) table.setEnabled(false); // 重连后由 load 重新启用
  },

  setPlayers(players) {
    const resized = players.length !== this.players.length;
    this.players = players;
    table.setPlayers(players);
    this.renderPlayers();
    if (resized && !$('ranks').hidden) table.reframe(); // 排行榜变高变矮了
  },

  renderPlayers() {
    $('crew-dots').replaceChildren(...this.players.filter((p) => p.online).map((p) => {
      const dot = el('span', { className: 'dot' });
      dot.style.setProperty('--c', p.color);
      return dot;
    }));
    $('headcount').textContent = `${this.onlineCount}/${this.max} 人`;
    $('ranks-list').replaceChildren(...this.rankRows());
  },

  /** 按拼对的块数从多到少排，一样多的并列；还没拼对过的不排名次。 */
  rankRows() {
    const sorted = [...this.players].sort((a, b) => b.pieces - a.pieces || a.id - b.id);
    return sorted.map((p) => {
      const rank = p.pieces ? 1 + sorted.filter((q) => q.pieces > p.pieces).length : '–';
      const row = el('li', { className: p.online ? '' : 'away' },
        el('span', { className: rank === 1 ? 'rank first' : 'rank', textContent: rank }),
        el('span', { className: 'dot' }),
        el('span', { className: 'who', textContent: p.name }),
        ...(p.id === this.me ? [el('span', { className: 'you', textContent: '你' })] : []),
        el('b', { textContent: p.pieces }));
      row.style.setProperty('--c', p.color);
      return row;
    });
  },

  ranksOn: store.get('localStorage', 'ranks') !== 'off',

  /** 结算卡片里已经有名次，那时先收起排行榜。 */
  showRanks() {
    $('ranks').hidden = !this.ranksOn || !$('finish').hidden;
    $('ranks-toggle').setAttribute('aria-expanded', this.ranksOn);
  },

  setProgress(value) {
    // 没拼完时最多显示 99%
    const pct = value >= 1 ? 100 : Math.min(99, Math.round(value * 100));
    $('percent').textContent = `${pct}%`;
    $('bar').style.transform = `scaleX(${value})`;
  },

  setClock(elapsed, done) {
    this.done = done;
    this.clock = { elapsed, at: performance.now() };
    this.tick();
  },

  tick() {
    if (!this.clock) return;
    const extra = this.done ? 0 : (performance.now() - this.clock.at) / 1000;
    $('time').textContent = formatTime(this.clock.elapsed + extra);
  },

  showFinish() {
    const { cols, rows } = table.puzzle;
    $('finish-summary').textContent = `${cols * rows} 片，用时 ${formatTime(this.clock.elapsed)}`;
    $('finish-players').replaceChildren(...this.rankRows());
    openShare(false);
    $('finish').hidden = false;
    this.showRanks();
    table.focusBoard(); // 别让卡片挡住拼好的图
  },
};
setInterval(() => game.tick(), 1000);

function enterRoom(code, name) {
  store.set('sessionStorage', `seat:${code}`, name);
  game.code = code;
  game.players = [];
  $('room-code').textContent = code;
  showScreen('game');
  renderShare(code);
  game.net = new Connection(code, name, getToken(), {
    message: (m) => game.receive(m),
    status: (ok) => game.setStatus(ok),
  });
}

function showProblem(message) {
  $('problem-text').textContent = message;
  showScreen('problem');
}

// ---------------------------------------------------------------- 邀请

function openShare(open) {
  $('share').hidden = !open;
  $('share-toggle').setAttribute('aria-expanded', open);
}

async function renderShare(code) {
  const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);
  let links = [{ label: '邀请链接', origin: location.origin }];
  let hint = '';
  if (isLocal) {
    // localhost 只有自己能打开，得换成别人访问得到的地址
    links = await api('/api/info').then((d) => d.links, () => []);
    hint = links.length
      ? '选一个对方访问得到的地址。对方打不开的话，看看 Windows 防火墙有没有拦。'
      : '服务只对本机开放，或者没有找到可用的网络地址。';
  }
  $('share-links').replaceChildren(...links.map(({ label, origin }) => {
    const url = `${origin}/?room=${code}`;
    const button = el('button', { type: 'button', textContent: '复制' });
    button.onclick = async () => {
      const ok = await copyText(url);
      button.textContent = ok ? '已复制' : '请手动复制';
      setTimeout(() => { button.textContent = '复制'; }, 1600);
    };
    const item = el('li', {}, el('div', {}, el('span', { textContent: label }), el('code', { textContent: url })), button);
    if (navigator.share && !isLocal) {
      // 手机上直接调出系统的分享面板，发微信、短信都行
      const send = el('button', { type: 'button', textContent: '发送' });
      send.onclick = () => navigator.share({ title: '就差你一片', text: '拼图就差你一片了，快来', url }).catch(() => {});
      button.before(send);
    }
    return item;
  }));
  $('share-hint').textContent = hint;
  $('share-hint').hidden = !hint;
}

// ---------------------------------------------------------------- 声音

const sound = {
  on: store.get('localStorage', 'muted') !== '1',
  /** iOS 只允许在触摸时启动声音，切后台或来电后又会停掉，所以每次触摸都确认一下。 */
  unlock() {
    if (!this.on) return;
    if (!this.ctx) {
      if (navigator.audioSession) navigator.audioSession.type = 'ambient'; // 不打断正在放的音乐
      this.ctx = new AudioContext();
    }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
  },
  note(freq, delay = 0, length = 0.09, volume = 0.16) {
    if (!this.on || this.ctx?.state !== 'running') return;
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator(), gain = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq * 1.5, t);
    osc.frequency.exponentialRampToValueAtTime(freq, t + 0.03);
    gain.gain.setValueAtTime(volume, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + length);
    osc.connect(gain).connect(this.ctx.destination);
    osc.start(t);
    osc.stop(t + length);
  },
  snap() { this.note(240); this.note(520, 0.035, 0.07, 0.1); },
  finish() { [392, 494, 587, 784].forEach((f, i) => this.note(f, i * 0.12, 0.5)); },
};

// ---------------------------------------------------------------- 事件绑定

$('creator').addEventListener('change', (e) => {
  if (e.target.name !== 'count') return;
  creator.setTotal(Number(e.target.value));
  creator.hint('');
  creator.render();
});
for (const id of ['total', 'cols', 'rows']) {
  $(id).addEventListener('input', () => creator.editCount($(id), false));
  $(id).addEventListener('change', () => creator.editCount($(id), true));
  $(id).addEventListener('focus', () => $(id).select());
  $(id).addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // 只确认数字，别顺手把房间开了
    $(id).blur();
  });
}
$('file').addEventListener('change', (e) => creator.pick(e.target.files[0]));
$('creator').addEventListener('submit', (e) => {
  e.preventDefault();
  creator.submit();
});

const canPick = () => document.body.dataset.screen === 'home' || $('swap').open;
addEventListener('dragover', (e) => {
  e.preventDefault(); // 否则松手时浏览器会直接打开图片、离开页面
  if (canPick()) $('lid').classList.add('over');
});
addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) $('lid').classList.remove('over');
});
addEventListener('drop', (e) => {
  e.preventDefault();
  $('lid').classList.remove('over');
  if (canPick()) creator.pick(e.dataTransfer.files[0]);
});
addEventListener('paste', (e) => {
  const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
  if (file && canPick()) creator.pick(file);
});

$('code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('code').value.trim().toUpperCase();
  if (code) location.search = `?room=${encodeURIComponent(code)}`;
});

const toggle = (id, apply) => $(id).addEventListener('click', () => {
  const on = $(id).getAttribute('aria-pressed') !== 'true';
  $(id).setAttribute('aria-pressed', on);
  apply(on);
});
toggle('tool-reference', (on) => { $('reference').hidden = !on; });
toggle('tool-ghost', (on) => table.setGhost(on));
toggle('tool-sound', (on) => {
  sound.on = on;
  store.set('localStorage', 'muted', on ? '0' : '1');
  sound.unlock();
  setTimeout(() => sound.snap(), 80); // 等声音启动
});
$('tool-sound').setAttribute('aria-pressed', sound.on);
$('tool-fit').addEventListener('click', () => table.fit());

const openSwap = () => {
  creator.mount($('swap-body'), game.code);
  $('swap-warning').hidden = game.done;
  $('swap').showModal();
};
$('tool-swap').addEventListener('click', openSwap);
$('finish-again').addEventListener('click', openSwap);
$('ranks-toggle').addEventListener('click', () => {
  store.set('localStorage', 'ranks', game.ranksOn ? 'off' : 'on');
  game.ranksOn = !game.ranksOn;
  game.showRanks();
  table.reframe();
});
$('finish-close').addEventListener('click', () => {
  $('finish').hidden = true;
  game.showRanks();
  table.focusBoard();
});
$('swap-close').addEventListener('click', () => $('swap').close());
$('share-toggle').addEventListener('click', () => openShare($('share').hidden));
$('table').addEventListener('pointerdown', () => {
  openShare(false); // 开始拼了就别挡着碎片，要发链接再点「邀请」
});
addEventListener('popstate', () => location.reload());

for (const type of ['pointerup', 'touchend', 'keydown']) {
  addEventListener(type, () => sound.unlock(), { capture: true, passive: true });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) table.letGo(); // 切走时把碎片放下，别让对方干等
  else game.net?.wake();
});
addEventListener('pageshow', (e) => { if (e.persisted) game.net?.wake(); });
addEventListener('online', () => game.net?.wake());
// 牌桌上双指捏在按钮上时，别把整个网页放大
document.addEventListener('gesturestart', (e) => {
  if (document.body.dataset.screen === 'game') e.preventDefault();
});

// ---------------------------------------------------------------- 入口

function openIntro() {
  showScreen('intro');
  const bar = document.querySelector('meta[name="theme-color"]'), felt = bar.content;
  bar.content = '#0e272c'; // 手机状态栏跟着夜空变深
  const intro = new Intro({
    root: $('intro'),
    board: $('intro-board'),
    piece: $('intro-piece'),
    onSnap: () => sound.snap(),
    onReveal: () => {
      bar.content = felt;
      showScreen('home');
      $('home').focus({ preventScroll: true });
    },
  });
  $('intro-start').addEventListener('click', () => intro.place());
  intro.open();
}

async function start() {
  const savedName = store.get('localStorage', 'name') ?? '';
  $('name').value = $('join-name').value = savedName;
  creator.mount($('home-creator'), null);
  loadGallery();

  const code = new URLSearchParams(location.search).get('room')?.toUpperCase();
  if (!code) return openIntro();

  const seat = store.get('sessionStorage', `seat:${code}`);
  if (seat !== null) return enterRoom(code, seat); // 刷新页面，直接回到座位

  try {
    const room = await api(`/api/rooms/${encodeURIComponent(code)}`);
    const image = await loadImage(room.image).catch(() => { throw new Error('图片加载失败，请刷新页面'); });
    drawLid($('join-canvas'), image, room);
    $('join-count').textContent = room.cols * room.rows;
    $('join-grid').textContent = `${room.cols} × ${room.rows}`;
    $('join-title').textContent = room.players.length
      ? `${room.players.join('、')} 在等你一起拼`
      : '来一起拼这张图';
    $('join-form').onsubmit = (e) => {
      e.preventDefault();
      enterRoom(code, readName('join-name', '朋友'));
    };
    showScreen('join');
  } catch (e) {
    showProblem(e.message);
  }
}
start();
