"""就差你一片：多人实时拼图服务端。

    python server.py                 启动，局域网内可访问
    python server.py --max-players 2 每个房间最多 2 人
"""

from __future__ import annotations

import argparse
import asyncio
import ipaddress
import json
import math
import mimetypes
import os
import re
import secrets
import socket
import time
import webbrowser
from pathlib import Path
from urllib.parse import quote

import tornado.httpserver
import tornado.ioloop
import tornado.web
import tornado.websocket

from game import Puzzle, PuzzleError, Settle

STATIC_DIR = Path(__file__).parent / "static"
GALLERY_DIR = Path(__file__).parent / "gallery"  # 其中 local/ 只在本机，不进仓库
GALLERY_TYPES = {".jpg", ".jpeg", ".png", ".webp"}
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_ROOMS = 100
MAX_PLAYERS = 4  # 每个房间
MAX_TOTAL_IMAGE_BYTES = 200 * 1024 * 1024  # 所有房间的图加起来；免费云主机只有 512MB 内存
ROOM_TTL = 24 * 3600  # 没人在线超过这么久就清掉
BUSY = "现在开着的房间太多了，过一会儿再试"
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"  # 去掉了 I L O 0 1
COLORS = ["#ff6f59", "#4cc9f0", "#c77dff", "#80ed99", "#ff9f1c", "#f15bb5", "#a3b18a", "#ffffff"]

# Windows 注册表可能把 .js 标成 text/plain，那样浏览器会拒绝加载 ES 模块
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("application/manifest+json", ".webmanifest")


class Player:
    def __init__(self, pid: int, name: str, color: str):
        self.id = pid  # 公开编号；浏览器里的 token 不会发给别人
        self.name = name
        self.color = color
        self.pieces = 0  # 拼对的块数
        self.conn: GameSocket | None = None

    def to_json(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "color": self.color,
            "pieces": self.pieces,
            "online": self.conn is not None,
        }


class Room:
    def __init__(self, code: str, max_players: int):
        self.code = code
        self.max_players = max_players
        self.players: dict[str, Player] = {}  # token -> Player
        self.version = 0  # 每换一张图加一，用来丢弃针对旧拼图的迟到消息
        self.idle_since = time.monotonic()
        self._elapsed = 0.0
        self._running_since: float | None = None

    # ---------- 拼图 ----------

    def set_puzzle(self, puzzle: Puzzle, image: bytes, mime: str) -> None:
        self.puzzle, self.image, self.mime = puzzle, image, mime
        self.version += 1
        for p in self.players.values():
            p.pieces = 0
        self._elapsed = 0.0
        self._running_since = None
        self.update_clock()

    def puzzle_json(self) -> dict:
        return {
            "v": self.version,
            "image": f"/api/rooms/{self.code}/image?v={self.version}",
            "puzzle": self.puzzle.to_json(),
            "elapsed": self.elapsed,
        }

    # ---------- 计时：只在有人在线且没拼完时走 ----------

    @property
    def elapsed(self) -> float:
        extra = time.monotonic() - self._running_since if self._running_since else 0
        return round(self._elapsed + extra, 1)

    def update_clock(self) -> None:
        should_run = bool(self.online) and not self.puzzle.done
        if should_run and self._running_since is None:
            self._running_since = time.monotonic()
        elif not should_run and self._running_since is not None:
            self._elapsed += time.monotonic() - self._running_since
            self._running_since = None

    # ---------- 玩家 ----------

    @property
    def online(self) -> list[Player]:
        return [p for p in self.players.values() if p.conn]

    def players_json(self) -> list[dict]:
        # 离线且没有贡献的人不必一直挂在列表里
        return [p.to_json() for p in self.players.values() if p.conn or p.pieces]

    def is_full_for(self, token: str) -> bool:
        others = [p for t, p in self.players.items() if p.conn and t != token]
        return len(others) >= self.max_players

    def enter(self, token: str, name: str) -> Player:
        player = self.players.get(token)
        if player is None:
            used = {p.color for p in self.players.values()}
            online = {p.color for p in self.online}
            color = next(
                (c for c in COLORS if c not in used),
                next((c for c in COLORS if c not in online), COLORS[0]),
            )
            next_id = max((p.id for p in self.players.values()), default=0) + 1
            player = self.players[token] = Player(next_id, name, color)
        player.name = self._unique_name(name, player)
        return player

    def _unique_name(self, name: str, player: Player) -> str:
        """重名就编号，不然排行榜上分不清谁是谁。"""
        taken = {p.name for p in self.players.values() if p is not player and (p.conn or p.pieces)}
        unique, n = name, 2
        while unique in taken:
            unique, n = f"{name}{n}", n + 1
        return unique

    def broadcast(self, msg: dict, skip: Player | None = None) -> None:
        text = json.dumps(msg, ensure_ascii=False, separators=(",", ":"))
        for p in self.online:
            if p is not skip:
                p.conn.send_text(text)

    def broadcast_players(self) -> None:
        self.broadcast({"t": "players", "players": self.players_json()})

    # ---------- 放下 ----------

    def finish_drop(self, settle: Settle, player: Player) -> None:
        player.pieces += settle.placed
        self.update_clock()
        self.broadcast(
            {
                "t": "settle",
                "by": player.id,
                "group": settle.group.to_json(),
                "removed": settle.removed,
                "locked": settle.locked_now,
                "pieces": player.pieces,
                "progress": self.puzzle.progress,
                "done": settle.done,
                "elapsed": self.elapsed,
            }
        )

    def release(self, player: Player) -> None:
        for gid in self.puzzle.held_by(player.id):
            g = self.puzzle.groups[gid]
            self.finish_drop(self.puzzle.drop(gid, g.x, g.y, player.id), player)


