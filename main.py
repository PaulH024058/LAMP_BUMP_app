import sys
import time
import math
import csv
from dataclasses import dataclass, asdict
from typing import Optional, List, Dict, Any

import pandas as pd

from PySide6.QtCore import Qt, QThread, Signal, Slot
from PySide6.QtWidgets import (
    QApplication, QMainWindow, QWidget, QSplitter, QScrollArea, QFrame,
    QVBoxLayout, QHBoxLayout, QGroupBox, QLabel, QPushButton, QComboBox,
    QCheckBox, QFileDialog, QMessageBox, QStatusBar, QGridLayout,
    QDoubleSpinBox, QSpinBox
)

# Serial
import serial
import serial.tools.list_ports

# Matplotlib (Qt)
from matplotlib.backends.backend_qtagg import FigureCanvasQTAgg as FigureCanvas
from matplotlib.backends.backend_qtagg import NavigationToolbar2QT as NavigationToolbar
from matplotlib.figure import Figure

# On-mouse measurement readout
import mplcursors


# --------------------------
# Utilities
# --------------------------

def list_com_ports() -> List[str]:
    ports = [p.device for p in serial.tools.list_ports.comports()]
    return ports if ports else ["COM1", "COM2", "COM3", "COM4"]

def safe_float(x, default=math.nan):
    try:
        return float(x)
    except Exception:
        return default

def hex_cmd(*hex_bytes: str) -> bytes:
    return bytes(int(b, 16) for b in hex_bytes)


# --------------------------
# Data row model (units updated)
# --------------------------

@dataclass
class Row:
    t_epoch: float
    elapsed_s: float
    B_T: float
    Vdc_V: float
    RFpeak_V: float
    CL_permil: float
    CT_permil: float
    P_fwd_W: float
    P_refl_W: float


# --------------------------
# LED widget
# --------------------------

class Led(QLabel):
    def __init__(self, diameter: int = 14, parent=None):
        super().__init__(parent)
        self._diameter = diameter
        self.setFixedSize(diameter, diameter)
        self.set_red()

    def set_red(self):
        self.setStyleSheet(
            f"background-color: #d33; border: 1px solid #222; border-radius: {self._diameter//2}px;"
        )

    def set_green(self):
        self.setStyleSheet(
            f"background-color: #3c3; border: 1px solid #222; border-radius: {self._diameter//2}px;"
        )


# --------------------------
# Device backends
# --------------------------

class LampMagnetController:
    """LAMP magnet controller (translated behavior)."""
    def __init__(self, port: str, baud: int = 9600, timeout: float = 0.05):
        self.port = port
        self.baud = baud
        self.timeout = timeout
        self.ser: Optional[serial.Serial] = None
        self.terminator = b"\r"

    def open(self):
        self.ser = serial.Serial(
            port=self.port, baudrate=self.baud, timeout=self.timeout,
            stopbits=serial.STOPBITS_TWO
        )
        self.writeline("C3")
        _ = self.readline()

    def writeline(self, s: str):
        if self.ser:
            self.ser.write(s.encode("ascii") + self.terminator)

    def readline(self) -> str:
        if not self.ser:
            return ""
        return self.ser.readline().decode(errors="ignore").strip()

    def configure(self):
        self.writeline("S5"); _ = self.readline()
        self.writeline("I92.750"); _ = self.readline()
        self.writeline("P2"); _ = self.readline()

    def start_ramp(self):
        self.writeline("A1"); _ = self.readline()

    def goto_zero(self):
        self.writeline("S30"); _ = self.readline()
        self.writeline("A2"); _ = self.readline()

    def read_current(self) -> float:
        self.writeline("R0")
        resp = self.readline()
        if len(resp) >= 2:
            return safe_float(resp[1:])
        return math.nan

    def read_B_T(self) -> float:
        return self.read_current() * 0.032458

    def close(self):
        try:
            if self.ser:
                self.ser.close()
        finally:
            self.ser = None


class BumpMagnetController:
    """Placeholder for BUMP magnet. Replace with your code later."""
    def __init__(self, port: str, baud: int = 9600, timeout: float = 0.05):
        self.port = port
        self.baud = baud
        self.timeout = timeout
        self.ser: Optional[serial.Serial] = None

    def open(self):
        self.ser = serial.Serial(port=self.port, baudrate=self.baud, timeout=self.timeout)

    def configure(self):
        pass

    def start_ramp(self):
        pass

    def goto_zero(self):
        pass

    def read_B_T(self) -> float:
        return math.nan

    def close(self):
        try:
            if self.ser:
                self.ser.close()
        finally:
            self.ser = None


