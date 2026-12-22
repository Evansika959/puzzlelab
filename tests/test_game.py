import math
import random
import unittest

from game import Puzzle, PuzzleError

A, B = 1, 2


def make(cols=4, rows=3, w=800, h=600):
    return Puzzle(w, h, cols, rows, seed=7, rng=random.Random(7))


def make_sparse():
    """桌子很大、碎片互相离得很远，测试里的位置不会碰巧挨上别的碎片或桌边。"""
    p = make()
    p.table = (-1e5, -1e5, 1e5, 1e5)
    for i, g in p.groups.items():
        g.x, g.y = 5000 + 1000 * i, 5000
    return p


def place(p, gid, x, y, player=A, reach=0):
    assert p.grab(gid, player)
    return p.drop(gid, x, y, player, reach)


class ScatterTest(unittest.TestCase):
    def test_pieces_start_off_the_board_inside_the_table_and_apart(self):
        for w, h, cols, rows in [(1600, 1200, 8, 6), (1200, 1600, 6, 9), (2000, 400, 20, 4), (900, 900, 2, 2)]:
            p = Puzzle(w, h, cols, rows, 1, random.Random(3))
            x0, y0, x1, y1 = p.table
            boxes = []
            for i, g in p.groups.items():
                r, c = divmod(i, cols)
                left, top = g.x + c * p.pw, g.y + r * p.ph
                on_board = left + p.pw > 0 and left < w and top + p.ph > 0 and top < h
                self.assertFalse(on_board, (w, h, i))
                self.assertTrue(x0 <= left and left + p.pw <= x1 and y0 <= top and top + p.ph <= y1)
                boxes.append((left, top))
            for i, (ax, ay) in enumerate(boxes):
                for bx, by in boxes[i + 1:]:
                    self.assertTrue(abs(ax - bx) >= p.pw or abs(ay - by) >= p.ph)

    def test_rejects_bad_grids(self):
        for cols, rows in [(1, 5), (101, 2), (40, 30)]:
            with self.assertRaises(PuzzleError):
                Puzzle(800, 600, cols, rows, 1)


class HoldTest(unittest.TestCase):
    def test_only_one_player_can_hold_a_piece(self):
        p = make()
        self.assertTrue(p.grab(0, A))
        self.assertFalse(p.grab(0, B))
        self.assertIsNone(p.move(0, 5, 5, B))
        self.assertIsNone(p.drop(0, 5, 5, B))
        p.drop(0, 900, 700, A)
        self.assertTrue(p.grab(0, B))

    def test_cannot_move_without_grabbing_or_grab_unknown(self):
        p = make()
        self.assertIsNone(p.move(0, 5, 5, A))
        self.assertFalse(p.grab(999, A))

    def test_pieces_cannot_leave_the_table(self):
        p = make()
        place(p, 0, 1e9, -1e9)
        x0, y0, x1, y1 = p.table
        g = p.groups[0]
        self.assertAlmostEqual(g.x + p.pw / 2, x1)
        self.assertAlmostEqual(g.y + p.ph / 2, y0)


