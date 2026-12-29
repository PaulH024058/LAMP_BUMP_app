# © 2026 Paul Hiret
# Licensed under CC BY-NC 4.0

# main.py
# Standalone GUI for RF generator + Magnet (LAMP IPS120-10 or BUMP Arduino).
#
# Install:
#   pip install pyside6 matplotlib pyserial pandas mplcursors pyfirmata
#
# Arduino (BUMP):
#   Upload "StandardFirmata" once (Arduino IDE -> Examples -> Firmata -> StandardFirmata).
#
# Build:
#   pyinstaller --onefile --windowed --hidden-import=pyfirmata main.py

import sys
import time
import math
import csv
from dataclasses import dataclass, asdict
from typing import Optional, List, Dict, Any, Tuple

import pandas as pd

from PySide6.QtCore import Qt, QThread, Signal, Slot, QSettings
from PySide6.QtWidgets import (
    QApplication, QMainWindow, QWidget, QSplitter, QScrollArea, QFrame,
    QVBoxLayout, QHBoxLayout, QGroupBox, QLabel, QPushButton, QComboBox,
    QFileDialog, QMessageBox, QStatusBar, QGridLayout,
    QDoubleSpinBox, QSpinBox
)

import serial
import serial.tools.list_ports
import threading
from collections import deque


from PySide6.QtWidgets import QSplashScreen
from PySide6.QtGui import QPixmap, QIcon
from PySide6.QtCore import Qt
from matplotlib.backends.backend_qtagg import FigureCanvasQTAgg as FigureCanvas
from matplotlib.backends.backend_qtagg import NavigationToolbar2QT as NavigationToolbar
from matplotlib.figure import Figure
import mplcursors

from pyfirmata import Arduino, util


# --------------------------
# Utilities
# --------------------------

def list_com_ports() -> List[str]:
    return [p.device for p in serial.tools.list_ports.comports()]


def is_nan(x) -> bool:
    return isinstance(x, float) and math.isnan(x)

def fmt(v, digits=3):
    if v is None or is_nan(v):
        return "—"
    return f"{v:.{digits}f}"


class CommGap:
    """
    Enforces a minimum time between consecutive serial commands to one device.
    The gap is measured from the previous command, so any settle delay already
    spent in between counts towards it.
    """
    def __init__(self, gap_s: float = 0.0):
        self.gap_s = max(0.0, float(gap_s))
        self._last = 0.0

    def wait(self):
        if self.gap_s > 0.0:
            remaining = self.gap_s - (time.time() - self._last)
            if remaining > 0.0:
                time.sleep(remaining)
        self._last = time.time()


# --------------------------
# Data model (saved to CSV)
# --------------------------

@dataclass
class Row:
    t_epoch: float
    elapsed_s: float

    # RF
    Vdc_V: float
    RFpeak_V: float
    CL_permil: float
    CT_permil: float
    P_fwd_W: float
    P_refl_W: float

    # Magnet
    I0_A: float     # R0 demand/output current (LAMP). For BUMP: NaN.
    I2_A: float     # R2 measured current (LAMP). For BUMP: NaN.
    B_T: float      # For LAMP: from R0; for BUMP: directly from calibration.

    # Commands sent since the previous row: "12.34 s: RF ON sent; 12.80 s: ..."
    event: str = ""


# --------------------------
# LED widget
# --------------------------

class Led(QLabel):
    def __init__(self, diameter: int = 14, parent=None):
        super().__init__(parent)
        self._d = diameter
        self.setFixedSize(diameter, diameter)
        self.set_red()

    def set_red(self):
        self.setStyleSheet(f"background:#d33;border:1px solid #222;border-radius:{self._d//2}px;")

    def set_green(self):
        self.setStyleSheet(f"background:#3c3;border:1px solid #222;border-radius:{self._d//2}px;")


# --------------------------
# Magnet controllers
# --------------------------

class LampMagnetController:
    """
    Oxford IPS120-10 style commands:
      Control: C0/C1/C2/C3
      Activity: A0/A1/A2/A4
      Setpoint current: I<value>
      Sweep rate (A/min): S<value>
      Polarity: P0/P1/P2/P4
      Readback: R0 (demand/output), R2 (measured)
      Version: V
    """
    B_PER_AMP_T = 0.032458  # B[T] = I[A] * 0.032458 (you requested using R0)

    MAX_SWEEP = 25.0        # A/min
    MAX_SWEEP_HIGH = 20.0   # A/min above HIGH_CURRENT_A
    HIGH_CURRENT_A = 10.0

    def __init__(self, port: str, baud: int = 9600, timeout: float = 0.10, cmd_gap_s: float = 0.0):
        self.port = port
        self.baud = baud
        self.timeout = timeout
        self.ser: Optional[serial.Serial] = None
        self.terminator = b"\r"
        self.gap = CommGap(cmd_gap_s)

    def open(self):
        try:
            self.ser = serial.Serial(
                self.port,
                self.baud,
                timeout=self.timeout,
                stopbits=serial.STOPBITS_TWO
            )
            # Optional: read version to validate comm
            _ = self.version()
        except Exception:
            if self.ser:
                try:
                    self.ser.close()
                except Exception:
                    pass
            self.ser = None
            raise

    def close(self):
        try:
            if self.ser:
                self.ser.close()
        finally:
            self.ser = None
            time.sleep(0.20)

    def _writeline(self, s: str):
        if self.ser:
            self.gap.wait()
            self.ser.write(s.encode("ascii") + self.terminator)

    def _readline(self) -> str:
        if not self.ser:
            return ""
        return self.ser.readline().decode(errors="ignore").strip()

    def version(self) -> str:
        self._writeline("V")
        return self._readline()

    def set_control(self, c: int):
        self._writeline(f"C{c}")
        _ = self._readline()

    def set_activity(self, a: int):
        self._writeline(f"A{a}")
        _ = self._readline()

    def set_setpoint_A(self, i_set: float):
        # IPS accepts decimal strings (e.g. I92.750)
        self._writeline(f"I{i_set:.3f}")
        _ = self._readline()

    def set_sweeprate_A_per_min(self, s: float) -> str:
        # Many setups use integer; accept float but send as integer A/min to be safe
        s_int = int(round(s))
        self._writeline(f"S{s_int}")
        return self._readline()

    def read_sweeprate_A_per_min(self) -> float:
        """Rate set in the power supply, also when set on its front panel."""
        self._writeline("R6")
        try:
            return float(self._readline()[1:])
        except ValueError:
            return math.nan

    def set_polarity(self, p: int):
        self._writeline(f"P{p}")
        _ = self._readline()

    def read_R0_A(self) -> float:
        self._writeline("R0")
        resp = self._readline()
        # typical response like "I+12.345" or similar; your MATLAB used resp[1:]
        if len(resp) >= 2:
            try:
                return float(resp[1:])
            except Exception:
                return math.nan
        return math.nan

    def read_R2_A(self) -> float:
        self._writeline("R2")
        resp = self._readline()
        if len(resp) >= 2:
            try:
                return float(resp[1:])
            except Exception:
                return math.nan
        return math.nan

    def B_from_R0(self, r0_A: float) -> float:
        if is_nan(r0_A):
            return math.nan
        return r0_A * self.B_PER_AMP_T


class BumpMagnetController:
    """
    BUMP: read A0 voltage streamed by Arduino sketch over Serial.

    Calibration (from you):
      Icoil = (V_A0 - 2.462) / 0.06365
      B     = Icoil*0.0189 + 0.0037
    """
    MAX_AGE_S = 1.0  # older values are not reported

    def __init__(self, port: str):
        self.port = port
        self.ser: Optional[serial.Serial] = None
        self._rx = b""
        self._synced = False      # False until the first line end: that line may be cut
        self._latest_v = math.nan
        self._latest_t = 0.0

        self.v_offset = 2.462
        self.v_to_i = 0.06365
        self.i_to_b = 0.0189
        self.b_offset = 0.0037

    def open(self):
        # Important: opening the port resets the Arduino
        self.ser = serial.Serial(self.port, 115200, timeout=1)
        time.sleep(2.0)
        # clear any boot garbage
        try:
            self.ser.reset_input_buffer()
        except Exception:
            pass

    def close(self):
        try:
            if self.ser:
                self.ser.close()
        finally:
            self.ser = None
            time.sleep(0.2)

    def _take(self, data: bytes):
        """Adds received bytes and keeps the newest valid voltage."""
        self._rx += data
        *lines, self._rx = self._rx.split(b"\n")
        if lines and not self._synced:
            self._synced = True
            lines = lines[1:]
        for line in lines:
            try:
                v = float(line.decode("ascii", errors="ignore").strip())
            except ValueError:
                continue
            if 0.0 <= v <= 5.1:
                self._latest_v = v
                self._latest_t = time.time()

    def read_B_T(self) -> float:
        """
        Field from the newest line. The Arduino sends faster than we poll, so reading
        one line per call would fall further and further behind.
        """
        if not self.ser:
            return math.nan
        try:
            self._take(self.ser.read_all() or b"")
            deadline = time.time() + self.MAX_AGE_S
            while time.time() - self._latest_t > self.MAX_AGE_S:
                if time.time() > deadline:
                    return math.nan
                self._take(self.ser.readline())

            icoil = (self._latest_v - self.v_offset) / self.v_to_i
            return icoil * self.i_to_b + self.b_offset
        except Exception:
            return math.nan


