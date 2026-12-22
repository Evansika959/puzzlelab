// 和服务端的 WebSocket 连接，断线自动重连。重连后服务端会重新发来完整状态。

const RETRY = [500, 1000, 2000, 4000];
// 免费云主机 15 分钟收不到消息就会休眠、清空房间；两个人对着图发呆时也要保持联系
const PING_INTERVAL = 4 * 60 * 1000;

export class Connection {
  /** @param on { message(msg), status(connected) } */
  constructor(room, name, token, on) {
    this.query = new URLSearchParams({ room, name, token });
    this.on = on;
    this.version = 0; // 当前拼图的版本，随每条消息带上
    this.attempts = 0;
    this.pinger = setInterval(() => this.send('ping'), PING_INTERVAL);
    this.connect();
  }

  connect() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = this.ws = new WebSocket(`${scheme}://${location.host}/ws?${this.query}`);
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.t === 'error') this.stopped = true; // 房间满了、不存在等，重连也没用
      if (msg.t === 'welcome') {
        this.attempts = 0;
        this.on.status(true);
      }
      if (msg.v) this.version = msg.v;
      this.on.message(msg);
    };
    ws.onclose = () => {
      if (this.stopped) return;
      this.on.status(false);
      const wait = RETRY[Math.min(this.attempts++, RETRY.length - 1)];
      setTimeout(() => this.connect(), wait);
    };
  }

  send(t, data) {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ t, v: this.version, ...data }));
    }
  }

  close() {
    this.stopped = true;
    clearInterval(this.pinger);
    this.ws.close();
  }
}