class SnapTest(unittest.TestCase):
    def test_neighbors_join_when_close_enough(self):
        p = make_sparse()
        place(p, 0, 900, 0)
        s = place(p, 1, 900 + p.snap * 0.7, p.snap * 0.6)
        self.assertEqual(s.removed, [0])
        self.assertEqual((s.group.id, s.group.pieces), (1, {0, 1}))
        self.assertEqual((s.group.x, s.group.y), (900, 0))
        self.assertNotIn(0, p.groups)

    def test_no_join_when_too_far_or_not_neighbors(self):
        p = make_sparse()
        place(p, 0, 900, 0)
        self.assertEqual(place(p, 1, 900 + p.snap * 1.1, 0).removed, [])
        self.assertEqual(place(p, 2, 900, 0).removed, [])

    def test_row_ends_are_not_neighbors(self):
        p = make_sparse()  # 第 3 片在第一行末尾，第 4 片在第二行开头
        place(p, 3, 900, 0)
        self.assertEqual(place(p, 4, 900, 0).removed, [])

    def test_one_drop_can_join_several_groups(self):
        p = make_sparse()
        for i in (1, 4, 6, 9):
            place(p, i, 900, 100)
        s = place(p, 5, 903, 98)
        self.assertEqual(s.placed, 5)
        self.assertEqual(s.group.pieces, {1, 4, 5, 6, 9})

    def test_reach_widens_snapping_up_to_half_a_piece(self):
        p = make_sparse()
        unit = min(p.pw, p.ph)
        self.assertFalse(place(p, 5, 0.4 * unit, 0).locked_now)  # 默认范围够不着
        self.assertTrue(place(p, 5, 0.4 * unit, 0, reach=0.45 * unit).locked_now)
        place(p, 10, 900, 0)
        self.assertEqual(place(p, 11, 900, 0.4 * unit, reach=0.45 * unit).removed, [10])
        # 要得再大也只给半片，放在隔壁的格子上绝不会被吸走
        self.assertFalse(place(p, 0, 0.6 * unit, 0, reach=1e9).locked_now)
        self.assertFalse(place(p, 0, p.pw, 0, reach=1e9).locked_now)
        self.assertFalse(place(p, 0, 0, p.ph, reach=1e9).locked_now)

    def test_sloppy_solo_player_can_finish(self):
        for cols, rows in [(8, 6), (23, 17)]:
            p = Puzzle(1600, 1200, cols, rows, 1, random.Random(4))
            rng, placed = random.Random(5), 0
            for i in rng.sample(range(p.count), p.count):
                a, r = rng.uniform(0, 7), rng.uniform(0, 0.95) * p.max_snap
                if p._group_of[i] in p.groups and not p.groups[p._group_of[i]].locked:
                    gid = p._group_of[i]
                    s = place(p, gid, r * math.cos(a), r * math.sin(a), reach=p.max_snap)
                    self.assertTrue(s.group.locked)
                    placed += s.placed
            self.assertTrue(p.done)
            self.assertEqual(placed, p.count)

    def test_progress_counts_pieces_but_waits_for_the_last_join(self):
        p = Puzzle(800, 200, 4, 2, 1, random.Random(7))
        p.table = (-1e5, -1e5, 1e5, 1e5)
        for i, g in p.groups.items():
            g.x, g.y = 5000 + 1000 * i, 5000
        self.assertEqual(p.progress, 0)
        place(p, 0, 0, 0)  # 单独放对位置也算
        self.assertEqual(p.progress, 1 / 8)
        place(p, 3, 0, 0)
        self.assertEqual(p.progress, 2 / 8)
        for i in (4, 7):
            place(p, i, 0, 0)
        for i, x in ((1, 900), (2, 900), (5, 900), (6, 900)):
            place(p, i, x, 0)
        self.assertFalse(p._loose)
        self.assertEqual((p.done, p.progress), (False, 0.99))  # 中间那块还在底板外面
        place(p, 6, 0, 0)
        self.assertEqual((p.done, p.progress), (True, 1))

    def test_each_piece_scores_once(self):
        p = make_sparse()
        self.assertEqual(place(p, 0, 900, 0).placed, 0)  # 只是挪了个地方
        self.assertEqual(place(p, 1, 900, 0).placed, 2)
        self.assertEqual(place(p, 5, 0, 0).placed, 1)  # 单片放对了底板位置
        self.assertEqual(place(p, 1, 0, 0).placed, 0)  # 两片都算过了

    def test_locks_onto_the_board_and_stays(self):
        p = make_sparse()
        s = place(p, 5, 4, -4)
        self.assertTrue(s.locked_now and s.group.locked)
        self.assertEqual((s.group.x, s.group.y), (0, 0))
        self.assertFalse(p.grab(5, A))
        s = place(p, 6, 5, 5)
        self.assertTrue(s.group.locked)
        self.assertEqual(s.group.pieces, {5, 6})

    def test_piece_in_the_other_players_hand_is_left_alone(self):
        p = make_sparse()
        place(p, 0, 900, 0)
        self.assertTrue(p.grab(0, B))
        self.assertEqual(place(p, 1, 900, 0).removed, [])
        self.assertEqual(p.groups[0].holder, B)
        # 对方原地放下时，再由对方那一次完成合并
        self.assertEqual(p.drop(0, 900, 0, B).removed, [1])


class FinishTest(unittest.TestCase):
    def check_finished(self, p, s, placed):
        self.assertTrue(s.done and p.done)
        self.assertEqual(len(p.groups), 1)
        self.assertEqual(s.group.pieces, set(range(p.count)))
        self.assertEqual((s.group.x, s.group.y, s.group.locked), (0, 0, True))
        self.assertEqual(p.progress, 1)
        self.assertEqual(placed, p.count)  # 每片只算一次，加起来正好是总片数

    def test_finish_on_and_off_the_board(self):
        for base in (0, 900):
            for trial in range(20):
                rng = random.Random(trial)
                p = make_sparse()
                order = list(range(p.count))
                rng.shuffle(order)
                placed, last = 0, 0
                for n, i in enumerate(order):
                    j = lambda: rng.uniform(-0.3, 0.3) * p.snap
                    s = place(p, i, base + j(), j(), player=A if n % 2 else B)
                    placed += s.placed
                    self.assertGreaterEqual(p.progress, last)
                    last = p.progress
                if not s.done:
                    # 离开底板时，误差可能让个别组没接上；逐组再推一下
                    for _ in range(p.count):
                        if p.done:
                            break
                        gid = min(p.groups.values(), key=lambda g: len(g.pieces)).id
                        big = max(p.groups.values(), key=lambda g: len(g.pieces))
                        s = place(p, gid, big.x, big.y)
                        placed += s.placed
                self.check_finished(p, s, placed)


if __name__ == "__main__":
    unittest.main()
