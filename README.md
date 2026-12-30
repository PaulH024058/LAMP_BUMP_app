# Plasma–Magnet Control & Acquisition GUI

**© 2026 Paul Hiret**  
Licensed under **Creative Commons Attribution–NonCommercial 4.0 International (CC BY-NC 4.0)**

---

## Overview

This application is a **standalone graphical control and acquisition software** designed for **plasma experiments in magnetic fields**.

It provides:

- Control and monitoring of a **13.56 MHz RF generator and matching network**
- Control and monitoring of a **superconducting magnet power supply (B3T – Oxford IPS120-10)**
- Optional magnetic field measurement using **BUMP (Arduino-based probe)**
- **Real-time plotting**, **data logging**, and **CSV export**
- A **safe, software-enforced workflow** adapted to laboratory constraints

The application is written in **Python (PySide6)** and can be compiled into a **single executable** using **PyInstaller**.

---

## Test Status on the Real Instruments

> **The communication with the B3T magnet, the Comet cito generator and the pressure gauges still needs to be tested
> on the real instruments.** Until then, compare every value with the instrument's own display, and start at low
> power and low current.

| Instrument | Communication |
| --- | --- |
| RF generator 13.56 MHz and matchbox | Works on the real instrument |
| BUMP probe (Arduino Uno R3), including **Upload sketch** | Works on the real instrument |
| B3T magnet (Oxford IPS120-10) | **To be tested**, simulation only |
| RF generator 60 MHz Comet cito | **To be tested**, simulation only |
| Pressure: Pfeiffer TPG 362 | **To be tested**, simulation only |
| Pressure: Balzers MaxiGauge TPG 256 A | **To be tested**, simulation only |
| Pressure: MKS PR4000B and PR4000B-S | **To be tested**, simulation only |

---

## Features

### RF Generator (13.56 MHz)
- Serial (RS-232) connection
- RF ON / OFF
- Power control
- Matching modes:
  - Manual
  - Automatic (generator)
  - Automatic (computer-controlled optimization)
- Live readout:
  - DC bias [V]
  - RF peak voltage [V]
  - Forward / reflected power [W]
  - CL / CT [‰]

---

### Magnet Control

#### B3T (Oxford IPS120-10)
- Full **remote control** via RS-232
- Control modes:
  - Local & Locked
  - Remote & Locked
  - Local & Unlocked
  - Remote & Unlocked
- Setpoint current control
- Sweep-rate control with **quench-protection logic**
- Polarity control
- Activity control:
  - Hold
  - Goto setpoint
  - Goto zero
- Live readback:
  - R0: demand/output current [A]
  - R2: measured magnet current [A]
  - Magnetic field **B [T]**

Magnetic field conversion:

```text
B [T] = R0 [A] × 0.032458
````

---

#### BUMP (Arduino-based, optional)

* Read-only magnetic field measurement
* Arduino Uno streaming the A0 voltage as text at 115200 baud, 10 Hz
* Analog input A0
* Calibration:

```text
Icoil = (V_A0 − 2.462) / 0.06365
B = Icoil × 0.0189 + 0.0037
```

---

## Safety Logic (Important)

The application enforces **software-level safety rules**.

### Magnet Sweep Rate (B3T)

* Units: **A/min**
* Maximum allowed:

  * **≤ 25 A/min** normally
  * **≤ 20 A/min** when |R2| > 10 A
* User-requested values exceeding limits are **automatically clamped**
* A faster sweep already running is **slowed down automatically** to 20 A/min as it reaches 10 A.
  It is not sped up again. This needs the application connected and the magnet in remote control

> **Note:** This software does not replace hardware interlocks or cryogenic safety systems.

---

## User Interface Layout

* **Left panel**

  * RF generator control
  * RF matching
  * Recording control
  * Live RF values
* **Center panel**

  * Real-time plot

    * Left axis: Vdc [V], RFpeak [V]
    * Right axis: B [T]
* **Right panel**

  * Magnet control (B3T / BUMP)
  * Control state, polarity, setpoint, sweep rate
  * Activity buttons
  * Live magnet readbacks

Includes:

* Interactive plot toolbar
* Mouse hover measurements
* Status bar with recording state
* Green/red communication indicators

---

## Data Recording & Export

While recording is active, the following are logged:

* Timestamp and elapsed time
* RF:

  * DC bias [V]
  * RF peak voltage [V]
  * Forward / reflected power [W]
  * CL / CT [‰]
* Magnet:

  * R0 current [A]
  * R2 current [A]
  * Magnetic field B [T]

The `event` column is the history of what was sent to the instruments, for example
`12.34 s: RF ON sent; 12.80 s: Power set: 50 W`. The first one lists the settings made before the start.
Files from the web version also have `sample` and `notes` columns, filled in on the first row.
Opening such a file in the desktop app and saving it again drops these two.

Data can be:

* Saved to CSV
* Reloaded into the application
* Used directly in Python, MATLAB, Origin, etc.

---

## Web Version

The `web/` folder holds a JavaScript version that runs in the browser, with nothing to install.
It talks to the instruments through the Web Serial API.

* **Chrome or Edge on a computer** is required to control instruments
* The browser must run on the computer the instruments are plugged into
* USB-serial adapter drivers are still needed
* Tick **Simulation** to try everything without instruments
* It works offline after the first visit
* CSV files are interchangeable with the desktop app
* The setpoint can be entered in tesla. It is converted with the factor above and always sent in amperes
* **Curves** chooses what is plotted, and shows or hides the event markers
* **B3T status** shows quench and faults, limits, clamped output, control state and switch heater, as
  reported by the power supply. A quench raises an alarm with the trip current. If the supply is clamped,
  as after power-up, send Hold before Go to setpoint
* **RF ON** in the RF control panel becomes **RF OFF** once RF is on, also if it was switched on at the generator
  (more than 5 W forward). The red **RF OFF** at the top right is always there
* **RF generator type**: 13.56 MHz with matchbox, or 60 MHz Comet cito (RS-232, up to 600 W: RF ON/OFF,
  power, forward and reflected power). The cito commands come from its manual and **have not been tested on the
  generator**: compare the powers with its display at low power first. If it refuses a command, check on it that
  *Device → System → Remote → Control source* allows Modbus-RTU
* **Pressure**: Pfeiffer TPG 362, Balzers MaxiGauge (TPG 256 A) and MKS PR4000B or PR4000B-S. One of each can be connected at the
  same time, and all pressures are shown and saved in mbar. The app only reads them: it **never changes a setting
  in a gauge controller**
* **Gas (Pirani)** converts the reading of a TPR or PCR gauge, in the app only, with Pfeiffer's factors. They are
  valid **below 1 mbar**: above that, the value is left as the controller shows it. Combined gauges (PKR) are not
  converted. If the controller already corrects for a gas, the app says so and does not correct twice. The CSV holds
  both the converted value (`p_TPG1_mbar`) and the one shown by the controller (`p_TPG1_indicated_mbar`)

  | N2, air, O2, CO | Ar | He | H2 | Ne | Kr | Xe | CO2 | Water vapor | Freon 12 |
  | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
  | 1 | 1.7 | 0.8 | 0.5 | 1.4 | 2.4 | 3 | 0.9 | 0.5 | 0.7 |
* **Upload sketch** (magnet type BUMP) writes the BUMP sketch to an Arduino Uno R3, without the Arduino IDE.
  It holds a compiled copy: after changing the sketch, `web/js/bump-firmware.js` must be updated too
* If BUMP connects but no voltage arrives, **Messages** says what the Arduino sent instead
* **Compare CSV…** draws up to 4 other files over the current data
* Sample and notes are saved in the CSV and restored when it is loaded

**Run it locally** (opening `index.html` directly does not work):

```bash
python -m http.server 8000 --directory web
```

Then open <http://localhost:8000>.

**Publish it on GitHub Pages:** Settings → Pages → Deploy from a branch, then choose the branch and the `/ (root)` folder. The `index.html` in the main folder sends visitors to `web/`.

**Run the tests** (Node.js 22 or newer, no packages to install):

```bash
node --test
```

The desktop app has its own tests, which use fake serial ports:

```bash
python -m unittest discover tests
```

### Safety notes for the web version

* RF OFF and Hold go out ahead of waiting commands, and cancel a waiting RF ON or Go to
* **Closing the tab does not turn RF off or stop a magnet sweep.** The browser asks for confirmation first, but a crash gives no warning
* Two identical USB adapters look the same in the port chooser: check the readings before sending commands
* Recordings are stored in the browser as they run, and offered for recovery after a crash

---

## Serial Settings of the Instruments

These are the settings the app uses. No instrument uses flow control.

| Instrument | Connection | Baud rate | Data bits | Parity | Stop bits | Set in the app |
| --- | --- | --- | --- | --- | --- | --- |
| RF generator 13.56 MHz and matchbox | RS-232 | 9600 | 8 | None | 1 | Fixed |
| RF generator 60 MHz Comet cito | RS-232 | 115200 | 8 | Even | 1 | Baud rate, parity |
| B3T magnet (Oxford IPS120-10) | RS-232 | 9600 | 8 | None | 2 | Fixed |
| BUMP probe (Arduino Uno R3) | USB | 115200 | 8 | None | 1 | Fixed |
| Pfeiffer TPG 362 | USB, or RS-485 with an adapter | 9600 | 8 | None | 1 | Baud rate |
| Balzers / Pfeiffer MaxiGauge TPG 256 A | RS-232 | 9600 | 8 | None | 1 | Baud rate |
| MKS PR4000B | RS-232 | 9600 | 7 | Odd | 1 | Baud rate, parity |

* "Fixed" settings must be set the same way in the instrument
* The TPG 362 has no RS-232 port. Its protocol setting must be the mnemonic one, not "Pfeiffer Vacuum protocol".
  On USB, Windows may need the FTDI virtual COM port driver
* cito: these are its default settings. If it does not answer, compare with *Device → RS232* on the generator. Another
  page of its manual says no parity
* PR4000B: baud rate and parity are set in its *Baud Rate and Parity* menu, and `IFACE` must be `RS232`. The app reads
  both the PR4000B-S (one channel, checked with its manual) and the PR4000B (two channels, from an open-source driver)
* MaxiGauge: up to 19200 baud

### RS-232 Cables: Parallel or Inverted (Pins 2 and 3)

The 9-pin port of a computer or USB adapter **receives on pin 2 (RX)** and **sends on pin 3 (TX)**. Ground is pin 5.
Each sending pin must reach the receiving pin of the other side.

| Instrument | Its connector | Its pin 2 | Its pin 3 | Cable | Wiring, computer → instrument |
| --- | --- | --- | --- | --- | --- |
| 13.56 MHz generator | – | Sends (TX) | Receives (RX) | **Parallel** (straight) | 2 → 2, 3 → 3 |
| 60 MHz Comet cito | 9-pin female | Sends (TX) | Receives (RX) | **Parallel** (straight) | 2 → 2, 3 → 3, 5 → 5 |
| MaxiGauge TPG 256 A | 9-pin male | Receives (RX) | Sends (TX) | **Inverted** (null-modem) | 2 → 3, 3 → 2, 5 → 5 |
| MKS PR4000B-S | 9-pin male | Receives (RX) | Sends (TX) | **Inverted** (null-modem) | 2 → 3, 3 → 2, 5 → 5 |
| B3T magnet (IPS120-10) | **25-pin** female | Receives | Sends | **Standard 9-to-25-pin serial cable**, not null-modem | 2 → 3, 3 → 2, **5 → 7** |

* B3T: on a 25-pin connector, pins 2 and 3 have the opposite meaning. The standard 9-to-25-pin cable (female 9-pin,
  male 25-pin) already takes this into account. Do not add a null-modem adapter to it
* PR4000B with two channels: not checked with its manual. Try the inverted cable first
* The TPG 362 and the BUMP probe use USB: nothing to invert
* To check an unknown instrument, measure the DC voltage between ground and pins 2 and 3, with the instrument on and
  the cable unplugged. The pin at about -5 to -12 V is the one that sends

Sources: the manuals of the cito (A.7.11.2), the MaxiGauge (8.1), the PR4000B-S (RS232 connector) and the IPS120-10 (RS232 connections).
The 13.56 MHz generator: from the cable used in the lab.

---

## Installation (Development)

### Python Requirements

```bash
pip install pyside6 matplotlib pyserial pandas mplcursors pyfirmata pillow
```

---

### Arduino Setup (for BUMP)

1. Open `arduino/bump_a0_streamer/bump_a0_streamer.ino` in the Arduino IDE
2. Upload to Arduino Uno

Or use **Upload sketch** in the web version (Uno R3).

---

## Building a Standalone Executable

### Windows

The installer is on the [Releases page](https://github.com/PaulH024058/LAMP_BUMP_app/releases/latest). It installs
the desktop (Python) app. The 60 MHz cito, the pressure gauges and the B3T status are only in the web version.

GitHub builds it: change `AppVersion` in `PlasmaControlUB.iss` and push. The workflow in `.github/workflows/`
tests the app, builds the installer, checks that the installed app opens, and saves a **draft** release to publish.

To build it on a Windows computer, with [Inno Setup 6](https://jrsoftware.org/isinfo.php):

```bash
pyinstaller PlasmaControlUB.spec
```

Then compile `PlasmaControlUB.iss` in Inno Setup. The result is `installer/PlasmaControlUB_setup.exe`.

---

## Splash Screen & Icon

* Splash screen: `splash_900x500.png`
* Application icon:

  * `icon_256.png`
  * `app.ico` (Windows multi-resolution)

The splash screen is loaded at startup using `QSplashScreen`.

---

## License

This project is licensed under:

**Creative Commons Attribution–NonCommercial 4.0 International (CC BY-NC 4.0)**

You are free to:

* Share and adapt the software
* Use it for research and educational purposes

Under the conditions:

* Attribution must be given to **Paul Hiret**
* **Commercial use is not permitted**

Full license text:
[https://creativecommons.org/licenses/by-nc/4.0/](https://creativecommons.org/licenses/by-nc/4.0/)

---

## Disclaimer

This software is provided **“as is”**, without warranty of any kind.

The author assumes **no responsibility** for:

* Hardware damage
* Magnet quench events
* Plasma instability
* Data loss

**Always follow laboratory safety procedures and manufacturer guidelines.**

---

## Author

**Paul Hiret**
© 2026