class RFGenerator1356:
    """
    13.56 MHz generator read + control wrapper.

    ✅ Reads implemented from your MATLAB:
      - DC bias  : 00 D2 00 00 D2
      - CT       : 01 D5 00 00 D4
      - CL       : 01 D6 00 00 D7
      - RFpeak   : 00 D9 00 00 D9

    ⚠️ Control commands (ON/OFF, Power, Match mode, Setpoints) are protocol-dependent.
    Fill in the CMD_* bytes below once you provide the generator write protocol.
    """
    def __init__(self, port: str, baud: int = 9600, timeout: float = 0.05):
        self.port = port
        self.baud = baud
        self.timeout = timeout
        self.ser: Optional[serial.Serial] = None

        # ---- TODO: fill these when you share protocol ----
        self.CMD_RF_ON  = None   # bytes
        self.CMD_RF_OFF = None   # bytes

        # Example for “set power”: may need payload encoding -> implement in set_power_w()
        # self.CMD_SET_POWER_BASE = None

        # Matching modes could map to different commands:
        self.CMD_MATCH_MANUAL = None
        self.CMD_MATCH_AUTO = None
        self.CMD_MATCH_AUTO_COMPUTER = None

        # CL/CT setpoints: implement encoding in set_target_cl_ct()
        # -----------------------------------------------

    def open(self):
        self.ser = serial.Serial(port=self.port, baudrate=self.baud, timeout=self.timeout)

    def close(self):
        try:
            if self.ser:
                self.ser.close()
        finally:
            self.ser = None

    def _write(self, payload: bytes):
        if not self.ser:
            return
        self.ser.write(payload)

    def _query_u16(self, cmd: bytes, read_n: int = 5) -> float:
        if not self.ser:
            return math.nan
        self.ser.reset_input_buffer()
        self.ser.write(cmd)
        resp = self.ser.read(read_n)
        if len(resp) < 4:
            resp += self.ser.read_all()
        if len(resp) >= 4:
            return (resp[2] << 8) | resp[3]
        return math.nan

    # ---- Reads (your known working ones) ----
    def read_vdc_V(self) -> float:
        return self._query_u16(hex_cmd('00', 'D2', '00', '00', 'D2'))

    def read_ct_permil(self) -> float:
        return self._query_u16(hex_cmd('01', 'D5', '00', '00', 'D4'))

    def read_cl_permil(self) -> float:
        return self._query_u16(hex_cmd('01', 'D6', '00', '00', 'D7'))

    def read_rfpeak_V(self) -> float:
        return self._query_u16(hex_cmd('00', 'D9', '00', '00', 'D9'))

    # ---- OPTIONAL reads you asked for (need protocol/registers) ----
    def read_forward_power_W(self) -> float:
        # TODO: replace with correct query when you provide it
        return math.nan

    def read_reflected_power_W(self) -> float:
        # TODO: replace with correct query when you provide it
        return math.nan

    # ---- Controls (placeholders until protocol is provided) ----
    def rf_on(self):
        if self.CMD_RF_ON:
            self._write(self.CMD_RF_ON)

    def rf_off(self):
        if self.CMD_RF_OFF:
            self._write(self.CMD_RF_OFF)

    def set_power_w(self, power_w: int):
        # TODO: encode/set power command based on your protocol
        # Example idea:
        # payload = build_command(register=..., value=power_w)
        # self._write(payload)
        _ = power_w

    def set_matching_mode(self, mode: str):
        if mode == "Manual" and self.CMD_MATCH_MANUAL:
            self._write(self.CMD_MATCH_MANUAL)
        elif mode == "Automatic" and self.CMD_MATCH_AUTO:
            self._write(self.CMD_MATCH_AUTO)
        elif mode == "Automatic (Computer)" and self.CMD_MATCH_AUTO_COMPUTER:
            self._write(self.CMD_MATCH_AUTO_COMPUTER)

    def set_target_cl_ct(self, cl_target_permil: float, ct_target_permil: float):
        # TODO: encode and write CL/CT target based on your protocol
        _ = cl_target_permil
        _ = ct_target_permil


# --------------------------
# Worker thread
# --------------------------

