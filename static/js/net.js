// 和服务端的 WebSocket 连接，断线自动重连。重连后服务端会重新发来完整状态。

const RETRY = [500, 1000, 2000, 4000];
// 免费云主机 15 分钟收不到消息就会休眠、清空房间；两个人对着图发呆时也要保持联系
const PING_INTERVAL = 4 * 60 * 1000;
const PONG_TIMEOUT = 3000;
const CONNECT_TIMEOUT = 10000;

export class Connection {
  /** @param on { message(msg), status(connected) } */
  constructor(room, name, token, on) {
    this.query = new URLSearchParams({ room, name, token });
    this.on = on;
    this.version = 0; // 当前拼图的版本，随每条消息带上
    this.attempts = 0;
    this.pinger = setInterval(() => this.probe(), PING_INTERVAL);
    this.connect();
  }

  connect() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = this.ws = new WebSocket(`${scheme}://${location.host}/ws?${this.query}`);
    this.expectReply(CONNECT_TIMEOUT);
    ws.onmessage = (e) => {
      clearTimeout(this.deadline);
      const msg = JSON.parse(e.data);
      if (msg.t === 'pong') return;
      if (msg.t === 'error') this.stopped = true; // 房间满了、不存在等，重连也没用
      if (msg.t === 'welcome') {
        this.attempts = 0;
        this.on.status(true);
      }
      if (msg.v) this.version = msg.v;
      this.on.message(msg);
    };
    ws.onclose = () => this.lost();
  }

  /** 丢开现在的连接，过一会儿再连。 */
  lost() {
    this.drop();
    if (this.stopped) return;
    this.on.status(false);
    const wait = RETRY[Math.min(this.attempts++, RETRY.length - 1)];
    this.retry = setTimeout(() => this.connect(), wait);
  }

  drop() {
    clearTimeout(this.deadline);
    clearTimeout(this.retry);
    this.ws.onmessage = this.ws.onclose = null;
    this.ws.close();
  }

  /** ms 毫秒内没收到任何消息，就当连接已经断了。 */
  expectReply(ms) {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.lost(), ms);
  }

  /** 问一声服务端还在不在。 */
  probe() {
    if (this.stopped || this.ws.readyState !== WebSocket.OPEN) return;
    this.send('ping');
    this.expectReply(PONG_TIMEOUT);
  }

  /**
   * 页面从后台回来时调用。iOS 切到别的应用或锁屏后会断开连接，
   * 但回来时页面往往还以为连着，所以要主动确认一次。
   */
  wake() {
    if (this.stopped) return;
    if (this.ws.readyState === WebSocket.OPEN) this.probe();
    else if (this.ws.readyState !== WebSocket.CONNECTING) {
      this.drop();
      this.attempts = 0;
      this.connect();
    }
  }

  send(t, data) {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ t, v: this.version, ...data }));
    }
  }

  close() {
    this.stopped = true;
    clearInterval(this.pinger);
    this.drop();
  }
}