class Lobby:
    def __init__(self, max_players: int = MAX_PLAYERS):
        self.max_players = max_players
        self.rooms: dict[str, Room] = {}

    def make_space(self, size: int, replacing: Room | None = None) -> bool:
        """给一张 size 字节的新图腾地方，不够时先清掉最久没人的房间。"""
        others = [r for r in self.rooms.values() if r is not replacing]
        idle = sorted((r for r in others if not r.online), key=lambda r: r.idle_since)
        used, count = sum(len(r.image) for r in others), len(others)
        while used + size > MAX_TOTAL_IMAGE_BYTES or count >= MAX_ROOMS:
            if not idle:
                return False
            room = idle.pop(0)
            del self.rooms[room.code]
            used, count = used - len(room.image), count - 1
        return True

    def create(self, puzzle: Puzzle, image: bytes, mime: str) -> Room:
        while True:
            code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(5))
            if code not in self.rooms:
                break
        room = self.rooms[code] = Room(code, self.max_players)
        room.set_puzzle(puzzle, image, mime)
        return room

    def sweep(self) -> None:
        now = time.monotonic()
        for r in list(self.rooms.values()):
            if not r.online and now - r.idle_since > ROOM_TTL:
                del self.rooms[r.code]


# ---------------------------------------------------------------- HTTP


class ApiHandler(tornado.web.RequestHandler):
    @property
    def lobby(self) -> Lobby:
        return self.application.settings["lobby"]

    def set_default_headers(self):
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("Cache-Control", "no-store")

    def fail(self, status: int, message: str) -> None:
        self.set_status(status)
        self.finish({"error": message})

    def get_room(self, code: str) -> Room | None:
        room = self.lobby.rooms.get(code.upper())
        if room is None:
            self.fail(404, "房间不存在，可能已经过期，或者服务重启过")
        return room

    def read_puzzle(self) -> tuple[Puzzle, bytes, str]:
        """从请求里取出图片和切分参数；不合法时抛 PuzzleError。"""
        body = self.request.body
        mime = sniff_image(body)
        # 要求 image/* 会让跨站请求先过 CORS 预检，别的网页没法偷偷往本机开房间
        if mime is None or not self.request.headers.get("Content-Type", "").startswith("image/"):
            raise PuzzleError("只支持 JPEG、PNG 或 WebP 图片")
        try:
            w, h, cols, rows, seed = (
                int(self.get_query_argument(k)) for k in ("w", "h", "cols", "rows", "seed")
            )
        except (ValueError, tornado.web.MissingArgumentError):
            raise PuzzleError("拼图参数不完整") from None
        if not (64 <= w <= 4096 and 64 <= h <= 4096):
            raise PuzzleError("图片尺寸超出范围")
        return Puzzle(w, h, cols, rows, seed & 0xFFFFFFFF), body, mime


