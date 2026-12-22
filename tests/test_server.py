import json
import tempfile
from pathlib import Path
from unittest import mock
from urllib.parse import urlencode

from tornado.httpclient import HTTPClientError, HTTPRequest
from tornado.testing import AsyncHTTPTestCase, gen_test
from tornado.websocket import websocket_connect

import server
from server import make_app

JPEG = b"\xff\xd8\xff\xe0" + b"0" * 64
PARAMS = {"w": 800, "h": 600, "cols": 4, "rows": 3, "seed": 7}


class ServerTest(AsyncHTTPTestCase):
    def get_app(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.gallery = Path(tmp.name) / "gallery"
        (self.gallery / "local").mkdir(parents=True)
        self.app = make_app(max_players=2, gallery_dir=self.gallery)
        return self.app

    # ---------- 辅助 ----------

    def post(self, path, body=JPEG, headers=None, **overrides):
        return self.http_client.fetch(
            self.get_url(path) + "?" + urlencode({**PARAMS, **overrides}),
            method="POST",
            body=body,
            headers={"Content-Type": "image/jpeg", **(headers or {})},
            raise_error=False,
        )

    async def new_room(self):
        return json.loads((await self.post("/api/rooms")).body)["code"]

    async def join(self, code, name):
        query = urlencode({"room": code, "name": name, "token": name.ljust(32, "x")})
        ws = await websocket_connect(f"ws://127.0.0.1:{self.get_http_port()}/ws?{query}")
        ws.v = 1
        return ws

    async def recv(self, ws, kind):
        """读到指定类型的消息为止。"""
        while True:
            raw = await ws.read_message()
            self.assertIsNotNone(raw, f"连接关闭了，没等到 {kind}")
            msg = json.loads(raw)
            if msg["t"] == kind:
                return msg

    async def say(self, ws, t, **data):
        await ws.write_message(json.dumps({"t": t, "v": ws.v, **data}))

    async def pair(self):
        code = await self.new_room()
        a = await self.join(code, "ann")
        a.id = (await self.recv(a, "welcome"))["you"]
        await self.recv(a, "players")
        b = await self.join(code, "bob")
        b.id = (await self.recv(b, "welcome"))["you"]
        await self.recv(b, "players")
        await self.recv(a, "players")
        return code, a, b

    # ---------- HTTP ----------

    def test_page_and_modules_are_served(self):
        self.assertIn("就差你一片", self.fetch("/").body.decode())
        js = self.fetch("/js/main.js")
        self.assertTrue(js.headers["Content-Type"].startswith("text/javascript"))
        self.assertEqual(self.fetch("/../server.py").code, 403)

    def test_gallery_lists_pictures(self):
        (self.gallery / "02 海底.jpg").write_bytes(JPEG)
        (self.gallery / "01 小镇 #1.png").write_bytes(b"png")
        (self.gallery / "local" / "我的.webp").write_bytes(b"webp")
        (self.gallery / "notes.txt").write_text("secret")
        (self.gallery.parent / "outside.jpg").write_bytes(JPEG)
        images = json.loads(self.fetch("/api/gallery").body)["images"]
        self.assertEqual([i["title"] for i in images], ["我的", "小镇 #1", "海底"])
        for item in images:
            self.assertEqual(self.fetch(item["src"]).code, 200, item)
        self.assertEqual(self.fetch(images[2]["src"]).body, JPEG)
        for path in ("notes.txt", "../outside.jpg", "%2e%2e/outside.jpg", "local", "none.jpg"):
            self.assertIn(self.fetch("/gallery/" + path).code, (403, 404), path)

    def test_missing_gallery_is_empty(self):
        self.app.settings["gallery_dir"] = self.gallery / "nope"
        self.assertEqual(json.loads(self.fetch("/api/gallery").body), {"images": []})

    @gen_test
    async def test_create_room_and_fetch_image(self):
        code = await self.new_room()
        info = await self.http_client.fetch(self.get_url(f"/api/rooms/{code.lower()}"))
        info = json.loads(info.body)
        self.assertEqual((info["cols"], info["rows"], info["seed"]), (4, 3, 7))
        img = await self.http_client.fetch(self.get_url(info["image"]))
        self.assertEqual(img.body, JPEG)
        self.assertEqual(img.headers["Content-Type"], "image/jpeg")

    @gen_test
    async def test_bad_uploads_are_refused(self):
        for kwargs in (
            {"body": b"<svg onload=alert(1)>"},
            {"headers": {"Content-Type": "text/plain"}},
            {"cols": 1},
            {"cols": 40, "rows": 40},
            {"w": 999999},
            {"seed": "abc"},
        ):
            res = await self.post("/api/rooms", **kwargs)
            self.assertEqual(res.code, 400, kwargs)
            self.assertTrue(json.loads(res.body)["error"])
        self.assertEqual(self.app.settings["lobby"].rooms, {})

    @gen_test
    async def test_image_memory_is_capped(self):
        with mock.patch.object(server, "MAX_TOTAL_IMAGE_BYTES", len(JPEG) * 2):
            rooms = self.app.settings["lobby"].rooms
            busy, a, _ = await self.pair()  # 有人在线的房间不能被清掉
            idle = await self.new_room()
            newest = await self.new_room()
            self.assertEqual(set(rooms), {busy, newest})  # 腾掉了没人的 idle
            c = await self.join(newest, "cat")
            await self.recv(c, "welcome")
            res = await self.post("/api/rooms")
            self.assertEqual(res.code, 503)
            self.assertTrue(json.loads(res.body)["error"])
            self.assertEqual(set(rooms), {busy, newest})
            # 换图时旧图会被替换掉，不该重复计算
            res = await self.post(f"/api/rooms/{busy}/puzzle", headers={"X-Player-Token": "ann".ljust(32, "x")})
            self.assertEqual(res.code, 200)

    @gen_test
    async def test_websocket_behind_a_public_https_host(self):
        code = await self.new_room()
        query = urlencode({"room": code, "name": "ann", "token": "a" * 32})
        url = f"ws://127.0.0.1:{self.get_http_port()}/ws?{query}"
        host = "jigsaw.example.com"
        ws = await websocket_connect(HTTPRequest(url, headers={"Host": host, "Origin": f"https://{host}"}))
        await self.recv(ws, "welcome")
        with self.assertRaises(HTTPClientError) as refused:  # 别的网站不能借用户的浏览器连进来
            await websocket_connect(HTTPRequest(url, headers={"Host": host, "Origin": "https://evil.example"}))
        self.assertEqual(refused.exception.code, 403)

    # ---------- 双人 ----------

    @gen_test
    async def test_moves_reach_the_other_player(self):
        _, a, b = await self.pair()
        self.assertNotEqual(a.id, b.id)
        await self.say(a, "grab", g=0)
        self.assertEqual((await self.recv(b, "grab"))["by"], a.id)
        await self.say(a, "move", g=0, x=900, y=50)
        m = await self.recv(b, "move")
        self.assertEqual((m["g"], m["x"], m["y"]), (0, 900, 50))
        await self.say(a, "cursor", x=1, y=2)
        self.assertEqual((await self.recv(b, "cursor"))["by"], a.id)
        await self.say(a, "drop", g=0, x=900, y=50)
        await self.recv(b, "settle")

        await self.say(b, "grab", g=1)
        await self.say(b, "drop", g=1, x=905, y=45)
        for ws in (a, b):
            s = await self.recv(ws, "settle")
            while s["group"]["id"] != 1:
                s = await self.recv(ws, "settle")
            self.assertEqual((s["removed"], s["by"], s["pieces"]), ([0], b.id, 2))
            self.assertEqual((s["group"]["x"], s["group"]["y"]), (900, 50))

    @gen_test
    async def test_one_player_alone_snaps_with_a_wide_reach(self):
        code = await self.new_room()
        a = await self.join(code, "ann")
        g = self.app.settings["lobby"].rooms[code].puzzle
        off = 0.4 * min(g.pw, g.ph)
        for reach, locked in ((None, False), (float("nan"), None), (1.2 * off, True)):
            await self.say(a, "grab", g=0)
            await self.say(a, "drop", g=0, x=off, y=0, **({} if reach is None else {"reach": reach}))
            if locked is not None:
                s = await self.recv(a, "settle")
                self.assertEqual((s["locked"], s["group"]["locked"]), (locked, locked))
        self.assertEqual((s["group"]["x"], s["group"]["y"], s["pieces"]), (0, 0, 1))

    @gen_test
    async def test_grabbing_a_held_piece_is_denied(self):
        _, a, b = await self.pair()
        await self.say(a, "grab", g=3)
        await self.recv(b, "grab")
        await self.say(b, "grab", g=3)
        deny = await self.recv(b, "deny")
        self.assertEqual((deny["g"], deny["group"]["holder"]), (3, a.id))

    @gen_test
    async def test_third_player_is_turned_away(self):
        code, a, b = await self.pair()
        c = await self.join(code, "cat")
        self.assertEqual((await self.recv(c, "error"))["code"], "full")
        self.assertIsNone(await c.read_message())
        b.close()
        await self.recv(a, "players")
        c = await self.join(code, "cat")
        await self.recv(c, "welcome")

    @gen_test
    async def test_four_players_with_distinct_names_and_colors(self):
        self.app.settings["lobby"].max_players = 4
        code = await self.new_room()
        sockets = []
        for i in range(4):
            query = urlencode({"room": code, "name": "朋友", "token": str(i) * 32})
            ws = await websocket_connect(f"ws://127.0.0.1:{self.get_http_port()}/ws?{query}")
            welcome = await self.recv(ws, "welcome")
            sockets.append(ws)
        self.assertEqual(welcome["max"], 4)
        self.assertEqual([p["name"] for p in welcome["players"]], ["朋友", "朋友2", "朋友3", "朋友4"])
        self.assertEqual(len({p["color"] for p in welcome["players"]}), 4)
        fifth = await self.join(code, "eve")
        self.assertEqual((await self.recv(fifth, "error"))["code"], "full")
        # 重连后还是原来的名字
        query = urlencode({"room": code, "name": "朋友", "token": "2" * 32})
        again = await websocket_connect(f"ws://127.0.0.1:{self.get_http_port()}/ws?{query}")
        welcome = await self.recv(again, "welcome")
        me = next(p for p in welcome["players"] if p["id"] == welcome["you"])
        self.assertEqual((me["id"], me["name"]), (3, "朋友3"))

    @gen_test
    async def test_leaving_releases_held_piece_and_returning_keeps_identity(self):
        code, a, b = await self.pair()
        await self.say(b, "grab", g=2)
        await self.recv(a, "grab")
        b.close()
        self.assertIsNone((await self.recv(a, "settle"))["group"]["holder"])
        await self.recv(a, "players")
        b2 = await self.join(code, "bob")
        self.assertEqual((await self.recv(b2, "welcome"))["you"], b.id)

    @gen_test
    async def test_second_tab_replaces_the_first(self):
        code, a, b = await self.pair()
        b2 = await self.join(code, "bob")
        await self.recv(b2, "welcome")
        self.assertEqual((await self.recv(b, "error"))["code"], "replaced")
        await self.say(b2, "grab", g=0)
        self.assertEqual((await self.recv(a, "grab"))["by"], b.id)

    @gen_test
    async def test_unknown_room(self):
        ws = await self.join("ZZZZZ", "ann")
        self.assertEqual((await self.recv(ws, "error"))["code"], "not_found")

    @gen_test
    async def test_garbage_messages_do_not_break_the_room(self):
        _, a, b = await self.pair()
        for raw in ("", "[]", "null", "{}", '{"t":"move","v":1,"g":"x"}', '{"t":"grab","v":1,"g":null}',
                    '{"t":"move","v":1,"g":0,"x":NaN,"y":Infinity}', '{"t":"drop","v":1,"g":1e999}'):
            await a.write_message(raw)
        await a.write_message('{"t":"ping"}')
        await self.recv(a, "pong")
        await self.say(a, "grab", g=0)
        await self.recv(b, "grab")

    @gen_test
    async def test_swap_picture(self):
        code, a, b = await self.pair()
        res = await self.post(f"/api/rooms/{code}/puzzle", headers={"X-Player-Token": "stranger"})
        self.assertEqual(res.code, 403)
        res = await self.post(
            f"/api/rooms/{code}/puzzle", cols=6, rows=5, headers={"X-Player-Token": "ann".ljust(32, "x")}
        )
        self.assertEqual(res.code, 200)
        for ws in (a, b):
            msg = await self.recv(ws, "puzzle")
            self.assertEqual((msg["v"], len(msg["puzzle"]["groups"])), (2, 30))
        # 换图前发出的抓取不能作用到新拼图上
        await self.say(a, "grab", g=0)
        a.v = 2
        await self.say(a, "grab", g=1)
        self.assertEqual((await self.recv(b, "grab"))["g"], 1)

    @gen_test
    async def test_two_players_finish_a_puzzle(self):
        _, a, b = await self.pair()
        for i in range(12):
            ws = (a, b)[i % 2]
            await self.say(ws, "grab", g=i)
            await self.say(ws, "drop", g=i, x=3, y=-3)
            for seat in (a, b):
                s = await self.recv(seat, "settle")
        self.assertTrue(s["done"])
        self.assertEqual(s["progress"], 1)
        self.assertEqual(sorted(s["group"]["pieces"]), list(range(12)))