# --------------------------
# RF generator controller (5-byte protocol)
# --------------------------

class RFGenerator1356:
    """
    5-byte protocol: [ADDR][FUNC][DATA_HI][DATA_LO][CHECK]
    CHECK = XOR of first 4 bytes.
    Generator addr = 0x00
    Matchbox addr  = configurable (default 0x01)
    """

    ADDR_GEN = 0x00

    def __init__(self, port: str, baud: int = 9600, timeout: float = 0.05, addr_mb: int = 0x01,
                 cmd_gap_s: float = 0.20):
        self.port = port
        self.baud = baud
        self.timeout = timeout
        self.addr_mb = addr_mb
        self.ser: Optional[serial.Serial] = None
        self._io_lock = threading.Lock()
        self.gap = CommGap(cmd_gap_s)

    def open(self):
        try:
            self.ser = serial.Serial(self.port, self.baud, timeout=self.timeout)
        except Exception:
            if self.ser:
                try:
                    self.ser.close()
                except Exception:
                    pass
            self.ser = None
            raise

    def close(self):
        try:
            if self.ser:
                self.ser.close()
        finally:
            self.ser = None
            time.sleep(0.20)

    @staticmethod
    def _frame(addr: int, func: int, data: int) -> bytes:
        data &= 0xFFFF
        hi = (data >> 8) & 0xFF
        lo = data & 0xFF
        chk = (addr ^ func ^ hi ^ lo) & 0xFF
        return bytes([addr & 0xFF, func & 0xFF, hi, lo, chk])

    def _txrx_u16(self, addr: int, func: int, data: int = 0, read_n: int = 5) -> float:
        if not self.ser:
            return math.nan
        with self._io_lock:
            self.gap.wait()
            self.ser.reset_input_buffer()
            self.ser.write(self._frame(addr, func, data))
            resp = self.ser.read(read_n)
            if len(resp) < 4:
                resp += self.ser.read_all()
            if len(resp) >= 4:
                return (resp[2] << 8) | resp[3]
            return math.nan

    def _write_u16(self, addr: int, func: int, data: int):
        if not self.ser:
            return
        with self._io_lock:
            self.gap.wait()
            self.ser.write(self._frame(addr, func, int(data)))

    # reads
    def read_forward_power_W(self) -> float:
        return self._txrx_u16(self.ADDR_GEN, 0xD1, 0)

    def read_reflected_power_W(self) -> float:
        return self._txrx_u16(self.ADDR_GEN, 0xD4, 0)

    def read_vdc_V(self) -> float:
        return self._txrx_u16(self.ADDR_GEN, 0xD2, 0)

    def read_rfpeak_V(self) -> float:
        return self._txrx_u16(self.ADDR_GEN, 0xD9, 0)

    def read_ct_permil(self) -> float:
        return self._txrx_u16(self.addr_mb, 0xD5, 0)

    def read_cl_permil(self) -> float:
        return self._txrx_u16(self.addr_mb, 0xD6, 0)

    # writes
    def rf_on(self):
        self._write_u16(self.ADDR_GEN, 0x4F, 1)

    def rf_off(self):
        self._write_u16(self.ADDR_GEN, 0x4F, 0)

    def set_power_w(self, power_w: int):
        power_w = max(0, min(int(power_w), 65535))
        self._write_u16(self.ADDR_GEN, 0x41, power_w)

    def set_mb_mode(self, mode_value: int):
        self._write_u16(self.addr_mb, 0x4D, int(mode_value))

    def set_ct_cl(self, ct_permil: int, cl_permil: int):
        ct = max(0, min(int(ct_permil), 1000))
        cl = max(0, min(int(cl_permil), 1000))
        self._write_u16(self.addr_mb, 0x45, ct)
        time.sleep(0.25)
        self._write_u16(self.addr_mb, 0x46, cl)
        time.sleep(0.25)


# --------------------------
# Worker thread (owns devices)
# --------------------------