class RecorderWorker(QThread):
    new_row = Signal(object)            # Row
    status = Signal(str)
    finished_clean = Signal()

    rf_connection = Signal(bool)
    magnet_connection = Signal(bool)
    rf_comm_ok = Signal(bool)
    magnet_comm_ok = Signal(bool)

    # control feedback (optional)
    rf_control_status = Signal(str)

    def __init__(
        self,
        generator_enabled: bool,
        rf_port: Optional[str],
        magnet_mode: str,      # "None" | "LAMP" | "BUMP"
        magnet_port: Optional[str],
        sample_period_s: float = 0.2
    ):
        super().__init__()
        self.generator_enabled = generator_enabled
        self.rf_port = rf_port
        self.magnet_mode = magnet_mode
        self.magnet_port = magnet_port
        self.sample_period_s = sample_period_s

        self._running = True
        self.rf: Optional[RFGenerator1356] = None
        self.magnet = None
        self._t0 = None

        self._rf_last_ok = None
        self._mag_last_ok = None
        self._comm_grace_s = 2.0

        # GUI -> worker command mailbox (simple, thread-safe enough for small payloads)
        self._pending_cmd: Optional[Dict[str, Any]] = None

    def stop(self):
        self._running = False

    @Slot(object)
    def queue_command(self, cmd: Dict[str, Any]):
        # last-command-wins behavior
        self._pending_cmd = cmd

    def _apply_pending_command(self):
        if not self._pending_cmd or not self.rf:
            self._pending_cmd = None
            return
        cmd = self._pending_cmd
        self._pending_cmd = None

        try:
            kind = cmd.get("kind")
            if kind == "rf_on":
                self.rf.rf_on()
                self.rf_control_status.emit("RF ON command sent")
            elif kind == "rf_off":
                self.rf.rf_off()
                self.rf_control_status.emit("RF OFF command sent")
            elif kind == "set_power":
                self.rf.set_power_w(int(cmd["power_w"]))
                self.rf_control_status.emit(f"Power set command sent: {cmd['power_w']} W")
            elif kind == "set_match_mode":
                self.rf.set_matching_mode(str(cmd["mode"]))
                self.rf_control_status.emit(f"Match mode set command sent: {cmd['mode']}")
            elif kind == "set_targets":
                self.rf.set_target_cl_ct(float(cmd["cl"]), float(cmd["ct"]))
                self.rf_control_status.emit(f"Targets set command sent: CL={cmd['cl']} ‰, CT={cmd['ct']} ‰")
        except Exception as e:
            self.rf_control_status.emit(f"RF control error: {e}")

    def _open_devices(self):
        # Magnet
        self.magnet = None
        mag_opened = False
        if self.magnet_mode == "LAMP" and self.magnet_port:
            self.magnet = LampMagnetController(self.magnet_port)
            self.magnet.open()
            self.magnet.configure()
            self.magnet.start_ramp()
            mag_opened = True
            self.status.emit(f"Connected LAMP magnet on {self.magnet_port}")
        elif self.magnet_mode == "BUMP" and self.magnet_port:
            self.magnet = BumpMagnetController(self.magnet_port)
            self.magnet.open()
            self.magnet.configure()
            self.magnet.start_ramp()
            mag_opened = True
            self.status.emit(f"Connected BUMP magnet on {self.magnet_port}")
        else:
            self.status.emit("Magnet: None")

        self.magnet_connection.emit(mag_opened)
        self.magnet_comm_ok.emit(False)
        self._mag_last_ok = None

        # RF
        self.rf = None
        rf_opened = False
        if self.generator_enabled and self.rf_port:
            self.rf = RFGenerator1356(self.rf_port)
            self.rf.open()
            rf_opened = True
            self.status.emit(f"Connected RF generator on {self.rf_port}")
        else:
            self.status.emit("RF generator: Off")

        self.rf_connection.emit(rf_opened)
        self.rf_comm_ok.emit(False)
        self._rf_last_ok = None

    def _close_devices(self):
        try:
            if self.rf:
                self.rf.close()
        except Exception:
            pass
        self.rf = None

        try:
            if self.magnet:
                try:
                    self.magnet.goto_zero()
                except Exception:
                    pass
                self.magnet.close()
        except Exception:
            pass
        self.magnet = None

        self.rf_connection.emit(False)
        self.magnet_connection.emit(False)
        self.rf_comm_ok.emit(False)
        self.magnet_comm_ok.emit(False)

    def _update_comm_health(self):
        now = time.time()
        rf_ok = self._rf_last_ok is not None and (now - self._rf_last_ok) <= self._comm_grace_s
        mag_ok = self._mag_last_ok is not None and (now - self._mag_last_ok) <= self._comm_grace_s
        self.rf_comm_ok.emit(rf_ok)
        self.magnet_comm_ok.emit(mag_ok)

    def run(self):
        self._t0 = time.time()
        try:
            self._open_devices()
        except Exception as e:
            self.status.emit(f"Device open error: {e}")
            self.rf_connection.emit(False)
            self.magnet_connection.emit(False)

        self.status.emit("Recording started")

        last = time.time()
        while self._running:
            # apply any queued RF control commands
            self._apply_pending_command()

            t = time.time()
            elapsed = t - self._t0

            dt = t - last
            if dt < self.sample_period_s:
                time.sleep(max(0.0, self.sample_period_s - dt))
                t = time.time()
                elapsed = t - self._t0
            last = t

            # Magnet
            try:
                if self.magnet:
                    B_T = self.magnet.read_B_T()
                    if not math.isnan(B_T):
                        self._mag_last_ok = time.time()
                else:
                    B_T = math.nan
            except Exception:
                B_T = math.nan

            # RF reads
            Vdc = RFpeak = CL = CT = math.nan
            Pfwd = Prefl = math.nan
            try:
                if self.rf:
                    Vdc = self.rf.read_vdc_V()
                    CT = self.rf.read_ct_permil()
                    CL = self.rf.read_cl_permil()
                    RFpeak = self.rf.read_rfpeak_V()

                    # optional (will be NaN until you provide protocol)
                    Pfwd = self.rf.read_forward_power_W()
                    Prefl = self.rf.read_reflected_power_W()

                    if any(not math.isnan(v) for v in (Vdc, CT, CL, RFpeak)):
                        self._rf_last_ok = time.time()
            except Exception:
                Vdc = RFpeak = CL = CT = Pfwd = Prefl = math.nan

            self._update_comm_health()

            row = Row(
                t_epoch=t,
                elapsed_s=elapsed,
                B_T=B_T,
                Vdc_V=Vdc,
                RFpeak_V=RFpeak,
                CL_permil=CL,
                CT_permil=CT,
                P_fwd_W=Pfwd,
                P_refl_W=Prefl,
            )
            self.new_row.emit(row)

        self._close_devices()
        self.status.emit("Recording stopped")
        self.finished_clean.emit()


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
        self._cursor.connect(
            "add",
            lambda sel: sel.annotation.set_text(f"t={sel.target[0]:.2f} s\ny={sel.target[1]:.3f}")
        )

        self.fig.tight_layout()

        self.x, self.vdc, self.rfpeak, self.b = [], [], [], []

    def clear(self):
        self.x, self.vdc, self.rfpeak, self.b = [], [], [], []
        self.line_vdc.set_data([], [])
        self.line_rfpeak.set_data([], [])
        self.line_b.set_data([], [])
        self.canvas.draw_idle()

    def append(self, row: Row, max_points: int = 2000):
        self.x.append(row.elapsed_s)
        self.vdc.append(row.Vdc_V)
        self.rfpeak.append(row.RFpeak_V)
        self.b.append(row.B_T)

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

    def set_from_dataframe(self, df: pd.DataFrame):
        self.x = df["elapsed_s"].tolist()
        self.vdc = df["Vdc_V"].tolist()
        self.rfpeak = df["RFpeak_V"].tolist()
        self.b = df["B_T"].tolist()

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
    rf_command = Signal(object)  # dict, forwarded to worker.queue_command

    def __init__(self):
        super().__init__()
        self.setWindowTitle("LAMP/BUMP Acquisition")
        self.resize(1350, 780)

        self.rows: List[Row] = []
        self.worker: Optional[RecorderWorker] = None

        # Status bar
        self.status_bar = QStatusBar()
        self.setStatusBar(self.status_bar)
        self._recording_badge = QLabel("Stopped")
        self._recording_badge.setStyleSheet("padding: 2px 8px; border: 1px solid #333; border-radius: 6px;")
        self.status_bar.addPermanentWidget(self._recording_badge)
        self.status_bar.showMessage("Ready.")

        splitter = QSplitter(Qt.Horizontal)
        splitter.setHandleWidth(8)

        # Left panel in scroll area
        left_container = QWidget()
        left_layout = QVBoxLayout(left_container)

        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.StyledPanel)
        scroll.setWidget(left_container)

        # RF group (status)
        rf_group = QGroupBox("RF Generator (13.56 MHz)")
        rf_layout = QVBoxLayout(rf_group)

        rf_header = QHBoxLayout()
        rf_header.addWidget(QLabel("Device status:"))
        self.led_rf = Led()
        rf_header.addWidget(self.led_rf)
        rf_header.addStretch(1)

        self.chk_rf_enabled = QCheckBox("Enable RF measurements")
        self.chk_rf_enabled.setChecked(True)

        rf_port_row = QHBoxLayout()
        rf_port_row.addWidget(QLabel("COM Port:"))
        self.cmb_rf_port = QComboBox()
        self.cmb_rf_port.addItems(list_com_ports())
        rf_port_row.addWidget(self.cmb_rf_port)

        rf_layout.addLayout(rf_header)
        rf_layout.addWidget(self.chk_rf_enabled)
        rf_layout.addLayout(rf_port_row)

        # Magnet group (status)
        mag_group = QGroupBox("Magnet")
        mag_layout = QVBoxLayout(mag_group)

        mag_header = QHBoxLayout()
        mag_header.addWidget(QLabel("Device status:"))
        self.led_mag = Led()
        mag_header.addWidget(self.led_mag)
        mag_header.addStretch(1)

        mag_mode_row = QHBoxLayout()
        mag_mode_row.addWidget(QLabel("Mode:"))
        self.cmb_magnet_mode = QComboBox()
        self.cmb_magnet_mode.addItems(["None", "LAMP", "BUMP"])
        mag_mode_row.addWidget(self.cmb_magnet_mode)

        mag_port_row = QHBoxLayout()
        mag_port_row.addWidget(QLabel("COM Port:"))
        self.cmb_magnet_port = QComboBox()
        self.cmb_magnet_port.addItems(list_com_ports())
        mag_port_row.addWidget(self.cmb_magnet_port)

        mag_layout.addLayout(mag_header)
        mag_layout.addLayout(mag_mode_row)
        mag_layout.addLayout(mag_port_row)

        # Controls
        ctrl_group = QGroupBox("Recording")
        ctrl_layout = QVBoxLayout(ctrl_group)

        btn_row1 = QHBoxLayout()
        self.btn_start = QPushButton("Start")
        self.btn_stop = QPushButton("Stop")
        self.btn_stop.setEnabled(False)
        btn_row1.addWidget(self.btn_start)
        btn_row1.addWidget(self.btn_stop)

        btn_row2 = QHBoxLayout()
        self.btn_load = QPushButton("Load CSV")
        self.btn_save = QPushButton("Save CSV As…")
        btn_row2.addWidget(self.btn_load)
        btn_row2.addWidget(self.btn_save)

        self.lbl_panel_status = QLabel("Ready.")
        self.lbl_panel_status.setWordWrap(True)

        ctrl_layout.addLayout(btn_row1)
        ctrl_layout.addLayout(btn_row2)
        ctrl_layout.addWidget(self.lbl_panel_status)

        # RF Control panel (new)
        rfctrl_group = QGroupBox("RF Control")
        rfctrl_layout = QVBoxLayout(rfctrl_group)

        rfctrl_buttons = QHBoxLayout()
        self.btn_rf_on = QPushButton("RF ON")
        self.btn_rf_off = QPushButton("RF OFF")
        rfctrl_buttons.addWidget(self.btn_rf_on)
        rfctrl_buttons.addWidget(self.btn_rf_off)

        power_row = QHBoxLayout()
        power_row.addWidget(QLabel("Power set [W]:"))
        self.spn_power = QSpinBox()
        self.spn_power.setRange(0, 5000)
        self.spn_power.setValue(20)
        power_row.addWidget(self.spn_power)
        self.btn_set_power = QPushButton("Apply")
        power_row.addWidget(self.btn_set_power)

        match_row = QHBoxLayout()
        match_row.addWidget(QLabel("Matching mode:"))
        self.cmb_match = QComboBox()
        self.cmb_match.addItems(["Manual", "Automatic", "Automatic (Computer)"])
        match_row.addWidget(self.cmb_match)
        self.btn_set_match = QPushButton("Apply")
        match_row.addWidget(self.btn_set_match)

        targets = QGridLayout()
        targets.addWidget(QLabel("CL target [‰]:"), 0, 0)
        self.spn_cl_target = QDoubleSpinBox()
        self.spn_cl_target.setRange(-10000, 10000)
        self.spn_cl_target.setDecimals(1)
        self.spn_cl_target.setValue(0.0)
        targets.addWidget(self.spn_cl_target, 0, 1)

        targets.addWidget(QLabel("CT target [‰]:"), 1, 0)
        self.spn_ct_target = QDoubleSpinBox()
        self.spn_ct_target.setRange(-10000, 10000)
        self.spn_ct_target.setDecimals(1)
        self.spn_ct_target.setValue(0.0)
        targets.addWidget(self.spn_ct_target, 1, 1)

        self.btn_set_targets = QPushButton("Set targets")
        targets.addWidget(self.btn_set_targets, 2, 0, 1, 2)

        # RF readbacks (in RF control box)
        rf_readbacks = QGridLayout()
        self.rb_pfwd = QLabel("—")
        self.rb_prefl = QLabel("—")
        self.rb_vdc = QLabel("—")
        self.rb_cl = QLabel("—")
        self.rb_ct = QLabel("—")

        rf_readbacks.addWidget(QLabel("Power [W]:"), 0, 0)
        rf_readbacks.addWidget(self.rb_pfwd, 0, 1)
        rf_readbacks.addWidget(QLabel("Refl. power [W]:"), 1, 0)
        rf_readbacks.addWidget(self.rb_prefl, 1, 1)
        rf_readbacks.addWidget(QLabel("DC bias [V]:"), 2, 0)
        rf_readbacks.addWidget(self.rb_vdc, 2, 1)
        rf_readbacks.addWidget(QLabel("CL [‰]:"), 3, 0)
        rf_readbacks.addWidget(self.rb_cl, 3, 1)
        rf_readbacks.addWidget(QLabel("CT [‰]:"), 4, 0)
        rf_readbacks.addWidget(self.rb_ct, 4, 1)

        self.lbl_rfctrl_status = QLabel("")
        self.lbl_rfctrl_status.setWordWrap(True)

        rfctrl_layout.addLayout(rfctrl_buttons)
        rfctrl_layout.addLayout(power_row)
        rfctrl_layout.addLayout(match_row)
        rfctrl_layout.addLayout(targets)
        rfctrl_layout.addSpacing(6)
        rfctrl_layout.addLayout(rf_readbacks)
        rfctrl_layout.addWidget(self.lbl_rfctrl_status)

        # Live values display (bottom)
        live_group = QGroupBox("Live values")
        live_grid = QGridLayout(live_group)

        self.val_vdc = QLabel("—")
        self.val_rfpeak = QLabel("—")
        self.val_b = QLabel("—")
        self.val_cl = QLabel("—")
        self.val_ct = QLabel("—")

        live_grid.addWidget(QLabel("Vdc [V]:"), 0, 0)
        live_grid.addWidget(self.val_vdc, 0, 1)
        live_grid.addWidget(QLabel("RFpeak [V]:"), 1, 0)
        live_grid.addWidget(self.val_rfpeak, 1, 1)
        live_grid.addWidget(QLabel("CL [‰]:"), 2, 0)
        live_grid.addWidget(self.val_cl, 2, 1)
        live_grid.addWidget(QLabel("CT [‰]:"), 3, 0)
        live_grid.addWidget(self.val_ct, 3, 1)
        live_grid.addWidget(QLabel("B [T]:"), 4, 0)
        live_grid.addWidget(self.val_b, 4, 1)

        # Assemble left panel
        left_layout.addWidget(rf_group)
        left_layout.addWidget(mag_group)
        left_layout.addWidget(ctrl_group)
        left_layout.addWidget(rfctrl_group)
        left_layout.addWidget(live_group)
        left_layout.addStretch(1)

        # Right: plot
        self.plot = LivePlot()

        splitter.addWidget(scroll)
        splitter.addWidget(self.plot)
        splitter.setStretchFactor(0, 0)
        splitter.setStretchFactor(1, 1)
        splitter.setSizes([420, 930])
        self.setCentralWidget(splitter)

        # Wiring
        self.cmb_magnet_mode.currentTextChanged.connect(self._update_magnet_controls)
        self.chk_rf_enabled.stateChanged.connect(self._update_rf_controls)

        self.btn_start.clicked.connect(self.start_recording)
        self.btn_stop.clicked.connect(self.stop_recording)
        self.btn_load.clicked.connect(self.load_csv)
        self.btn_save.clicked.connect(self.save_csv_as)

        # RF control wiring
        self.btn_rf_on.clicked.connect(lambda: self._send_rf_cmd({"kind": "rf_on"}))
        self.btn_rf_off.clicked.connect(lambda: self._send_rf_cmd({"kind": "rf_off"}))
        self.btn_set_power.clicked.connect(self._on_set_power)
        self.btn_set_match.clicked.connect(self._on_set_match_mode)
        self.btn_set_targets.clicked.connect(self._on_set_targets)
        self.cmb_match.currentTextChanged.connect(self._update_target_enable)

        self._update_magnet_controls(self.cmb_magnet_mode.currentText())
        self._update_rf_controls()
        self._update_target_enable(self.cmb_match.currentText())
        self._set_recording_ui(False)

        self.led_rf.set_red()
        self.led_mag.set_red()

    def _set_recording_ui(self, recording: bool):
        if recording:
            self._recording_badge.setText("Recording")
            self._recording_badge.setStyleSheet(
                "padding: 2px 8px; border: 1px solid #333; border-radius: 6px; background: #ffe08a;"
            )
        else:
            self._recording_badge.setText("Stopped")
            self._recording_badge.setStyleSheet(
                "padding: 2px 8px; border: 1px solid #333; border-radius: 6px;"
            )

    def set_status(self, s: str):
        self.lbl_panel_status.setText(s)
        self.status_bar.showMessage(s)

    @Slot()
    def _update_rf_controls(self):
        enabled = self.chk_rf_enabled.isChecked()
        self.cmb_rf_port.setEnabled(enabled)
        # also disable RF control panel buttons when RF measurement is disabled
        for w in [self.btn_rf_on, self.btn_rf_off, self.spn_power, self.btn_set_power,
                  self.cmb_match, self.btn_set_match, self.spn_cl_target, self.spn_ct_target,
                  self.btn_set_targets]:
            w.setEnabled(enabled)
        if not enabled:
            self.led_rf.set_red()

    @Slot(str)
    def _update_magnet_controls(self, mode: str):
        use_port = mode in ("LAMP", "BUMP")
        self.cmb_magnet_port.setEnabled(use_port)
        if mode == "None":
            self.led_mag.set_red()

    @Slot(str)
    def _update_target_enable(self, mode: str):
        # “set CL/CT if neither the mode is manual”
        enabled = (mode != "Manual")
        self.spn_cl_target.setEnabled(enabled and self.chk_rf_enabled.isChecked())
        self.spn_ct_target.setEnabled(enabled and self.chk_rf_enabled.isChecked())
        self.btn_set_targets.setEnabled(enabled and self.chk_rf_enabled.isChecked())

    # LED logic: green only if comm ok
    @Slot(bool)
    def on_rf_comm(self, ok: bool):
        if self.chk_rf_enabled.isChecked():
            self.led_rf.set_green() if ok else self.led_rf.set_red()

    @Slot(bool)
    def on_mag_comm(self, ok: bool):
        if self.cmb_magnet_mode.currentText() != "None":
            self.led_mag.set_green() if ok else self.led_mag.set_red()

    @Slot(bool)
    def on_rf_connection(self, opened: bool):
        if not opened:
            self.led_rf.set_red()

    @Slot(bool)
    def on_mag_connection(self, opened: bool):
        if not opened:
            self.led_mag.set_red()

    def _send_rf_cmd(self, cmd: Dict[str, Any]):
        # Only send if worker is running and RF is enabled
        if not (self.worker and self.worker.isRunning()):
            self.lbl_rfctrl_status.setText("RF control: start recording first (so the port is open).")
            return
        self.rf_command.emit(cmd)

    def _on_set_power(self):
        self._send_rf_cmd({"kind": "set_power", "power_w": int(self.spn_power.value())})

    def _on_set_match_mode(self):
        self._send_rf_cmd({"kind": "set_match_mode", "mode": self.cmb_match.currentText()})

    def _on_set_targets(self):
        self._send_rf_cmd({
            "kind": "set_targets",
            "cl": float(self.spn_cl_target.value()),
            "ct": float(self.spn_ct_target.value()),
        })

    @Slot()
    def start_recording(self):
        if self.worker and self.worker.isRunning():
            return

        self.rows.clear()
        self.plot.clear()
        self._set_live_values(None)

        rf_enabled = self.chk_rf_enabled.isChecked()
        rf_port = self.cmb_rf_port.currentText() if rf_enabled else None

        mag_mode = self.cmb_magnet_mode.currentText()
        mag_port = self.cmb_magnet_port.currentText() if mag_mode in ("LAMP", "BUMP") else None

        self.worker = RecorderWorker(
            generator_enabled=rf_enabled,
            rf_port=rf_port,
            magnet_mode=mag_mode,
            magnet_port=mag_port,
            sample_period_s=0.2
        )

        self.worker.new_row.connect(self.on_new_row)
        self.worker.status.connect(self.set_status)
        self.worker.finished_clean.connect(self.on_worker_finished)

        self.worker.rf_connection.connect(self.on_rf_connection)
        self.worker.magnet_connection.connect(self.on_mag_connection)
        self.worker.rf_comm_ok.connect(self.on_rf_comm)
        self.worker.magnet_comm_ok.connect(self.on_mag_comm)

        self.worker.rf_control_status.connect(self.lbl_rfctrl_status.setText)

        # connect GUI rf_command -> worker.queue_command (queued connection)
        self.rf_command.connect(self.worker.queue_command)

        self.btn_start.setEnabled(False)
        self.btn_stop.setEnabled(True)
        self._set_recording_ui(True)
        self.set_status("Starting...")
        self.worker.start()

    @Slot()
    def stop_recording(self):
        if self.worker and self.worker.isRunning():
            self.set_status("Stopping...")
            self.worker.stop()
            self.btn_stop.setEnabled(False)

    @Slot()
    def on_worker_finished(self):
        self.btn_start.setEnabled(True)
        self.btn_stop.setEnabled(False)
        self._set_recording_ui(False)

    def _set_live_values(self, row: Optional[Row]):
        def fmt(v, digits=3):
            if v is None or (isinstance(v, float) and math.isnan(v)):
                return "—"
            return f"{v:.{digits}f}"

        if row is None:
            self.val_vdc.setText("—")
            self.val_rfpeak.setText("—")
            self.val_cl.setText("—")
            self.val_ct.setText("—")
            self.val_b.setText("—")

            self.rb_pfwd.setText("—")
            self.rb_prefl.setText("—")
            self.rb_vdc.setText("—")
            self.rb_cl.setText("—")
            self.rb_ct.setText("—")
        else:
            self.val_vdc.setText(fmt(row.Vdc_V, 3))
            self.val_rfpeak.setText(fmt(row.RFpeak_V, 3))
            self.val_cl.setText(fmt(row.CL_permil, 1))
            self.val_ct.setText(fmt(row.CT_permil, 1))
            self.val_b.setText(fmt(row.B_T, 4))

            self.rb_pfwd.setText(fmt(row.P_fwd_W, 2))
            self.rb_prefl.setText(fmt(row.P_refl_W, 2))
            self.rb_vdc.setText(fmt(row.Vdc_V, 3))
            self.rb_cl.setText(fmt(row.CL_permil, 1))
            self.rb_ct.setText(fmt(row.CT_permil, 1))

    @Slot(object)
    def on_new_row(self, row: Row):
        self.rows.append(row)
        self.plot.append(row)
        self._set_live_values(row)

    @Slot()
    def load_csv(self):
        path, _ = QFileDialog.getOpenFileName(self, "Load CSV", "", "CSV Files (*.csv)")
        if not path:
            return
        try:
            df = pd.read_csv(path)
            required = ["elapsed_s", "B_T", "Vdc_V", "RFpeak_V", "CL_permil", "CT_permil", "P_fwd_W", "P_refl_W"]
            for c in required:
                if c not in df.columns:
                    raise ValueError(f"Missing column: {c}")

            self.rows = [Row(
                t_epoch=float(r.get("t_epoch", math.nan)) if "t_epoch" in df.columns else math.nan,
                elapsed_s=float(r["elapsed_s"]),
                B_T=float(r["B_T"]),
                Vdc_V=float(r["Vdc_V"]),
                RFpeak_V=float(r["RFpeak_V"]),
                CL_permil=float(r["CL_permil"]),
                CT_permil=float(r["CT_permil"]),
                P_fwd_W=float(r["P_fwd_W"]),
                P_refl_W=float(r["P_refl_W"]),
            ) for _, r in df.iterrows()]

            self.plot.set_from_dataframe(df)
            self._set_live_values(self.rows[-1] if self.rows else None)
            self.set_status(f"Loaded {len(df)} rows from CSV.")
        except Exception as e:
            QMessageBox.critical(self, "Load error", str(e))

    @Slot()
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
            self.set_status(f"Saved {len(self.rows)} rows to CSV.")
        except Exception as e:
            QMessageBox.critical(self, "Save error", str(e))


def main():
    app = QApplication(sys.argv)
    w = MainWindow()
    w.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
