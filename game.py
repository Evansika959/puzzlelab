"""拼图的纯逻辑：打散、抓取、移动、吸附合并。不涉及网络，方便单独测试。

坐标约定
--------
整幅拼图拼好时左上角在 (0, 0)，单位是图片像素。每个「块组」只记录一个偏移量
(x, y)：组里每一片的实际位置 = 偏移量 + 它在原图中的位置。于是

* 两组能拼上  <=>  它们相邻，并且偏移量几乎相等；
* 一组归位了  <=>  偏移量几乎等于 (0, 0)。
"""

from __future__ import annotations

import math
import random
from dataclasses import dataclass, field

MIN_SIDE_PIECES = 2
MAX_SIDE_PIECES = 100
MAX_PIECES = 1000  # 改动时同步 static/js/shapes.js 里的 LIMITS

SNAP_RATIO = 0.22  # 默认吸附距离，相对于单片短边
MAX_SNAP_RATIO = 0.5  # 客户端最多能放宽到这么多：再远就更靠近隔壁的位置了
CELL_RATIO = 1.5  # 打散时每片占的格子大小（凸起最多各伸出约 0.25）
TABLE_ASPECT = 1.6  # 桌面尽量接近常见屏幕比例


class PuzzleError(ValueError):
    """拼图参数不合法。"""


@dataclass
class Group:
    id: int
    x: float
    y: float
    pieces: set[int]
    z: int = 0
    locked: bool = False
    holder: int | None = None

    def to_json(self) -> dict:
        return {
            "id": self.id,
            "x": round(self.x, 1),
            "y": round(self.y, 1),
            "z": self.z,
            "locked": self.locked,
            "holder": self.holder,
            "pieces": sorted(self.pieces),
        }


@dataclass
class Settle:
    """一次放下的结果。"""

    group: Group
    removed: list[int] = field(default_factory=list)  # 被并入 group 的旧组 id
    locked_now: bool = False  # 这次放下让它固定到了底板上
    done: bool = False
    placed: int = 0  # 这次有几片是头一回拼对


