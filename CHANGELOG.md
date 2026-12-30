# Changelog

All notable changes to this project are documented in this file.

## [v1.0.0] – 2026-01-15
### Added
- Initial release
- RF generator control (13.56 MHz)
- B3T magnet remote control (IPS120-10)
- Real-time plotting of Vdc, RFpeak, and B field
- CSV recording and export
- Safety clamp on magnet sweep rate

### Safety
- Sweep rate limited to 25 A/min
- Reduced to 20 A/min when |R2| > 10 A

---

## [v1.1.0] – 2026-02-03
### Added
- Automatic (computer) RF matching mode
- BUMP magnet support (Arduino-based)

### Changed
- Magnetic field calculation now uses R0 instead of R2

### Fixed
- Serial port conflict between RF and magnet connections

---

## [v1.0] – 2026-12-30
### Added
- Web version: the RF ON button becomes RF OFF while RF is on
- Web version: pressure from a Pfeiffer TPG 362, a Balzers MaxiGauge and an MKS PR4000B or PR4000B-S, with a gas conversion for
  Pirani gauges done in the app only, a logarithmic plot and CSV columns
- README: serial settings of every instrument
- Windows installer built and checked by GitHub Actions; it now includes the splash screen and window icon
- Web version: control of a 60 MHz Comet cito RF generator (not yet checked on the real one)
- Web version: "Upload sketch" writes the BUMP sketch to an Arduino Uno R3
- Web version: explains why no BUMP voltage arrives
- Web version: B3T status display (quench, faults, limits, activity, control, switch heater) with a quench alarm
- Both versions: a magnet sweep faster than 20 A/min is slowed down automatically as it reaches 10 A
- Both versions: `event` column in the CSV with the commands sent during the recording
- Web version: setpoint in tesla, sample name and notes, choice of curves, event markers,
  and comparison of several CSV files
- Web version in `web/` (JavaScript, Web Serial), ready for GitHub Pages, with a
  simulation mode, offline use and crash recovery of recordings
- Arduino sketch for the BUMP probe
- "Communication timing" panel: user-adjustable poll period, RF command gap and
  B3T magnet command gap, saved between sessions
- Measured telemetry cycle time shown live

### Changed
- The LAMP magnet is now called B3T everywhere
- Spacing between RF generator/matchbox commands is now enforced uniformly by the
  RF command gap (replaces the scattered hard-coded 0.2 s / 0.05 s pauses)

### Fixed
- Web version: with a short RF command gap, the reply to a command could be shown as the next reading
- Web version: "Upload sketch" failed on a real Uno R3 with "The Arduino stopped answering"
- Both versions: Hold clicked just after a control change was refused by a magnet still in local mode
- Desktop app: BUMP field values lagged further and further behind; the newest value is now used
- Desktop app: a quick second click replaced the first command; commands are now queued,
  with RF OFF and Hold sent first
- Desktop app: the computer matching optimizer stayed on the last point tried instead of the best one
- README described the wrong Arduino sketch for BUMP (StandardFirmata)
- Syntax error in main window setup (`setHandleWidth(8)p`)