def sniff_image(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


class RoomsHandler(ApiHandler):
    def post(self):
        try:
            puzzle, image, mime = self.read_puzzle()
        except PuzzleError as e:
            return self.fail(400, str(e))
        if not self.lobby.make_space(len(image)):
            return self.fail(503, BUSY)
        self.finish({"code": self.lobby.create(puzzle, image, mime).code})


class RoomHandler(ApiHandler):
    def get(self, code: str):
        if room := self.get_room(code):
            p = room.puzzle
            self.finish(
                {
                    "code": room.code,
                    "image": room.puzzle_json()["image"],
                    "w": p.width,
                    "h": p.height,
                    "cols": p.cols,
                    "rows": p.rows,
                    "seed": p.seed,
                    "players": [x.name for x in room.online],
                    "max": room.max_players,
                }
            )


class PuzzleHandler(ApiHandler):
    """房间里的人换一张图重新开始。"""

    def post(self, code: str):
        room = self.get_room(code)
        if room is None:
            return
        player = room.players.get(self.request.headers.get("X-Player-Token", ""))
        if player is None or player.conn is None:
            return self.fail(403, "只有房间里的玩家可以换图")
        try:
            puzzle, image, mime = self.read_puzzle()
        except PuzzleError as e:
            return self.fail(400, str(e))
        if not self.lobby.make_space(len(image), replacing=room):
            return self.fail(503, BUSY)
        room.set_puzzle(puzzle, image, mime)
        room.broadcast({"t": "puzzle", "by": player.id, **room.puzzle_json()})
        room.broadcast_players()
        self.finish({"code": room.code})


class ImageHandler(ApiHandler):
    def get(self, code: str):
        if room := self.get_room(code):
            self.set_header("Content-Type", room.mime)
            self.set_header("Cache-Control", "private, max-age=86400")
            self.finish(room.image)


def list_gallery(root: Path) -> list[dict]:
    """图库里的图，本机的排在前面。文件名就是标题，开头的数字只用来排序。"""
    items = []
    for folder in (root / "local", root):
        if not folder.is_dir():
            continue
        for f in sorted(folder.iterdir()):
            if f.is_file() and f.suffix.lower() in GALLERY_TYPES:
                items.append({
                    "title": re.sub(r"^\d+[\s._-]+", "", f.stem),
                    "src": "/gallery/" + quote(f.relative_to(root).as_posix()),
                })
    return items


class GalleryHandler(ApiHandler):
    def get(self):
        self.finish({"images": list_gallery(self.application.settings["gallery_dir"])})


class InfoHandler(ApiHandler):
    """房主用 localhost 打开时，告诉页面朋友该用哪个地址。只回答本机。"""

    def get(self):
        host = self.request.host_name
        if host not in ("localhost", "127.0.0.1"):
            return self.fail(403, "仅限本机")
        port = self.application.settings["port"]
        public = self.application.settings["bind_host"] in ("", "0.0.0.0")
        links = [
            {"label": label, "origin": f"http://{ip}:{port}"} for label, ip in lan_addresses()
        ]
        self.finish({"links": links if public else []})


class StaticHandler(tornado.web.StaticFileHandler):
    def set_extra_headers(self, path):
        self.set_header("Cache-Control", "no-cache")
        self.set_header("X-Content-Type-Options", "nosniff")


class GalleryFileHandler(tornado.web.StaticFileHandler):
    def validate_absolute_path(self, root, absolute_path):
        if Path(absolute_path).suffix.lower() not in GALLERY_TYPES:
            raise tornado.web.HTTPError(404)
        return super().validate_absolute_path(root, absolute_path)

    def set_extra_headers(self, path):
        self.set_header("Cache-Control", "public, max-age=3600")
        self.set_header("X-Content-Type-Options", "nosniff")


# ---------------------------------------------------------------- WebSocket


class GameSocket(tornado.websocket.WebSocketHandler):
    room: Room | None = None
    player: Player | None = None

    def open(self):
        self.set_nodelay(True)
        lobby: Lobby = self.application.settings["lobby"]
        token = self.get_query_argument("token", "")
        name = " ".join(self.get_query_argument("name", "").split())[:12] or "玩家"
        room = lobby.rooms.get(self.get_query_argument("room", "").upper())

        if not 16 <= len(token) <= 64:
            return self.reject("bad_token", "请刷新页面重试")
        if room is None:
            return self.reject("not_found", "房间不存在，可能已经过期，或者服务重启过")
        if room.is_full_for(token):
            return self.reject("full", f"房间已经满了（最多 {room.max_players} 人）")

        player = room.enter(token, name)
        if (old := player.conn) is not None:
            # 同一个人重连，或者在另一个标签页打开：新的顶掉旧的
            room.release(player)
            old.room = old.player = None
            old.reject("replaced", "你在另一个页面打开了这个房间")
        player.conn = self
        self.room, self.player = room, player
        room.update_clock()
        self.send(
            {
                "t": "welcome",
                "you": player.id,
                "code": room.code,
                "max": room.max_players,
                "players": room.players_json(),
                **room.puzzle_json(),
            }
        )
        room.broadcast_players()

    def on_message(self, raw):
        room, player = self.room, self.player
        if room is None:
            return
        try:
            msg = json.loads(raw)
            kind = msg["t"]
            if kind == "ping":
                return self.send({"t": "pong"})
            if msg.get("v") != room.version:
                return  # 换图之前发出的迟到消息
            x, y = float(msg.get("x", 0)), float(msg.get("y", 0))
            reach = float(msg.get("reach", 0))
            if not all(map(math.isfinite, (x, y, reach))):
                return
            gid = int(msg.get("g", -1))
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            return

        puzzle = room.puzzle
        if kind == "cursor":
            room.broadcast(
                {"t": "cursor", "by": player.id, "x": round(x, 1), "y": round(y, 1)}, skip=player
            )
        elif kind == "grab":
            if any(held != gid for held in puzzle.held_by(player.id)):
                room.release(player)  # 一次只能拿一组
            if puzzle.grab(gid, player.id):
                room.broadcast(
                    {"t": "grab", "g": gid, "by": player.id, "z": puzzle.groups[gid].z}
                )
            else:
                g = puzzle.groups.get(gid)
                self.send({"t": "deny", "g": gid, "group": g.to_json() if g else None})
        elif kind == "move":
            if g := puzzle.move(gid, x, y, player.id):
                room.broadcast(
                    {"t": "move", "g": gid, "x": round(g.x, 1), "y": round(g.y, 1)}, skip=player
                )
        elif kind == "drop":
            if settle := puzzle.drop(gid, x, y, player.id, reach):
                room.finish_drop(settle, player)

    def on_close(self):
        room, player = self.room, self.player
        if room is None or player is None or player.conn is not self:
            return
        room.release(player)
        player.conn = None
        room.idle_since = time.monotonic()
        room.update_clock()
        room.broadcast_players()

    # ---------- 发送 ----------

    def send(self, msg: dict) -> None:
        self.send_text(json.dumps(msg, ensure_ascii=False, separators=(",", ":")))

    def send_text(self, text: str) -> None:
        try:
            self.write_message(text)
        except tornado.websocket.WebSocketClosedError:
            pass  # on_close 会负责清理

    def reject(self, code: str, message: str) -> None:
        self.send({"t": "error", "code": code, "message": message})
        self.close(4000, code)


# ---------------------------------------------------------------- 启动


def lan_addresses() -> list[tuple[str, str]]:
    """本机可供别人访问的 IPv4 地址，最可能用得上的排在前面。"""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))  # UDP 不会真的发包，只是问系统默认走哪张网卡
            primary = s.getsockname()[0]
    except OSError:
        primary = None
    try:
        ips = socket.gethostbyname_ex(socket.gethostname())[2]
    except OSError:
        ips = []
    if primary and primary not in ips:
        ips.append(primary)

    result = []
    for ip in ips:
        addr = ipaddress.ip_address(ip)
        if addr.is_loopback or addr.is_link_local:
            continue
        if addr in ipaddress.ip_network("100.64.0.0/10"):
            result.append((1, "Tailscale", ip))
        elif ip == primary:
            result.append((0, "同一 Wi-Fi / 局域网", ip))
        else:
            result.append((2, "其他网卡", ip))
    return [(label, ip) for _, label, ip in sorted(result)]