class Puzzle:
    def __init__(
        self,
        width: int,
        height: int,
        cols: int,
        rows: int,
        seed: int,
        rng: random.Random | None = None,
    ):
        for n in (cols, rows):
            if not MIN_SIDE_PIECES <= n <= MAX_SIDE_PIECES:
                raise PuzzleError("行列数超出范围")
        if cols * rows > MAX_PIECES:
            raise PuzzleError(f"最多 {MAX_PIECES} 片")

        self.width, self.height = width, height
        self.cols, self.rows = cols, rows
        self.seed = seed
        self.pw, self.ph = width / cols, height / rows
        self.snap = SNAP_RATIO * min(self.pw, self.ph)
        self.max_snap = MAX_SNAP_RATIO * min(self.pw, self.ph)
        self.done = False
        self._z = 0

        offsets, self.table = self._scatter(rng or random.Random())
        self.groups: dict[int, Group] = {
            i: Group(i, x, y, {i}) for i, (x, y) in enumerate(offsets)
        }
        self._group_of: list[int] = list(range(self.count))
        self._loose = set(range(self.count))  # 还没拼对过的碎片，每片只计一次分

    # ---------- 查询 ----------

    @property
    def count(self) -> int:
        return self.cols * self.rows

    @property
    def progress(self) -> float:
        """0~1，按拼对的块数算，和排行榜的总和一致。

        每片都有了着落、但还分成几大块时不算拼完，所以全部连成一组之前最多 0.99。
        """
        return 1.0 if self.done else min(1 - len(self._loose) / self.count, 0.99)

    def neighbors(self, piece: int):
        r, c = divmod(piece, self.cols)
        if c > 0:
            yield piece - 1
        if c < self.cols - 1:
            yield piece + 1
        if r > 0:
            yield piece - self.cols
        if r < self.rows - 1:
            yield piece + self.cols

    def to_json(self) -> dict:
        return {
            "w": self.width,
            "h": self.height,
            "cols": self.cols,
            "rows": self.rows,
            "seed": self.seed,
            "table": [round(v, 1) for v in self.table],
            "groups": [g.to_json() for g in self.groups.values()],
            "progress": self.progress,
            "done": self.done,
        }

    # ---------- 操作 ----------

    def grab(self, gid: int, player: int) -> bool:
        g = self.groups.get(gid)
        if g is None or g.locked or g.holder not in (None, player):
            return False
        g.holder = player
        self._z += 1
        g.z = self._z
        return True

    def held_by(self, player: int) -> list[int]:
        return [g.id for g in self.groups.values() if g.holder == player]

    def move(self, gid: int, x: float, y: float, player: int) -> Group | None:
        g = self.groups.get(gid)
        if g is None or g.holder != player:
            return None
        g.x, g.y = self._clamp(g, x, y)
        return g

    def drop(
        self, gid: int, x: float, y: float, player: int, reach: float = 0
    ) -> Settle | None:
        """放下一组：归位则锁定，挨着正确的邻居则合并。结果始终沿用 gid。

        reach 是这次的吸附距离。同样的手抖，桌面缩得越小在图上差得越远，
        所以由客户端按屏幕上的大小换算，这里只限制范围。
        """
        reach = min(max(reach, self.snap), self.max_snap)
        g = self.move(gid, x, y, player)
        if g is None:
            return None
        g.holder = None
        result = Settle(g)

        while True:
            if not g.locked and math.hypot(g.x, g.y) <= reach:
                g.x = g.y = 0.0
                g.locked = result.locked_now = True
            other = self._best_match(g, reach)
            if other is None:
                break
            if not g.locked:
                g.x, g.y = other.x, other.y
                g.locked = other.locked
            self._absorb(g, other)
            result.removed.append(other.id)

        if len(self.groups) == 1:
            # 在底板外面拼完也算完成，直接送回底板
            g.x = g.y = 0.0
            g.locked = True
            self.done = result.done = True
        if g.locked or len(g.pieces) > 1:
            fresh = g.pieces & self._loose
            self._loose -= fresh
            result.placed = len(fresh)
        return result

    # ---------- 内部 ----------

    def _best_match(self, g: Group, reach: float) -> Group | None:
        """找一个能和 g 拼上的邻组。别人正拿着的不算，等对方放下时再判断。"""
        ids = {self._group_of[n] for p in g.pieces for n in self.neighbors(p)}
        ids.discard(g.id)
        candidates = [
            o
            for o in (self.groups[i] for i in ids)
            if o.holder is None and math.hypot(o.x - g.x, o.y - g.y) <= reach
        ]
        return max(candidates, key=lambda o: (o.locked, len(o.pieces)), default=None)

    def _absorb(self, g: Group, other: Group) -> None:
        g.pieces |= other.pieces
        for p in other.pieces:
            self._group_of[p] = g.id
        del self.groups[other.id]

    def _clamp(self, g: Group, x: float, y: float) -> tuple[float, float]:
        """让整组的中心留在桌面内，免得有碎片被拖到找不着的地方。"""
        cs = [p % self.cols for p in g.pieces]
        rs = [p // self.cols for p in g.pieces]
        cx = (min(cs) + max(cs) + 1) / 2 * self.pw
        cy = (min(rs) + max(rs) + 1) / 2 * self.ph
        x0, y0, x1, y1 = self.table
        return (
            min(max(x, x0 - cx), x1 - cx),
            min(max(y, y0 - cy), y1 - cy),
        )

    def _scatter(self, rng: random.Random):
        """把碎片撒在底板四周的格子里，中间的底板留空。"""
        cw, ch = self.pw * CELL_RATIO, self.ph * CELL_RATIO
        gap = 0.3 * min(self.pw, self.ph)
        inner_w, inner_h = self.width + 2 * gap, self.height + 2 * gap

        mx = my = 0  # 左右各 mx 列、上下各 my 行
        while True:
            tw, th = inner_w + 2 * mx * cw, inner_h + 2 * my * ch
            side_rows, top_cols = int(th // ch), int(inner_w // cw)
            if 2 * mx * side_rows + 2 * my * top_cols >= self.count:
                break
            if tw / th < TABLE_ASPECT:
                mx += 1
            else:
                my += 1

        left, top = -gap - mx * cw, -gap - my * ch
        slots = []  # 每个格子的中心
        for i in range(mx):
            for k in range(side_rows):
                cy = top + (k + 0.5) * th / side_rows
                slots.append((left + (i + 0.5) * cw, cy))
                slots.append((self.width + gap + (i + 0.5) * cw, cy))
        for j in range(my):
            for k in range(top_cols):
                cx = -gap + (k + 0.5) * inner_w / top_cols
                slots.append((cx, top + (j + 0.5) * ch))
                slots.append((cx, self.height + gap + (j + 0.5) * ch))

        rng.shuffle(slots)
        offsets = []
        for piece, (cx, cy) in zip(range(self.count), slots):
            r, c = divmod(piece, self.cols)
            cx += rng.uniform(-0.1, 0.1) * self.pw
            cy += rng.uniform(-0.1, 0.1) * self.ph
            offsets.append((cx - (c + 0.5) * self.pw, cy - (r + 0.5) * self.ph))
        return offsets, (left, top, left + tw, top + th)
