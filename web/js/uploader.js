// Writes the BUMP sketch to an Arduino Uno over its USB port, through the bootloader
// already on the board (STK500v1 protocol, as the Arduino IDE does).

import { sleep } from "./timers.js";
import { FIRMWARE } from "./bump-firmware.js";

const STK = {
  OK: 0x10, IN_SYNC: 0x14, EOP: 0x20,
  GET_SYNC: 0x30, ENTER: 0x50, LEAVE: 0x51, ADDRESS: 0x55, WRITE: 0x64, READ: 0x74, SIGNATURE: 0x75,
};
const PAGE = 128;
const FLASH = 0x46; // "F"
// Uno, then boards with the older bootloader
export const UPLOAD_BAUDS = [115200, 57600];
const CHIPS = ["1e950f", "1e9514"]; // ATmega328P, ATmega328

export class Uploader {
  constructor(link, onProgress = () => {}) {
    this.link = link;
    this.onProgress = onProgress;
  }

  /** Sends one command and returns the data between IN_SYNC and OK. */
  async _command(bytes, replyLength = 0, timeoutMs = 1000) {
    await this.link.write([...bytes, STK.EOP]);
    const r = await this.link.readBytes(replyLength + 2, timeoutMs);
    if (r.length !== replyLength + 2 || r[0] !== STK.IN_SYNC || r.at(-1) !== STK.OK) {
      throw new Error("The Arduino stopped answering during the upload.");
    }
    return r.slice(1, -1);
  }

  /** Resets the board, then catches its bootloader, which listens for under a second. */
  async sync() {
    for (let reset = 0; reset < 3; reset++) {
      await this.link.setSignals({ dataTerminalReady: false, requestToSend: false });
      await sleep(250);
      await this.link.setSignals({ dataTerminalReady: true, requestToSend: true });
      await sleep(100);
      for (let i = 0; i < 6; i++) {
        this.link.flush();
        try {
          await this._command([STK.GET_SYNC], 0, 150);
          await sleep(50); // let late answers to earlier attempts arrive
          this.link.flush();
          return;
        } catch { /* try again */ }
      }
    }
    throw new Error("The Arduino bootloader did not answer.");
  }

  _address(at) {
    const word = at >> 1;
    return this._command([STK.ADDRESS, word & 0xff, word >> 8]);
  }

  /** After sync(): writes the image and reads it back. */
  async write(image = FIRMWARE) {
    const chip = (await this._command([STK.SIGNATURE], 3)).map((b) => b.toString(16).padStart(2, "0")).join("");
    if (!CHIPS.includes(chip)) {
      throw new Error(`Nothing was written: this board has another chip (${chip}). The sketch is compiled for the Arduino Uno.`);
    }
    await this._command([STK.ENTER]);
    const pages = [];
    for (let at = 0; at < image.length; at += PAGE) {
      const data = [...image.slice(at, at + PAGE)];
      while (data.length < PAGE) data.push(0xff);
      pages.push({ at, data });
    }
    for (const [i, { at, data }] of pages.entries()) {
      await this._address(at);
      await this._command([STK.WRITE, 0, PAGE, FLASH, ...data]);
      this.onProgress((i + 1) / pages.length / 2);
    }
    for (const [i, { at, data }] of pages.entries()) {
      await this._address(at);
      const back = await this._command([STK.READ, 0, PAGE, FLASH], PAGE);
      if (back.some((b, k) => b !== data[k])) throw new Error("The sketch was written but does not read back correctly. Try again.");
      this.onProgress(0.5 + (i + 1) / pages.length / 2);
    }
    await this._command([STK.LEAVE]);
  }
}

/** Tries each bootloader speed in turn. makeLink(baud) returns a link that is not open yet. */
export async function uploadSketch(makeLink, onProgress) {
  let error;
  for (const baud of UPLOAD_BAUDS) {
    let synced = false;
    const link = makeLink(baud);
    try {
      await link.open();
      const uploader = new Uploader(link, onProgress);
      await uploader.sync();
      synced = true;
      await uploader.write();
      return;
    } catch (e) {
      if (synced) throw e; // the speed was right: another one would only hide the reason
      error = e;
    } finally {
      await link.close();
    }
  }
  throw error;
}