def make_app(
    max_players: int = MAX_PLAYERS, port: int = 0, bind_host: str = "", gallery_dir: Path = GALLERY_DIR
) -> tornado.web.Application:
    code = r"([A-Za-z0-9]{5})"
    return tornado.web.Application(
        [
            (r"/ws", GameSocket),
            (r"/api/info", InfoHandler),
            (r"/api/gallery", GalleryHandler),
            (r"/gallery/(.*)", GalleryFileHandler, {"path": gallery_dir}),
            (r"/api/rooms", RoomsHandler),
            (rf"/api/rooms/{code}", RoomHandler),
            (rf"/api/rooms/{code}/image", ImageHandler),
            (rf"/api/rooms/{code}/puzzle", PuzzleHandler),
            (r"/(.*)", StaticHandler, {"path": STATIC_DIR, "default_filename": "index.html"}),
        ],
        lobby=Lobby(max_players),
        gallery_dir=gallery_dir,
        port=port,
        bind_host=bind_host,
        static_hash_cache=False,  # 否则改了前端文件，不重启服务就一直返回 304
        websocket_ping_interval=20,
        websocket_ping_timeout=20,
        websocket_max_message_size=4096,
    )


async def main() -> None:
    ap = argparse.ArgumentParser(description="多人实时拼图")
    ap.add_argument("--host", default="0.0.0.0", help="监听地址；127.0.0.1 表示只允许本机")
    # 云平台（Render 等）用环境变量 PORT 指定端口
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    ap.add_argument("--max-players", type=int, default=MAX_PLAYERS,
                    help=f"每个房间最多几人（默认 {MAX_PLAYERS}）")
    ap.add_argument("--open", action="store_true", help="启动后自动打开浏览器")
    args = ap.parse_args()

    app = make_app(max(1, args.max_players), args.port, args.host)
    server = tornado.httpserver.HTTPServer(app, max_body_size=MAX_IMAGE_BYTES)
    try:
        server.listen(args.port, args.host)
    except OSError as e:
        raise SystemExit(f"端口 {args.port} 用不了（{e.strerror}）。换一个试试：python server.py --port 8010")

    lobby: Lobby = app.settings["lobby"]
    tornado.ioloop.PeriodicCallback(lobby.sweep, 10 * 60 * 1000).start()

    local = f"http://localhost:{args.port}"
    print(f"拼图已启动，每个房间最多 {lobby.max_players} 人。按 Ctrl+C 停止。\n")
    print(f"  本机            {local}")
    if args.host == "0.0.0.0":
        for label, ip in lan_addresses():
            print(f"  {label}\thttp://{ip}:{args.port}")
    print(flush=True)
    if args.open:
        webbrowser.open(local)
    await asyncio.Event().wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
