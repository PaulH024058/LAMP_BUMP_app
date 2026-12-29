"""Tests for main.py with fake serial ports. Run: python -m unittest discover tests"""
import math
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import main as app  # noqa: E402
from PySide6.QtCore import Qt  # noqa: E402


class FakeRF:
    """RF generator and matchbox: answers the 5-byte protocol."""
    def __init__(self):
        self.on, self.power, self.ct, self.cl = False, 0, 500, 500
        self.log, self.rx = [], b""

    def reflected(self):
        return min(self.power, ((self.ct - 620) ** 2 + (self.cl - 380) ** 2) // 40) if self.on else 0

    def write(self, f):
        func, data = f[1], (f[2] << 8) | f[3]
        self.log.append((func, data))
        if func == 0x4F: self.on = bool(data)
        elif func == 0x41: self.power = data
        elif func == 0x45: self.ct = data
        elif func == 0x46: self.cl = data
        value = {0xD4: self.reflected(), 0xD5: self.ct, 0xD6: self.cl}.get(func, 0)
        self.rx = app.RFGenerator1356._frame(f[0], func, value)

    def read(self, n):
        out, self.rx = self.rx[:n], self.rx[n:]
        return out

    def read_all(self): return self.read(99)
    def reset_input_buffer(self): self.rx = b""
    def close(self): pass


class FakeArduino:
    """Sends an increasing voltage every 100 ms, buffered like a real port."""
    def __init__(self, text=None):
        self.t0, self.sent, self.text = time.time(), 0, text

    def _due(self):
        if self.text is not None:
            out, self.text = self.text, b""
            return out
        n = int((time.time() - self.t0) / 0.1)
        out = b"".join(b"%.5f\r\n" % (1 + i * 0.01) for i in range(self.sent, n))
        self.sent = n
        return out

    read_all = _due

    def readline(self):
        time.sleep(0.05)
        return self._due()

    def close(self): pass


def volts(b):
    return (b - 0.0037) / 0.0189 * 0.06365 + 2.462


class Bump(unittest.TestCase):
    def test_value_is_current_even_when_polled_slowly(self):
        m = app.BumpMagnetController("x")
        m.ser = FakeArduino()
        for _ in range(4):
            time.sleep(0.5)
            newest = 1 + (int((time.time() - m.ser.t0) / 0.1) - 1) * 0.01
            self.assertAlmostEqual(volts(m.read_B_T()), newest, delta=0.011)

    def test_cut_lines_and_silence(self):
        m = app.BumpMagnetController("x")
        m.ser = FakeArduino(b"3\r\n2.10000\r\n2.48730\r\n2.4")
        self.assertAlmostEqual(volts(m.read_B_T()), 2.4873)
        time.sleep(1.05)
        self.assertTrue(math.isnan(m.read_B_T()))


class Worker(unittest.TestCase):
    def start(self, gap=0.0, poll=0.05):
        w = app.DeviceManagerWorker(poll_period_s=poll, rf_gap_s=gap)
        w.rf = app.RFGenerator1356("x", cmd_gap_s=gap)
        w.rf.ser = self.dev = FakeRF()
        self.messages = []
        w.status.connect(self.messages.append, Qt.DirectConnection)
        self.addCleanup(self.finish, w)
        return w

    def finish(self, w):
        w.stop()
        self.thread.join(5)
        self.assertFalse(self.thread.is_alive())

    def go(self, w):
        self.thread = threading.Thread(target=w.run)
        self.thread.start()

    def until(self, cond, s=5):
        end = time.time() + s
        while not cond():
            self.assertLess(time.time(), end, "timed out")
            time.sleep(0.005)

    def test_quick_clicks_all_arrive_and_off_wins(self):
        w = self.start()
        for c in ({"kind": "set_power", "power_w": 50}, {"kind": "rf_on"}, {"kind": "rf_off"},
                  {"kind": "set_manual_ctcl", "ct": 1, "cl": 2}):
            w.queue_command(c)
        self.go(w)
        self.until(lambda: self.dev.cl == 2)
        self.assertEqual(self.dev.power, 50)
        self.assertEqual([d for f, d in self.dev.log if f == 0x4F], [0])

    def test_hold_drops_a_waiting_goto(self):
        w = self.start()
        for a in (1, 0, 2):
            w.queue_command({"kind": "mag_activity", "a": a})
        self.assertEqual([c["a"] for c in w._cmds], [0, 2])
        w._cmds.clear()
        w.queue_command({"kind": "mag_control_state", "c": 3})
        w.queue_command({"kind": "mag_activity", "a": 0})
        w.queue_command({"kind": "mag_activity", "a": 1})
        self.assertEqual([c.get("a", "C3") for c in w._cmds], [0, "C3", 0, 1])
        self.go(w)

    def test_off_is_fast_in_a_slow_cycle_and_in_a_long_wait(self):
        for gap, poll in ((0.2, 0.05), (0.0, 10.0)):
            with self.subTest(gap=gap, poll=poll):
                w = self.start(gap, poll)
                self.go(w)
                time.sleep(0.4)
                t = time.time()
                w.queue_command({"kind": "rf_off"})
                self.until(lambda: (0x4F, 0) in self.dev.log)
                self.assertLess(time.time() - t, 0.6)
                w.queue_command({"kind": "disconnect_rf"})
                self.finish(w)

    def optimizer(self, ct, cl, step):
        w = self.start()
        self.thread = threading.Thread()  # not running: steps are called directly
        self.thread.start()
        self.dev.on, self.dev.power, self.dev.ct, self.dev.cl = True, 1000, ct, cl
        w.auto_pc_enabled, w.auto_step, w.auto_interval = True, step, 0
        return w

    def test_optimizer_stays_at_the_best_point(self):
        w = self.optimizer(630, 390, 60)  # near the match: every trial is worse
        w._autotune_step()
        self.assertEqual((self.dev.ct, self.dev.cl), (630, 390))
        self.assertEqual(w.auto_step, 30)

    def test_optimizer_improves(self):
        w = self.optimizer(500, 500, 60)
        w._autotune_step()
        self.assertEqual((self.dev.ct, self.dev.cl), (560, 440))

    def test_rf_off_interrupts_the_optimizer(self):
        w = self.optimizer(500, 500, 60)
        threading.Timer(0.2, w.queue_command, [{"kind": "rf_off"}]).start()
        w._autotune_step()
        self.assertFalse(self.dev.on)
        self.assertEqual((self.dev.ct, self.dev.cl), (560, 500))  # best measured so far
        self.assertEqual(w.auto_step, 60)


class FakeLamp:
    B_PER_AMP_T = 0.03
    MAX_SWEEP, MAX_SWEEP_HIGH, HIGH_CURRENT_A = 25.0, 20.0, 10.0

    def __init__(self, i, rate, reply="S"):
        self.i, self.rate, self.reply, self.sent = i, rate, reply, []

    def read_R0_A(self): return self.i
    def read_R2_A(self): return self.i
    def B_from_R0(self, r0): return r0 * self.B_PER_AMP_T
    def read_sweeprate_A_per_min(self): return self.rate
    def close(self): pass

    def set_sweeprate_A_per_min(self, s):
        self.sent.append(s)
        if self.reply == "S":
            self.rate = s
        return self.reply


class Sweep(unittest.TestCase):
    def check(self, i, rate, reply="S"):
        w = app.DeviceManagerWorker()
        lamp = FakeLamp(i, rate, reply)
        self.messages = []
        w.status.connect(self.messages.append, Qt.DirectConnection)
        for _ in range(3):
            w._limit_sweep(lamp, i)
        return lamp.sent

    def test_limit(self):
        self.assertEqual(self.check(10.5, 25.0), [20.0])
        self.assertEqual(self.check(-10.5, 24.0), [20.0])
        self.assertEqual(self.check(5.0, 25.0), [])
        self.assertEqual(self.check(50.0, 12.0), [])
        self.check(50.0, 25.0, "?S20")
        self.assertEqual(sum("WARNING" in m for m in self.messages), 1)
        self.check(50.0, math.nan)
        self.assertEqual(sum("WARNING" in m for m in self.messages), 1)


class Window(unittest.TestCase):
    def test_opens_and_closes(self):
        qt = app.QApplication.instance() or app.QApplication([])
        win = app.MainWindow()
        win.show()
        end = time.time() + 0.6
        while time.time() < end:
            qt.processEvents()
        self.assertNotEqual(win.lbl_cycle.text(), "—")

        # Commands end up in the saved file, and it loads again
        def wait(s=0.5):
            end = time.time() + s
            while time.time() < end:
                qt.processEvents()
        win.worker.rf = app.RFGenerator1356("x", cmd_gap_s=0)
        win.worker.rf.ser = FakeRF()
        win.cmd.emit({"kind": "set_power", "power_w": 70}); wait()
        win.cmd.emit({"kind": "start_recording"}); wait()
        win.cmd.emit({"kind": "rf_on"}); wait()
        win.cmd.emit({"kind": "rf_off"})
        win.cmd.emit({"kind": "stop_recording"}); wait()
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "x.csv")
            with mock.patch.object(app.QFileDialog, "getSaveFileName", return_value=(path, "")), \
                 mock.patch.object(app.QFileDialog, "getOpenFileName", return_value=(path, "")), \
                 mock.patch.object(app.QMessageBox, "critical", side_effect=AssertionError):
                win.save_csv_as()
                before = [(r.elapsed_s, r.event) for r in win.rows]
                win.load_csv()
                self.assertEqual([(r.elapsed_s, r.event) for r in win.rows], before)
        text = " ".join(e for _, e in before)
        self.assertRegex(text, r"0\.00 s: Set before start: Power set: 70 W.* s: RF ON sent.* s: RF OFF sent")
        win.close()
        self.assertTrue(win.worker.isFinished())


if __name__ == "__main__":
    unittest.main()
