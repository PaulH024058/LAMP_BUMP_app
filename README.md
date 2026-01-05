# Plasma–Magnet Control & Acquisition GUI

© 2026 Paul Hiret
Licensed under Creative Commons Attribution–NonCommercial 4.0 International (CC BY-NC 4.0)

## Overview

This application is a standalone graphical control and acquisition software designed for plasma experiments in magnetic fields.

It provides:

Control and monitoring of a 13.56 MHz RF generator and matching network

Control and monitoring of a superconducting magnet power supply (LAMP – Oxford IPS120-10)

Optional magnetic field measurement using BUMP (Arduino-based Hall/current probe)

Real-time plotting, data logging, and CSV export

A safe, software-enforced workflow adapted to laboratory constraints

The application is written in Python (PySide6) and can be compiled into a single executable using PyInstaller.

## Features
RF Generator (13.56 MHz)

Connect / disconnect via serial (RS-232)

RF ON / OFF

Power control

Matching modes:

Manual

Automatic (generator)

Automatic (computer-controlled optimization)

Live readout:

DC bias [V]

RF peak voltage [V]

Forward / reflected power [W]

CL / CT [‰]

Magnet Control
LAMP (Oxford IPS120-10)

Full remote control via RS-232

Control modes:

Local & Locked

Remote & Locked

Local & Unlocked

Remote & Unlocked

Setpoint current control

Sweep-rate control with quench-protection logic

Polarity control

Activity control:

Hold

Goto setpoint

Goto zero

Live readback:

R0: demand/output current [A]

R2: measured magnet current [A]

Magnetic field B [T]

Magnetic field conversion:

B [T] = R0 [A] × 0.032458

BUMP (Arduino-based, optional)

Read-only magnetic field measurement

Uses Arduino Uno + StandardFirmata

Analog input A0

Calibration:

Icoil = (V_A0 − 2.462) / 0.06365
B = Icoil × 0.0189 + 0.0037

Safety Logic (Important)

The application enforces software-level safety rules:

Magnet Sweep Rate (LAMP)

Units: A/min

Maximum allowed:

≤ 25 A/min normally

≤ 20 A/min when |R2| > 10 A

Any user-requested value exceeding limits is automatically clamped

This reduces the risk of magnet quench

Note: This software does not replace hardware interlocks or cryogenic safety systems.

User Interface Layout

Left panel:

RF generator control

RF matching

Recording control

Live RF values

Center panel:

Real-time plot

Left axis: Vdc [V], RFpeak [V]

Right axis: B [T]

Right panel:

Magnet control (LAMP / BUMP)

Control mode, polarity, setpoint, sweep rate

Activity buttons

Live magnet readbacks

Includes:

Interactive plot toolbar

Mouse hover measurements

Status bar with recording state

Green/red connection indicators

Data Recording & Export

When recording is active, the following are logged:

Timestamp & elapsed time

RF:

DC bias [V]

RF peak voltage [V]

Forward / reflected power [W]

CL / CT [‰]

Magnet:

R0 current [A]

R2 current [A]

Magnetic field B [T]

Data can be:

Saved to CSV

Reloaded into the application

Used directly for analysis (Python, MATLAB, Origin, etc.)

Installation (Development)
Requirements
pip install pyside6 matplotlib pyserial pandas mplcursors pyfirmata pillow

Arduino (for BUMP)

Open Arduino IDE

Load:
File → Examples → Firmata → StandardFirmata

Upload to Arduino Uno

Building a Standalone Executable
Windows (recommended)
pyinstaller --onefile --windowed --icon=app.ico main.py


Optional (if resources are bundled):

pyinstaller --onefile --windowed --icon=app.ico --hidden-import=pyfirmata main.py

Splash Screen & Icon

Splash screen: splash_900x500.png

Application icon:

icon_256.png (PNG)

app.ico (Windows multi-resolution)

These are loaded at application startup using QSplashScreen.

Licensing

This project is licensed under:

Creative Commons Attribution–NonCommercial 4.0 International (CC BY-NC 4.0)

You are free to:

Share and adapt the software

Use it for research and educational purposes

Under the conditions:

Attribution must be given to Paul Hiret

Commercial use is not permitted

Full license text:
https://creativecommons.org/licenses/by-nc/4.0/

Disclaimer

This software is provided “as is”, without warranty of any kind.

The author assumes no responsibility for:

Hardware damage

Magnet quench events

Plasma instability

Data loss

Always follow your laboratory safety procedures and hardware manufacturer guidelines.

Author

Paul Hiret
University / Research Laboratory Plasma Physics
© 2026