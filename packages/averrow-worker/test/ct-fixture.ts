// Shared fixture loader for the CT tile tests: four real TileLeaf entries
// (x509, precert, x509, precert) from Let's Encrypt Sycamore2027h1 data tile
// 6203745 (2026-12-01). Public CT log data.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export function loadFixtureEntries(): Uint8Array {
  const b64 = readFileSync(resolve(__dirname, "fixtures", "ct-data-tile-sample.b64"), "utf8").replace(/\s+/g, "");
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/** A full 256-entry data tile: the four fixture entries repeated 64 times. */
export function fullFixtureTile(): Uint8Array {
  const one = loadFixtureEntries();
  const tile = new Uint8Array(one.length * 64);
  for (let i = 0; i < 64; i++) tile.set(one, i * one.length);
  return tile;
}