class DeviceManagerWorker(QThread):
    telemetry = Signal(object)
    status = Signal(str)

    rf_comm_ok = Signal(bool)
    mag_comm_ok = Signal(bool)
    recording_state = Signal(bool)
    rf_mode_state = Signal(str)
    auto_pc_state = Signal(bool)

    rf_connected = Signal(bool, str)
    mag_connected = Signal(bool, str)

    def __init__(self, poll_period_s: float = 0.2, rf_gap_s: float = 0.20, mag_gap_s: float = 0.0):
        super().__init__()
        self.poll_period_s = poll_period_s
        self.rf_gap_s = rf_gap_s     # minimum time between commands to the RF generator/matchbox
        self.mag_gap_s = mag_gap_s   # minimum time between commands to the LAMP magnet
        self._running = True

        self.rf: Optional[RFGenerator1356] = None

        self.mag_mode = "None"
        self.mag_lamp: Optional[LampMagnetController] = None
        self.mag_bump: Optional[BumpMagnetController] = None

        self._rf_port_connected = ""
        self._mag_port_connected = ""

        self._recording = False
        self._t0_record = None

        self._rf_last_ok = None
        self._mag_last_ok = None
        self._comm_grace_s = 2.0

        # Filled by the GUI thread, emptied by this one
        self._cmds: deque = deque()
        self._cmds_lock = threading.Lock()
        self._cmd_event = threading.Event()

        # RF matching mode
        self._match_mode = "Manual"

        # auto(PC) tuning (RF matchbox)
        self.auto_pc_enabled = False
        self.auto_step = 20
        self.auto_min_step = 1
        self.auto_interval = 0.40
        self._auto_last = 0.0
        self._auto_ct = 500
        self._auto_cl = 500

        # Magnet sweep-rate safety (LAMP)
        self._last_R2_A = math.nan  # used for sweep-rate clamp threshold
        self._last_sweep = math.nan  # last rate sent
        self._slowdown_failed = False
        self._cycle_s = 0.0

        # History of the recording
        self._events: List[str] = []           # waiting for the next row
        self._settings: Dict[str, str] = {}    # last command of each kind

    def stop(self):
        self._running = False
        self._cmd_event.set()  # do not sit out a long wait

    @Slot(object)
    def queue_command(self, cmd: Dict[str, Any]):
        """
        Commands run in order. RF OFF and Hold go first, and drop the waiting
        commands they contradict.
        """
        with self._cmds_lock:
            if self._is_urgent(cmd):
                drop = "rf_on" if cmd["kind"] == "rf_off" else "mag_activity"
                cmds = [c for c in self._cmds if c["kind"] != drop]
                if cmd["kind"] == "mag_activity":
                    # A magnet still in local mode refuses this Hold, so it is also sent
                    # once more after a waiting control command (such as C3)
                    control = [i for i, c in enumerate(cmds) if c["kind"] == "mag_control_state"]
                    if control:
                        cmds.insert(control[-1] + 1, dict(cmd))
                self._cmds = deque([cmd] + cmds)
            else:
                self._cmds.append(cmd)
            self._cmd_event.set()

    @staticmethod
    def _is_urgent(cmd: Dict[str, Any]) -> bool:
        return cmd["kind"] == "rf_off" or (cmd["kind"] == "mag_activity" and int(cmd["a"]) == 0)

    def _next_cmd(self, urgent_only: bool = False) -> Optional[Dict[str, Any]]:
        with self._cmds_lock:
            if self._cmds and (not urgent_only or self._is_urgent(self._cmds[0])):
                return self._cmds.popleft()
            if not self._cmds:
                self._cmd_event.clear()
            return None

    def _apply_cmds(self, urgent_only: bool = False):
        while (cmd := self._next_cmd(urgent_only)) is not None:
            self._apply_cmd(cmd)

    def _emit_comm_health(self):
        now = time.time()
        rf_ok = self._rf_last_ok is not None and (now - self._rf_last_ok) <= self._comm_grace_s
        mag_ok = self._mag_last_ok is not None and (now - self._mag_last_ok) <= self._comm_grace_s
        self.rf_comm_ok.emit(rf_ok)
        self.mag_comm_ok.emit(mag_ok)

    def _event(self, text: str, key: Optional[str] = None):
        """
        A status that belongs in the history of a recording. With a key ("rf.power"),
        it is also remembered as the setting in force.
        """
        self.status.emit(text)
        if key:
            self._settings[key] = text
        if self._recording:
            self._history(text)

    def _history(self, text: str):
        # ";" separates events; plain ASCII opens cleanly in Excel
        text = text.replace(" ‰", " permil").replace(";", ",")
        self._events.append(f"{time.time() - self._t0_record:.2f} s: {text}")

    def _forget(self, device: str):
        self._settings = {k: v for k, v in self._settings.items() if not k.startswith(device)}

    def _set_recording(self, on: bool):
        if self._recording == on:
            return
        self._recording = on
        if on:
            self._t0_record = time.time()
            self._events = []
            self.status.emit("Recording started")
            if self._settings:
                self._history("Set before start: " + " | ".join(self._settings.values()))
        else:
            self.status.emit("Recording stopped")
        self.recording_state.emit(on)

    # ---------- RF connect/disconnect ----------
    def _disconnect_rf(self):
        try:
            if self.rf:
                self.rf.close()
        except Exception:
            pass
        self.rf = None
        self._rf_last_ok = None
        self._rf_port_connected = ""
        self.rf_comm_ok.emit(False)
        self.rf_connected.emit(False, "")
        self._forget("rf.")
        self._event("RF disconnected")

        self.auto_pc_enabled = False
        self.auto_pc_state.emit(False)

    def _connect_rf(self, port: str, addr_mb: int):
        self._disconnect_rf()
        self.rf = RFGenerator1356(port=port, addr_mb=addr_mb, cmd_gap_s=self.rf_gap_s)
        self.rf.open()
        self._rf_port_connected = port
        self.rf_connected.emit(True, port)
        self._event(f"RF connected on {port} (MB addr 0x{addr_mb:02X})")

        v = self.rf.read_vdc_V()
        if not is_nan(v):
            self._rf_last_ok = time.time()
        self._emit_comm_health()

    # ---------- Magnet connect/disconnect ----------
    def _disconnect_mag(self):
        try:
            if self.mag_lamp:
                self.mag_lamp.close()
        except Exception:
            pass
        try:
            if self.mag_bump:
                self.mag_bump.close()
        except Exception:
            pass

        self.mag_lamp = None
        self.mag_bump = None
        self.mag_mode = "None"
        self._mag_last_ok = None
        self._mag_port_connected = ""
        self.mag_comm_ok.emit(False)
        self.mag_connected.emit(False, "")
        self._last_sweep = math.nan
        self._slowdown_failed = False
        self._forget("mag.")
        self._event("Magnet disconnected")

    def _connect_mag(self, mode: str, port: Optional[str]):
        self._disconnect_mag()
        self.mag_mode = mode

        if mode == "None":
            self.status.emit("Magnet: None")
            return
        if not port:
            raise ValueError("Magnet port not set")

        if mode == "LAMP":
            self.mag_lamp = LampMagnetController(port, cmd_gap_s=self.mag_gap_s)
            self.mag_lamp.open()
            # Default state is Local & Locked on many setups; do not force any state here.
            # We only verify comm.
            _ = self.mag_lamp.version()

            # test readbacks
            r0 = self.mag_lamp.read_R0_A()
            r2 = self.mag_lamp.read_R2_A()
            if not is_nan(r2):
                self._last_R2_A = r2
            if (not is_nan(r0)) or (not is_nan(r2)):
                self._mag_last_ok = time.time()

        elif mode == "BUMP":
            self.mag_bump = BumpMagnetController(port)
            self.mag_bump.open()
            b = self.mag_bump.read_B_T()
            if not is_nan(b):
                self._mag_last_ok = time.time()

        else:
            raise ValueError(f"Unknown magnet mode: {mode}")

        self._mag_port_connected = port
        self.mag_connected.emit(True, port)
        self._event(f"Magnet {mode} connected on {port}")
        self._emit_comm_health()

    # ---------- RF match mode ----------
    def _set_match_mode(self, mode: str):
        self._match_mode = mode
        self.rf_mode_state.emit(mode)

        if not self.rf:
            return

        if mode == "Automatic":
            self.rf.set_mb_mode(2)
            self.auto_pc_enabled = False
            self.auto_pc_state.emit(False)
            self._event("Match mode set: Automatic (matchbox controls CL/CT)", "rf.match")
        elif mode == "Manual":
            self.rf.set_mb_mode(1)
            self.auto_pc_enabled = False
            self.auto_pc_state.emit(False)
            self._event("Match mode set: Manual (computer/user controls CL/CT)", "rf.match")
        elif mode == "Automatic (Computer)":
            self.rf.set_mb_mode(1)
            self.auto_pc_enabled = True
            self.auto_pc_state.emit(True)

            ct = self.rf.read_ct_permil()
            cl = self.rf.read_cl_permil()
            if not is_nan(ct):
                self._auto_ct = int(ct)
            if not is_nan(cl):
                self._auto_cl = int(cl)
            self.auto_step = max(self.auto_min_step, int(self.auto_step))
            self._event("Match mode set: Automatic (Computer), optimizer running", "rf.match")

    def _autotune_step(self):
        if not (self.auto_pc_enabled and self.rf):
            return
        now = time.time()
        if now - self._auto_last < self.auto_interval:
            return
        self._auto_last = now

        pr0 = self.rf.read_reflected_power_W()
        if is_nan(pr0) or pr0 <= 0:
            return  # no reading, already matched, or RF off

        ct = self.rf.read_ct_permil()
        cl = self.rf.read_cl_permil()
        if not is_nan(ct):
            self._auto_ct = int(ct)
        if not is_nan(cl):
            self._auto_cl = int(cl)

        best_pr = pr0
        best_ct = self._auto_ct
        best_cl = self._auto_cl
        step = int(self.auto_step)

        at_ct, at_cl = best_ct, best_cl

        # One axis at a time: CT, then CL from the best CT
        for axis in ("CT", "CL"):
            base_ct, base_cl = best_ct, best_cl
            for d in (+step, -step):
                if self._cmd_event.is_set():
                    break  # a command is waiting
                at_ct = max(0, min(base_ct + (d if axis == "CT" else 0), 1000))
                at_cl = max(0, min(base_cl + (d if axis == "CL" else 0), 1000))
                self.rf.set_ct_cl(at_ct, at_cl)
                time.sleep(0.10)  # let the matchbox settle before measuring
                pr = self.rf.read_reflected_power_W()
                if (not is_nan(pr)) and pr < best_pr:
                    best_pr, best_ct, best_cl = pr, at_ct, at_cl

        # RF OFF or Hold must not wait for the move below
        interrupted = self._cmd_event.is_set()
        self._apply_cmds(urgent_only=True)

        # Always finish on the best point, not on the last one tried
        if (at_ct, at_cl) != (best_ct, best_cl):
            self.rf.set_ct_cl(best_ct, best_cl)
        self._auto_ct, self._auto_cl = best_ct, best_cl

        if interrupted:
            return
        if best_pr >= pr0:
            self.auto_step = max(self.auto_min_step, step // 2)

    # ---------- Magnet command helpers ----------
    def _lamp(self) -> LampMagnetController:
        if not self.mag_lamp:
            raise RuntimeError("LAMP magnet not connected")
        return self.mag_lamp

    def _limit_sweep(self, lamp: LampMagnetController, r2: float):
        """
        Slows a running sweep down when it goes above 10 A, or would before the next
        check. It never speeds the sweep up again.
        """
        if not (abs(r2) + lamp.MAX_SWEEP / 60.0 * self._cycle_s > lamp.HIGH_CURRENT_A):
            self._slowdown_failed = False
            return
        rate = lamp.read_sweeprate_A_per_min()
        if is_nan(rate):
            rate = self._last_sweep
        if rate <= lamp.MAX_SWEEP_HIGH:
            self._slowdown_failed = False
            return
        if self._slowdown_failed:
            return  # already reported
        reply = "" if is_nan(rate) else lamp.set_sweeprate_A_per_min(lamp.MAX_SWEEP_HIGH)
        if reply and not reply.startswith("?"):
            self._last_sweep = lamp.MAX_SWEEP_HIGH
            self._event(f"Sweep rate {lamp.MAX_SWEEP_HIGH:.0f} A/min (slowed automatically near "
                        f"{lamp.HIGH_CURRENT_A:.0f} A, was {rate:.0f})", "mag.sweep")
        else:
            self._slowdown_failed = True
            self._event(f"WARNING: could not limit the sweep to {lamp.MAX_SWEEP_HIGH:.0f} A/min near "
                        f"{lamp.HIGH_CURRENT_A:.0f} A ({reply or 'no answer'}). Check the power supply.")

    def _apply_cmd(self, cmd: Dict[str, Any]):
        kind = cmd.get("kind")

        try:
            # RF connect/disconnect
            if kind == "connect_rf":
                try:
                    self._connect_rf(port=cmd["port"], addr_mb=int(cmd["addr_mb"]))
                except Exception as e:
                    self.status.emit(f"RF connect failed ({type(e).__name__}): {e}")

            elif kind == "disconnect_rf":
                self._disconnect_rf()

            # Magnet connect/disconnect
            elif kind == "connect_mag":
                try:
                    self._connect_mag(mode=cmd["mode"], port=cmd.get("port"))
                except Exception as e:
                    self.status.emit(f"Magnet connect failed ({type(e).__name__}): {e}")
                    self.status.emit(f"Magnet connect failed ({type(e).__name__}): {repr(e)}")
            elif kind == "disconnect_mag":
                self._disconnect_mag()

            # RF controls
            elif kind == "rf_on" and self.rf:
                self.rf.rf_on()
                self._event("RF ON sent", "rf.on")

            elif kind == "rf_off":
                if self.rf:
                    self.rf.rf_off()
                    self._event("RF OFF sent", "rf.on")
                else:
                    self.status.emit("RF OFF not sent: RF generator not connected")

            elif kind == "set_power" and self.rf:
                self.rf.set_power_w(int(cmd["power_w"]))
                self._event(f"Power set: {int(cmd['power_w'])} W", "rf.power")

            elif kind == "set_match_mode":
                self._set_match_mode(str(cmd["mode"]))

            elif kind == "set_manual_ctcl" and self.rf:
                if self._match_mode != "Manual":
                    self.status.emit("CL/CT write ignored (not in Manual mode)")
                else:
                    self.rf.set_ct_cl(int(cmd["ct"]), int(cmd["cl"]))
                    self._event(f"Manual CT/CL set: CT={int(cmd['ct'])} ‰, CL={int(cmd['cl'])} ‰", "rf.ctcl")

            elif kind == "auto_pc_start":
                if self._match_mode != "Automatic (Computer)":
                    self.status.emit("Auto(Computer) start ignored (mode not selected)")
                else:
                    self.auto_pc_enabled = True
                    self.auto_pc_state.emit(True)
                    self._event("Auto(Computer) optimizer enabled")

            elif kind == "auto_pc_stop":
                self.auto_pc_enabled = False
                self.auto_pc_state.emit(False)
                self._event("Auto(Computer) optimizer stopped")

            elif kind == "auto_pc_params":
                self.auto_step = int(cmd.get("step", self.auto_step))
                self.auto_interval = float(cmd.get("interval", self.auto_interval))
                self._event(f"Auto(Computer) params: step={self.auto_step} ‰, interval={self.auto_interval:.2f}s")

            # Communication timing
            elif kind == "set_timing":
                self.poll_period_s = max(0.0, float(cmd.get("poll_s", self.poll_period_s)))
                self.rf_gap_s = max(0.0, float(cmd.get("rf_gap_s", self.rf_gap_s)))
                self.mag_gap_s = max(0.0, float(cmd.get("mag_gap_s", self.mag_gap_s)))
                if self.rf:
                    self.rf.gap.gap_s = self.rf_gap_s
                if self.mag_lamp:
                    self.mag_lamp.gap.gap_s = self.mag_gap_s
                self.status.emit(
                    f"Timing set: poll={self.poll_period_s:.2f}s, "
                    f"RF gap={self.rf_gap_s:.2f}s, magnet gap={self.mag_gap_s:.2f}s"
                )

            # Magnet (LAMP) controls
            elif kind == "mag_control_state":
                # only valid for LAMP
                lamp = self._lamp()
                lamp.set_control(int(cmd["c"]))
                self._event(f"Magnet control set: C{int(cmd['c'])}", "mag.control")

            elif kind == "mag_activity":
                lamp = self._lamp()
                a = int(cmd["a"])
                lamp.set_activity(a)
                self._event(f"Magnet activity: A{a}", "mag.activity")

            elif kind == "mag_setpoint":
                lamp = self._lamp()
                i_set = float(cmd["i_set_A"])
                lamp.set_setpoint_A(i_set)
                self._event(f"Magnet setpoint: {i_set:.3f} A", "mag.setpoint")

            elif kind == "mag_sweeprate":
                lamp = self._lamp()
                user_s = float(cmd["s_Amin"])

                # clamp rule (A/min): always <=25; if |R2|>10 then <=20
                r2 = self._last_R2_A
                high = not is_nan(r2) and abs(r2) > lamp.HIGH_CURRENT_A
                max_s = lamp.MAX_SWEEP_HIGH if high else lamp.MAX_SWEEP
                s_send = max(0.0, min(user_s, max_s))

                lamp.set_sweeprate_A_per_min(s_send)
                self._last_sweep = s_send
                if s_send != user_s:
                    self._event(f"Sweep rate clamped to {s_send:.0f} A/min (requested {user_s:.0f})", "mag.sweep")
                else:
                    self._event(f"Sweep rate set: {s_send:.0f} A/min", "mag.sweep")

            elif kind == "mag_polarity":
                lamp = self._lamp()
                p = int(cmd["p"])
                if p not in (0, 1, 2, 4):
                    raise ValueError("Polarity must be P0/P1/P2/P4")
                lamp.set_polarity(p)
                self._event(f"Magnet polarity command: P{p}", "mag.polarity")

            # Recording
            elif kind == "start_recording":
                self._set_recording(True)

            elif kind == "stop_recording":
                self._set_recording(False)

        except Exception as e:
            self.status.emit(f"Command error ({kind}): {type(e).__name__}: {e}")

    def run(self):
        self.status.emit("Worker running")
        last = time.time()

        while self._running:
            self._apply_cmds()

            if self._match_mode == "Automatic (Computer)":
                self._autotune_step()

            # Wait for the next cycle, waking up for commands
            while self._running:
                remaining = self.poll_period_s - (time.time() - last)
                if remaining <= 0.0:
                    break
                if self._cmd_event.wait(remaining):
                    self._apply_cmds()
            t = time.time()
            cycle_s = t - last  # actual time between telemetry samples
            last = t
            self._cycle_s = cycle_s

            # ---- RF telemetry ----
            # Spacing between commands is enforced by self.rf.gap (user-set "RF command gap").
            Vdc = RFpeak = CL = CT = math.nan
            Pfwd = Prefl = math.nan
            if self.rf:
                try:
                    Vdc = self.rf.read_vdc_V()
                    self._apply_cmds(urgent_only=True)
                    RFpeak = self.rf.read_rfpeak_V()
                    self._apply_cmds(urgent_only=True)
                    CL = self.rf.read_cl_permil()
                    self._apply_cmds(urgent_only=True)
                    CT = self.rf.read_ct_permil()
                    self._apply_cmds(urgent_only=True)
                    Pfwd = self.rf.read_forward_power_W()
                    self._apply_cmds(urgent_only=True)
                    Prefl = self.rf.read_reflected_power_W()
                    if any(not is_nan(v) for v in (Vdc, RFpeak, CL, CT, Pfwd, Prefl)):
                        self._rf_last_ok = time.time()
                except Exception:
                    pass

            # ---- Magnet telemetry ----
            I0 = I2 = B = math.nan
            if self.mag_lamp:
                try:
                    I0 = self.mag_lamp.read_R0_A()
                    I2 = self.mag_lamp.read_R2_A()
                    if not is_nan(I2):
                        self._last_R2_A = I2
                    self._limit_sweep(self.mag_lamp, I0 if is_nan(I2) else I2)
                    B = self.mag_lamp.B_from_R0(I0)  # per your request: use R0 for B
                    if any(not is_nan(v) for v in (I0, I2, B)):
                        self._mag_last_ok = time.time()
                except Exception:
                    pass
            elif self.mag_bump:
                try:
                    B = self.mag_bump.read_B_T()
                    if not is_nan(B):
                        self._mag_last_ok = time.time()
                except Exception:
                    pass

            self._emit_comm_health()

            elapsed = (t - self._t0_record) if (self._recording and self._t0_record) else 0.0
            events, self._events = self._events, []
            self.telemetry.emit({
                "event": "; ".join(events),
                "t_epoch": t,
                "elapsed_s": elapsed,
                "cycle_s": cycle_s,

                "Vdc_V": Vdc,
                "RFpeak_V": RFpeak,
                "CL_permil": CL,
                "CT_permil": CT,
                "P_fwd_W": Pfwd,
                "P_refl_W": Prefl,

                "I0_A": I0,
                "I2_A": I2,
                "B_T": B,

                "recording": self._recording,
                "match_mode": self._match_mode,
                "auto_pc_enabled": self.auto_pc_enabled,
                "mag_mode": self.mag_mode
            })

        self._disconnect_rf()
        self._disconnect_mag()
        self.status.emit("Worker stopped")


# --------------------------
# Plot widget
# --------------------------

class LivePlot(QWidget):
    def __init__(self, parent=None):
        super().__init__(parent)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)

        self.fig = Figure()
        self.canvas = FigureCanvas(self.fig)
        self.toolbar = NavigationToolbar(self.canvas, self)

        layout.addWidget(self.toolbar)
        layout.addWidget(self.canvas)

        self.ax = self.fig.add_subplot(111)
        self.ax2 = self.ax.twinx()

        self.ax.set_xlabel("Time [s]")
        self.ax.set_ylabel("Vdc / RFpeak [V]")
        self.ax2.set_ylabel("B [T]")

        (self.line_vdc,) = self.ax.plot([], [], label="Vdc [V]")
        (self.line_rfpeak,) = self.ax.plot([], [], label="RFpeak [V]")
        (self.line_b,) = self.ax2.plot([], [], label="B [T]")

        self.ax.legend(loc="upper left")
        self.ax2.legend(loc="upper right")

        self._cursor = mplcursors.cursor([self.line_vdc, self.line_rfpeak, self.line_b], hover=True)
        self._cursor.connect("add", lambda sel: sel.annotation.set_text(
            f"t={sel.target[0]:.2f} s\ny={sel.target[1]:.3f}"
        ))
        self.fig.tight_layout()

        self.x, self.vdc, self.rfpeak, self.b = [], [], [], []

    def clear(self):
        self.x, self.vdc, self.rfpeak, self.b = [], [], [], []
        self.line_vdc.set_data([], [])
        self.line_rfpeak.set_data([], [])
        self.line_b.set_data([], [])
        self.canvas.draw_idle()

    def append(self, t_s: float, vdc: float, rfpeak: float, b: float, max_points=2000):
        self.x.append(t_s)
        self.vdc.append(vdc)
        self.rfpeak.append(rfpeak)
        self.b.append(b)

        if len(self.x) > max_points:
            self.x = self.x[-max_points:]
            self.vdc = self.vdc[-max_points:]
            self.rfpeak = self.rfpeak[-max_points:]
            self.b = self.b[-max_points:]

        self.line_vdc.set_data(self.x, self.vdc)
        self.line_rfpeak.set_data(self.x, self.rfpeak)
        self.line_b.set_data(self.x, self.b)

        self.ax.relim(); self.ax.autoscale_view()
        self.ax2.relim(); self.ax2.autoscale_view()
        self.canvas.draw_idle()


# --------------------------
# Main window
# --------------------------

class MainWindow(QMainWindow):
    cmd = Signal(object)

    def __init__(self):
        super().__init__()
        self.setWindowTitle("Plasma Control UB")
        self.resize(1600, 850)

        self.rows: List[Row] = []

        # actual connected state (prevents false COM conflicts)
        self.rf_is_connected = False
        self.mag_is_connected = False
        self.rf_connected_port = ""
        self.mag_connected_port = ""

        # Status bar
        self.status_bar = QStatusBar()
        self.setStatusBar(self.status_bar)
        self.badge = QLabel("Stopped")
        self.badge.setStyleSheet("padding: 2px 8px; border: 1px solid #333; border-radius: 6px;")
        self.status_bar.addPermanentWidget(self.badge)
        self.status_bar.showMessage("Ready.")

        # 3-column splitter: left controls, center plot, right magnet panel
        splitter = QSplitter(Qt.Horizontal)
        splitter.setHandleWidth(8)

        # ---------------- LEFT (scroll) ----------------
        left_container = QWidget()
        left_layout = QVBoxLayout(left_container)

        left_scroll = QScrollArea()
        left_scroll.setWidgetResizable(True)
        left_scroll.setFrameShape(QFrame.StyledPanel)
        left_scroll.setWidget(left_container)

        # RF Group
        rf_group = QGroupBox("RF Generator (13.56 MHz)")
        rf_layout = QVBoxLayout(rf_group)

        rf_top = QHBoxLayout()
        rf_top.addWidget(QLabel("Comm:"))
        self.led_rf = Led()
        rf_top.addWidget(self.led_rf)
        rf_top.addStretch(1)
        self.btn_rf_connect = QPushButton("Connect")
        self.btn_rf_disconnect = QPushButton("Disconnect")
        rf_top.addWidget(self.btn_rf_connect)
        rf_top.addWidget(self.btn_rf_disconnect)

        rf_port_row = QHBoxLayout()
        rf_port_row.addWidget(QLabel("COM Port:"))
        self.cmb_rf_port = QComboBox()
        self.cmb_rf_port.addItems(list_com_ports())
        rf_port_row.addWidget(self.cmb_rf_port)

        self.btn_refresh_ports = QPushButton("Refresh")
        rf_port_row.addWidget(self.btn_refresh_ports)

        mb_row = QHBoxLayout()
        mb_row.addWidget(QLabel("Matchbox addr (hex):"))
        self.spn_mb_addr = QSpinBox()
        self.spn_mb_addr.setRange(0, 255)
        self.spn_mb_addr.setValue(0x01)
        self.spn_mb_addr.setDisplayIntegerBase(16)
        self.spn_mb_addr.setPrefix("0x")
        mb_row.addWidget(self.spn_mb_addr)

        rf_layout.addLayout(rf_top)
        rf_layout.addLayout(rf_port_row)
        rf_layout.addLayout(mb_row)

        # RF Control box
        rfctrl = QGroupBox("RF Control (works before recording)")
        rfctrl_l = QVBoxLayout(rfctrl)

        onoff = QHBoxLayout()
        self.btn_rf_on = QPushButton("RF ON")
        self.btn_rf_off = QPushButton("RF OFF")
        onoff.addWidget(self.btn_rf_on)
        onoff.addWidget(self.btn_rf_off)

        powrow = QHBoxLayout()
        powrow.addWidget(QLabel("Power set [W]:"))
        self.spn_power = QSpinBox()
        self.spn_power.setRange(0, 5000)
        self.spn_power.setValue(20)
        powrow.addWidget(self.spn_power)
        self.btn_set_power = QPushButton("Apply")
        powrow.addWidget(self.btn_set_power)

        matchrow = QHBoxLayout()
        matchrow.addWidget(QLabel("Matching mode:"))
        self.cmb_match = QComboBox()
        self.cmb_match.addItems(["Manual", "Automatic", "Automatic (Computer)"])
        matchrow.addWidget(self.cmb_match)
        self.btn_set_match = QPushButton("Apply")
        matchrow.addWidget(self.btn_set_match)

        manual_ctcl = QGridLayout()
        manual_ctcl.addWidget(QLabel("CT set [‰]:"), 0, 0)
        self.spn_ct = QDoubleSpinBox()
        self.spn_ct.setRange(0, 1000)
        self.spn_ct.setDecimals(0)
        self.spn_ct.setValue(500)
        manual_ctcl.addWidget(self.spn_ct, 0, 1)

        manual_ctcl.addWidget(QLabel("CL set [‰]:"), 1, 0)
        self.spn_cl = QDoubleSpinBox()
        self.spn_cl.setRange(0, 1000)
        self.spn_cl.setDecimals(0)
        self.spn_cl.setValue(500)
        manual_ctcl.addWidget(self.spn_cl, 1, 1)

        self.btn_set_ctcl = QPushButton("Apply CT/CL (Manual)")
        manual_ctcl.addWidget(self.btn_set_ctcl, 2, 0, 1, 2)

        autopc = QGroupBox("Automatic (Computer) optimizer (RF match)")
        autopc_g = QGridLayout(autopc)
        autopc_g.addWidget(QLabel("Step [‰]:"), 0, 0)
        self.spn_auto_step = QSpinBox()
        self.spn_auto_step.setRange(1, 200)
        self.spn_auto_step.setValue(20)
        autopc_g.addWidget(self.spn_auto_step, 0, 1)

        autopc_g.addWidget(QLabel("Interval [s]:"), 1, 0)
        self.spn_auto_interval = QDoubleSpinBox()
        self.spn_auto_interval.setRange(0.05, 5.0)
        self.spn_auto_interval.setDecimals(2)
        self.spn_auto_interval.setValue(0.40)
        autopc_g.addWidget(self.spn_auto_interval, 1, 1)

        self.btn_auto_apply = QPushButton("Apply params")
        self.btn_auto_start = QPushButton("Start optimizer")
        self.btn_auto_stop = QPushButton("Stop optimizer")
        autopc_g.addWidget(self.btn_auto_apply, 2, 0, 1, 2)
        autopc_g.addWidget(self.btn_auto_start, 3, 0)
        autopc_g.addWidget(self.btn_auto_stop, 3, 1)

        rb = QGridLayout()
        self.rb_pfwd = QLabel("—")
        self.rb_prefl = QLabel("—")
        self.rb_vdc = QLabel("—")
        self.rb_rfpeak = QLabel("—")
        self.rb_cl = QLabel("—")
        self.rb_ct = QLabel("—")
        rb.addWidget(QLabel("Forward power [W]:"), 0, 0); rb.addWidget(self.rb_pfwd, 0, 1)
        rb.addWidget(QLabel("Reflected power [W]:"), 1, 0); rb.addWidget(self.rb_prefl, 1, 1)
        rb.addWidget(QLabel("DC bias [V]:"), 2, 0); rb.addWidget(self.rb_vdc, 2, 1)
        rb.addWidget(QLabel("RFpeak [V]:"), 3, 0); rb.addWidget(self.rb_rfpeak, 3, 1)
        rb.addWidget(QLabel("CL [‰]:"), 4, 0); rb.addWidget(self.rb_cl, 4, 1)
        rb.addWidget(QLabel("CT [‰]:"), 5, 0); rb.addWidget(self.rb_ct, 5, 1)

        self.lbl_left_status = QLabel("")
        self.lbl_left_status.setWordWrap(True)

        rfctrl_l.addLayout(onoff)
        rfctrl_l.addLayout(powrow)
        rfctrl_l.addLayout(matchrow)
        rfctrl_l.addLayout(manual_ctcl)
        rfctrl_l.addWidget(autopc)
        rfctrl_l.addSpacing(6)
        rfctrl_l.addLayout(rb)
        rfctrl_l.addWidget(self.lbl_left_status)

        # Communication timing (saved between sessions)
        self.settings = QSettings("PlasmaControlUB", "PlasmaControlUB")
        poll_s = float(self.settings.value("timing/poll_s", 0.20))
        rf_gap_s = float(self.settings.value("timing/rf_gap_s", 0.20))
        mag_gap_s = float(self.settings.value("timing/mag_gap_s", 0.0))

        timing = QGroupBox("Communication timing")
        timing_g = QGridLayout(timing)

        timing_g.addWidget(QLabel("Poll period [s]:"), 0, 0)
        self.spn_poll = QDoubleSpinBox()
        self.spn_poll.setRange(0.05, 10.0)
        self.spn_poll.setDecimals(2)
        self.spn_poll.setSingleStep(0.05)
        self.spn_poll.setValue(poll_s)
        self.spn_poll.setToolTip("Minimum time between two telemetry cycles.")
        timing_g.addWidget(self.spn_poll, 0, 1)

        timing_g.addWidget(QLabel("RF command gap [s]:"), 1, 0)
        self.spn_rf_gap = QDoubleSpinBox()
        self.spn_rf_gap.setRange(0.0, 2.0)
        self.spn_rf_gap.setDecimals(2)
        self.spn_rf_gap.setSingleStep(0.05)
        self.spn_rf_gap.setValue(rf_gap_s)
        self.spn_rf_gap.setToolTip("Minimum time between two commands sent to the RF generator / matchbox.")
        timing_g.addWidget(self.spn_rf_gap, 1, 1)

        timing_g.addWidget(QLabel("Magnet command gap [s]:"), 2, 0)
        self.spn_mag_gap = QDoubleSpinBox()
        self.spn_mag_gap.setRange(0.0, 2.0)
        self.spn_mag_gap.setDecimals(2)
        self.spn_mag_gap.setSingleStep(0.05)
        self.spn_mag_gap.setValue(mag_gap_s)
        self.spn_mag_gap.setToolTip("Minimum time between two commands sent to the LAMP magnet (BUMP streams, not affected).")
        timing_g.addWidget(self.spn_mag_gap, 2, 1)

        self.btn_apply_timing = QPushButton("Apply timing")
        timing_g.addWidget(self.btn_apply_timing, 3, 0, 1, 2)

        timing_g.addWidget(QLabel("Measured cycle [s]:"), 4, 0)
        self.lbl_cycle = QLabel("—")
        timing_g.addWidget(self.lbl_cycle, 4, 1)

        # Recording Panel
        rec_group = QGroupBox("Recording")
        rec_layout = QVBoxLayout(rec_group)

        r1 = QHBoxLayout()
        self.btn_start = QPushButton("Start Recording")
        self.btn_stop = QPushButton("Stop Recording")
        self.btn_stop.setEnabled(False)
        r1.addWidget(self.btn_start)
        r1.addWidget(self.btn_stop)

        r2 = QHBoxLayout()
        self.btn_load = QPushButton("Load CSV")
        self.btn_save = QPushButton("Save CSV As…")
        r2.addWidget(self.btn_load)
        r2.addWidget(self.btn_save)

        self.lbl_rec_status = QLabel("Ready.")
        self.lbl_rec_status.setWordWrap(True)

        rec_layout.addLayout(r1)
        rec_layout.addLayout(r2)
        rec_layout.addWidget(self.lbl_rec_status)

        # Live values (RF + B)
        live = QGroupBox("Live values")
        live_g = QGridLayout(live)

        self.val_vdc = QLabel("—")
        self.val_rfpeak = QLabel("—")
        self.val_cl = QLabel("—")
        self.val_ct = QLabel("—")
        self.val_b = QLabel("—")

        live_g.addWidget(QLabel("Vdc [V]:"), 0, 0); live_g.addWidget(self.val_vdc, 0, 1)
        live_g.addWidget(QLabel("RFpeak [V]:"), 1, 0); live_g.addWidget(self.val_rfpeak, 1, 1)
        live_g.addWidget(QLabel("CL [‰]:"), 2, 0); live_g.addWidget(self.val_cl, 2, 1)
        live_g.addWidget(QLabel("CT [‰]:"), 3, 0); live_g.addWidget(self.val_ct, 3, 1)
        live_g.addWidget(QLabel("B [T]:"), 4, 0); live_g.addWidget(self.val_b, 4, 1)

        left_layout.addWidget(rf_group)
        left_layout.addWidget(rfctrl)
        left_layout.addWidget(timing)
        left_layout.addWidget(rec_group)
        left_layout.addWidget(live)
        left_layout.addStretch(1)

        # ---------------- CENTER (plot) ----------------
        self.plot = LivePlot()

        # ---------------- RIGHT (magnet panel) ----------------
        right_container = QWidget()
        right_layout = QVBoxLayout(right_container)

        mag_group = QGroupBox("Magnet (LAMP IPS120-10 / BUMP Arduino)")
        mag_layout = QVBoxLayout(mag_group)

        mag_top = QHBoxLayout()
        mag_top.addWidget(QLabel("Comm:"))
        self.led_mag = Led()
        mag_top.addWidget(self.led_mag)
        mag_top.addStretch(1)
        self.btn_mag_connect = QPushButton("Connect")
        self.btn_mag_disconnect = QPushButton("Disconnect")
        mag_top.addWidget(self.btn_mag_connect)
        mag_top.addWidget(self.btn_mag_disconnect)

        mag_mode_row = QHBoxLayout()
        mag_mode_row.addWidget(QLabel("Mode:"))
        self.cmb_mag_mode = QComboBox()
        self.cmb_mag_mode.addItems(["None", "LAMP", "BUMP"])
        mag_mode_row.addWidget(self.cmb_mag_mode)

        mag_port_row = QHBoxLayout()
        mag_port_row.addWidget(QLabel("COM Port:"))
        self.cmb_mag_port = QComboBox()
        self.cmb_mag_port.addItems(list_com_ports())
        mag_port_row.addWidget(self.cmb_mag_port)

        # reuse the same refresh button already created on RF side if you want only one,
        # or create a second one here. I'll show a second one:
        self.btn_refresh_ports2 = QPushButton("Refresh")
        mag_port_row.addWidget(self.btn_refresh_ports2)

        mag_layout.addLayout(mag_top)
        mag_layout.addLayout(mag_mode_row)
        mag_layout.addLayout(mag_port_row)

        lamp_ctrl = QGroupBox("LAMP Remote Control")
        lamp_g = QGridLayout(lamp_ctrl)

        # Control state
        lamp_g.addWidget(QLabel("Control state:"), 0, 0)
        self.cmb_control_state = QComboBox()
        self.cmb_control_state.addItems([
            "C0 Local & Locked",
            "C1 Remote & Locked",
            "C2 Local & Unlocked",
            "C3 Remote & Unlocked",
        ])
        lamp_g.addWidget(self.cmb_control_state, 0, 1)
        self.btn_apply_control = QPushButton("Apply")
        lamp_g.addWidget(self.btn_apply_control, 0, 2)

        # Polarity
        lamp_g.addWidget(QLabel("Polarity:"), 1, 0)
        self.cmb_polarity = QComboBox()
        self.cmb_polarity.addItems([
            "P0 No action",
            "P1 Set positive current",
            "P2 Set negative current",
            "P4 Swap polarity",
        ])
        lamp_g.addWidget(self.cmb_polarity, 1, 1)
        self.btn_apply_polarity = QPushButton("Apply")
        lamp_g.addWidget(self.btn_apply_polarity, 1, 2)

        # Setpoint
        lamp_g.addWidget(QLabel("Setpoint [A]:"), 2, 0)
        self.spn_setpoint = QDoubleSpinBox()
        self.spn_setpoint.setRange(-200.0, 200.0)
        self.spn_setpoint.setDecimals(3)
        self.spn_setpoint.setValue(0.0)
        lamp_g.addWidget(self.spn_setpoint, 2, 1)
        self.btn_apply_setpoint = QPushButton("Apply")
        lamp_g.addWidget(self.btn_apply_setpoint, 2, 2)

        # Sweep rate (A/min)
        lamp_g.addWidget(QLabel("Sweep rate [A/min]:"), 3, 0)
        self.spn_sweeprate = QDoubleSpinBox()
        self.spn_sweeprate.setRange(0.0, 1000.0)
        self.spn_sweeprate.setDecimals(0)
        self.spn_sweeprate.setValue(5.0)
        lamp_g.addWidget(self.spn_sweeprate, 3, 1)
        self.btn_apply_sweeprate = QPushButton("Apply")
        lamp_g.addWidget(self.btn_apply_sweeprate, 3, 2)

        # Activity buttons
        self.btn_hold = QPushButton("Hold (A0)")
        self.btn_goto_set = QPushButton("Goto setpoint (A1)")
        self.btn_goto_zero = QPushButton("Goto zero (A2)")
        lamp_g.addWidget(self.btn_hold, 4, 0, 1, 3)
        lamp_g.addWidget(self.btn_goto_set, 5, 0, 1, 3)
        lamp_g.addWidget(self.btn_goto_zero, 6, 0, 1, 3)

        # Live magnet readbacks
        mag_live = QGroupBox("Magnet live readbacks")
        magl = QGridLayout(mag_live)
        self.lbl_r0 = QLabel("—")
        self.lbl_r2 = QLabel("—")
        self.lbl_b = QLabel("—")
        magl.addWidget(QLabel("R0 demand [A]:"), 0, 0); magl.addWidget(self.lbl_r0, 0, 1)
        magl.addWidget(QLabel("R2 measured [A]:"), 1, 0); magl.addWidget(self.lbl_r2, 1, 1)
        magl.addWidget(QLabel("B [T] (from R0):"), 2, 0); magl.addWidget(self.lbl_b, 2, 1)

        self.lbl_mag_status = QLabel("")
        self.lbl_mag_status.setWordWrap(True)

        mag_layout.addWidget(lamp_ctrl)
        mag_layout.addWidget(mag_live)
        mag_layout.addWidget(self.lbl_mag_status)

        right_layout.addWidget(mag_group)
        right_layout.addStretch(1)

        # Assemble 3-panel layout
        splitter.addWidget(left_scroll)
        splitter.addWidget(self.plot)
        splitter.addWidget(right_container)
        splitter.setSizes([460, 900, 440])
        self.setCentralWidget(splitter)

        # Worker
        self.worker = DeviceManagerWorker(poll_period_s=poll_s, rf_gap_s=rf_gap_s, mag_gap_s=mag_gap_s)
        self.cmd.connect(self.worker.queue_command)
        self.worker.telemetry.connect(self.on_telem)
        self.worker.status.connect(self.set_status_text)
        self.worker.rf_comm_ok.connect(self.on_rf_comm)
        self.worker.mag_comm_ok.connect(self.on_mag_comm)
        self.worker.recording_state.connect(self.on_recording_state)
        self.worker.rf_mode_state.connect(self.on_match_mode_state)
        self.worker.auto_pc_state.connect(self.on_auto_pc_state)
        self.worker.rf_connected.connect(self.on_rf_connected)
        self.worker.mag_connected.connect(self.on_mag_connected)
        self.worker.start()

        # Wire UI actions (RF)
        self.btn_rf_connect.clicked.connect(self.connect_rf)
        self.btn_rf_disconnect.clicked.connect(lambda: self.cmd.emit({"kind": "disconnect_rf"}))
        self.btn_rf_on.clicked.connect(lambda: self.cmd.emit({"kind": "rf_on"}))
        self.btn_rf_off.clicked.connect(lambda: self.cmd.emit({"kind": "rf_off"}))
        self.btn_set_power.clicked.connect(lambda: self.cmd.emit({"kind": "set_power", "power_w": int(self.spn_power.value())}))
        self.btn_set_match.clicked.connect(self.apply_match_mode)
        self.btn_set_ctcl.clicked.connect(self.apply_manual_ctcl)
        self.btn_auto_apply.clicked.connect(self.apply_auto_params)
        self.btn_auto_start.clicked.connect(lambda: self.cmd.emit({"kind": "auto_pc_start"}))
        self.btn_auto_stop.clicked.connect(lambda: self.cmd.emit({"kind": "auto_pc_stop"}))
        self.btn_refresh_ports.clicked.connect(self.refresh_ports)
        self.btn_refresh_ports2.clicked.connect(self.refresh_ports)
        self.btn_apply_timing.clicked.connect(self.apply_timing)

        # Wire UI actions (Recording)
        self.btn_start.clicked.connect(lambda: self.cmd.emit({"kind": "start_recording"}))
        self.btn_stop.clicked.connect(lambda: self.cmd.emit({"kind": "stop_recording"}))
        self.btn_load.clicked.connect(self.load_csv)
        self.btn_save.clicked.connect(self.save_csv_as)

        # Wire UI actions (Magnet)
        self.btn_mag_connect.clicked.connect(self.connect_mag)
        self.btn_mag_disconnect.clicked.connect(lambda: self.cmd.emit({"kind": "disconnect_mag"}))

        self.btn_apply_control.clicked.connect(self.apply_mag_control_state)
        self.btn_apply_polarity.clicked.connect(self.apply_mag_polarity)
        self.btn_apply_setpoint.clicked.connect(self.apply_mag_setpoint)
        self.btn_apply_sweeprate.clicked.connect(self.apply_mag_sweeprate)
        self.btn_hold.clicked.connect(lambda: self.cmd.emit({"kind": "mag_activity", "a": 0}))
        self.btn_goto_set.clicked.connect(lambda: self.cmd.emit({"kind": "mag_activity", "a": 1}))
        self.btn_goto_zero.clicked.connect(lambda: self.cmd.emit({"kind": "mag_activity", "a": 2}))

        # Mode-dependent enables
        self.cmb_match.currentTextChanged.connect(self.update_rf_mode_enables)
        self.cmb_mag_mode.currentTextChanged.connect(self.update_mag_mode_enables)
        self.update_rf_mode_enables(self.cmb_match.currentText())
        self.update_mag_mode_enables(self.cmb_mag_mode.currentText())

        self.led_rf.set_red()
        self.led_mag.set_red()

    # ---------------- lifecycle ----------------

    def closeEvent(self, event):
        try:
            # Force disconnect to release ports before closing
            self.cmd.emit({"kind": "disconnect_rf"})
            self.cmd.emit({"kind": "disconnect_mag"})
            time.sleep(0.5)
            self.worker.stop()
            self.worker.wait(2000)
        except Exception:
            pass
        super().closeEvent(event)

    # ---------------- connected state ----------------

    @Slot(bool, str)
    def on_rf_connected(self, ok: bool, port: str):
        self.rf_is_connected = ok
        self.rf_connected_port = port if ok else ""

    @Slot(bool, str)
    def on_mag_connected(self, ok: bool, port: str):
        self.mag_is_connected = ok
        self.mag_connected_port = port if ok else ""

    # ---------------- UI enables ----------------

    def update_rf_mode_enables(self, mode: str):
        manual = (mode == "Manual")
        self.spn_ct.setEnabled(manual)
        self.spn_cl.setEnabled(manual)
        self.btn_set_ctcl.setEnabled(manual)

        auto_pc = (mode == "Automatic (Computer)")
        self.spn_auto_step.setEnabled(auto_pc)
        self.spn_auto_interval.setEnabled(auto_pc)
        self.btn_auto_apply.setEnabled(auto_pc)
        self.btn_auto_start.setEnabled(auto_pc)
        self.btn_auto_stop.setEnabled(auto_pc)

    def update_mag_mode_enables(self, mode: str):
        lamp = (mode == "LAMP")
        # LAMP control widgets enabled only in LAMP mode; BUMP is read-only
        for w in (
            self.cmb_control_state, self.btn_apply_control,
            self.cmb_polarity, self.btn_apply_polarity,
            self.spn_setpoint, self.btn_apply_setpoint,
            self.spn_sweeprate, self.btn_apply_sweeprate,
            self.btn_hold, self.btn_goto_set, self.btn_goto_zero
        ):
            w.setEnabled(lamp)

    def refresh_ports(self):
        ports = list_com_ports()  # or list_com_ports_verbose()

        self.cmb_rf_port.blockSignals(True)
        self.cmb_mag_port.blockSignals(True)

        self.cmb_rf_port.clear()
        self.cmb_mag_port.clear()

        if ports:
            self.cmb_rf_port.addItems(ports)
            self.cmb_mag_port.addItems(ports)
            self.set_status_text(f"Ports refreshed: {', '.join([p.split(' — ')[0] for p in ports])}")
        else:
            self.set_status_text("Ports refreshed: none detected")

        self.cmb_rf_port.blockSignals(False)
        self.cmb_mag_port.blockSignals(False)

    # ---------------- Connect actions with real COM-conflict logic ----------------

    def connect_rf(self):
        rf_port = self.cmb_rf_port.currentText()
        if not rf_port:
            QMessageBox.warning(self, "No COM port", "Select a COM port for the RF generator.")
            return

        # block only if magnet is actually connected on same port
        if self.mag_is_connected and self.mag_connected_port == rf_port:
            QMessageBox.warning(self, "COM port busy",
                                f"{rf_port} is already in use by the Magnet connection. Disconnect Magnet first.")
            return

        addr_mb = int(self.spn_mb_addr.value())
        self.cmd.emit({"kind": "connect_rf", "port": rf_port, "addr_mb": addr_mb})

    def connect_mag(self):
        mode = self.cmb_mag_mode.currentText()
        mag_port = self.cmb_mag_port.currentText() if mode != "None" else None

        if mode != "None":
            if not mag_port:
                QMessageBox.warning(self, "No COM port", "Select a COM port for the Magnet.")
                return

            # block only if RF is actually connected on same port
            if self.rf_is_connected and self.rf_connected_port == mag_port:
                QMessageBox.warning(self, "COM port busy",
                                    f"{mag_port} is already in use by the RF connection. Disconnect RF first.")
                return

        self.cmd.emit({"kind": "connect_mag", "mode": mode, "port": mag_port})

    # ---------------- RF commands ----------------

    def apply_match_mode(self):
        mode = self.cmb_match.currentText()
        self.cmd.emit({"kind": "set_match_mode", "mode": mode})

    def apply_manual_ctcl(self):
        self.cmd.emit({"kind": "set_manual_ctcl", "ct": int(self.spn_ct.value()), "cl": int(self.spn_cl.value())})

    def apply_auto_params(self):
        self.cmd.emit({"kind": "auto_pc_params", "step": int(self.spn_auto_step.value()),
                       "interval": float(self.spn_auto_interval.value())})

    # ---------------- Communication timing ----------------

    def apply_timing(self):
        poll_s = float(self.spn_poll.value())
        rf_gap_s = float(self.spn_rf_gap.value())
        mag_gap_s = float(self.spn_mag_gap.value())
        self.settings.setValue("timing/poll_s", poll_s)
        self.settings.setValue("timing/rf_gap_s", rf_gap_s)
        self.settings.setValue("timing/mag_gap_s", mag_gap_s)
        self.cmd.emit({"kind": "set_timing", "poll_s": poll_s, "rf_gap_s": rf_gap_s, "mag_gap_s": mag_gap_s})

    # ---------------- Magnet commands ----------------

    def apply_mag_control_state(self):
        text = self.cmb_control_state.currentText()
        # "C0 ..." -> extract digit after 'C'
        c = int(text[1])
        self.cmd.emit({"kind": "mag_control_state", "c": c})

    def apply_mag_polarity(self):
        text = self.cmb_polarity.currentText()
        # "P4 ..." -> extract number after 'P' (can be 0/1/2/4)
        p = int(text[1])
        self.cmd.emit({"kind": "mag_polarity", "p": p})

    def apply_mag_setpoint(self):
        self.cmd.emit({"kind": "mag_setpoint", "i_set_A": float(self.spn_setpoint.value())})

    def apply_mag_sweeprate(self):
        self.cmd.emit({"kind": "mag_sweeprate", "s_Amin": float(self.spn_sweeprate.value())})

    # ---------------- Worker callbacks ----------------

    @Slot(str)
    def set_status_text(self, s: str):
        self.lbl_left_status.setText(s)
        self.lbl_rec_status.setText(s)
        self.lbl_mag_status.setText(s)
        self.status_bar.showMessage(s)

    @Slot(bool)
    def on_rf_comm(self, ok: bool):
        self.led_rf.set_green() if ok else self.led_rf.set_red()

    @Slot(bool)
    def on_mag_comm(self, ok: bool):
        self.led_mag.set_green() if ok else self.led_mag.set_red()

    @Slot(bool)
    def on_recording_state(self, on: bool):
        if on:
            self.badge.setText("Recording")
            self.badge.setStyleSheet("padding:2px 8px;border:1px solid #333;border-radius:6px;background:#ffe08a;")
            self.btn_start.setEnabled(False)
            self.btn_stop.setEnabled(True)
            self.rows.clear()
            self.plot.clear()
        else:
            self.badge.setText("Stopped")
            self.badge.setStyleSheet("padding:2px 8px;border:1px solid #333;border-radius:6px;")
            self.btn_start.setEnabled(True)
            self.btn_stop.setEnabled(False)

    @Slot(str)
    def on_match_mode_state(self, mode: str):
        idx = self.cmb_match.findText(mode)
        if idx >= 0 and self.cmb_match.currentIndex() != idx:
            self.cmb_match.blockSignals(True)
            self.cmb_match.setCurrentIndex(idx)
            self.cmb_match.blockSignals(False)
            self.update_rf_mode_enables(mode)

    @Slot(bool)
    def on_auto_pc_state(self, enabled: bool):
        pass

    @Slot(object)
    def on_telem(self, telem: Dict[str, Any]):
        self.lbl_cycle.setText(fmt(telem.get("cycle_s", math.nan), 2))

        # Left live values
        self.val_vdc.setText(fmt(telem["Vdc_V"], 3))
        self.val_rfpeak.setText(fmt(telem["RFpeak_V"], 3))
        self.val_cl.setText(fmt(telem["CL_permil"], 0))
        self.val_ct.setText(fmt(telem["CT_permil"], 0))
        self.val_b.setText(fmt(telem["B_T"], 4))

        # RF readbacks
        self.rb_pfwd.setText(fmt(telem["P_fwd_W"], 2))
        self.rb_prefl.setText(fmt(telem["P_refl_W"], 2))
        self.rb_vdc.setText(fmt(telem["Vdc_V"], 3))
        self.rb_rfpeak.setText(fmt(telem["RFpeak_V"], 3))
        self.rb_cl.setText(fmt(telem["CL_permil"], 0))
        self.rb_ct.setText(fmt(telem["CT_permil"], 0))

        # Magnet live (right panel)
        self.lbl_r0.setText(fmt(telem["I0_A"], 3))
        self.lbl_r2.setText(fmt(telem["I2_A"], 3))
        self.lbl_b.setText(fmt(telem["B_T"], 4))

        # Record + plot only while recording
        if telem.get("recording", False):
            self.plot.append(telem["elapsed_s"], telem["Vdc_V"], telem["RFpeak_V"], telem["B_T"])
            self.rows.append(Row(
                t_epoch=telem["t_epoch"],
                elapsed_s=telem["elapsed_s"],

                Vdc_V=telem["Vdc_V"],
                RFpeak_V=telem["RFpeak_V"],
                CL_permil=telem["CL_permil"],
                CT_permil=telem["CT_permil"],
                P_fwd_W=telem["P_fwd_W"],
                P_refl_W=telem["P_refl_W"],

                I0_A=telem["I0_A"],
                I2_A=telem["I2_A"],
                B_T=telem["B_T"],
                event=telem["event"],
            ))
        elif telem["event"] and self.rows:
            # Sent after the last row, just before the recording stopped
            last = self.rows[-1]
            last.event = "; ".join(e for e in (last.event, telem["event"]) if e)

    # ---------------- CSV I/O ----------------

    def load_csv(self):
        path, _ = QFileDialog.getOpenFileName(self, "Load CSV", "", "CSV Files (*.csv)")
        if not path:
            return
        try:
            df = pd.read_csv(path)
            required = ["elapsed_s", "Vdc_V", "RFpeak_V", "CL_permil", "CT_permil", "P_fwd_W", "P_refl_W", "I0_A", "I2_A", "B_T"]
            for c in required:
                if c not in df.columns:
                    raise ValueError(f"Missing column: {c}")

            self.rows.clear()
            self.plot.clear()

            for _, r in df.iterrows():
                self.rows.append(Row(
                    t_epoch=float(r.get("t_epoch", math.nan)),
                    elapsed_s=float(r["elapsed_s"]),

                    Vdc_V=float(r["Vdc_V"]),
                    RFpeak_V=float(r["RFpeak_V"]),
                    CL_permil=float(r["CL_permil"]),
                    CT_permil=float(r["CT_permil"]),
                    P_fwd_W=float(r["P_fwd_W"]),
                    P_refl_W=float(r["P_refl_W"]),

                    I0_A=float(r["I0_A"]),
                    I2_A=float(r["I2_A"]),
                    B_T=float(r["B_T"]),
                    event=r["event"] if isinstance(r.get("event"), str) else "",
                ))

            for row in self.rows[-2000:]:
                self.plot.append(row.elapsed_s, row.Vdc_V, row.RFpeak_V, row.B_T)

            self.set_status_text(f"Loaded {len(self.rows)} rows from CSV.")
        except Exception as e:
            QMessageBox.critical(self, "Load error", str(e))

    def save_csv_as(self):
        if not self.rows:
            QMessageBox.information(self, "No data", "No data to save.")
            return
        path, _ = QFileDialog.getSaveFileName(self, "Save CSV As", "scan.csv", "CSV Files (*.csv)")
        if not path:
            return
        try:
            with open(path, "w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, fieldnames=list(asdict(self.rows[0]).keys()))
                writer.writeheader()
                for r in self.rows:
                    writer.writerow(asdict(r))
            self.set_status_text(f"Saved {len(self.rows)} rows to CSV.")
        except Exception as e:
            QMessageBox.critical(self, "Save error", str(e))


def main():
    app = QApplication(sys.argv)

    # Icône de l'application (Windows: utilise plutôt app.ico)
    app.setWindowIcon(QIcon("app.ico"))  # ou "icon_256.png"

    # Splash screen
    splash = QSplashScreen(QPixmap("splash_900x500.png"))
    splash.setWindowFlag(Qt.WindowStaysOnTopHint, True)
    splash.show()
    app.processEvents()

    # Import ici si tu veux accélérer l'affichage du splash
    w = MainWindow()
    w.show()

    splash.finish(w)
    sys.exit(app.exec())


if __name__ == "__main__":
    main()

# pyinstaller --noconsole --onedir --name PlasmaControlUB --icon app.ico main.py