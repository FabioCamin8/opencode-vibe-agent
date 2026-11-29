// A minimal reader for a gzipped npm tarball.
//
// The release checks have to inspect the artifact that will be uploaded, not a
// directory. A tarball is a gzip stream of 512-byte headers, so reading the
// entry list needs no dependency, and every platform gives the same answer.

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const BLOCK = 512;

function text(buffer, start, length) {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

/** The 12-byte size field: octal digits, or base-256 when the high bit is set. */
function entrySize(field) {
  if (field[0] & 0x80) {
    let value = field[0] & 0x3f;
    for (let index = 1; index < field.length; index += 1) value = value * 256 + field[index];
    return value;
  }
  const digits = text(field, 0, field.length).trim();
  return digits === "" ? 0 : Number.parseInt(digits, 8);
}

/** Pax records look like `LEN key=value\n`, where LEN counts the whole record. */
function paxRecords(data) {
  const found = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString("utf8"), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals !== -1) found[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return found;
}

/**
 * Lists every entry in a `.tgz`, in archive order. A directory ends with `/`.
 * Long names carried by pax or GNU extension records are applied to the entry
 * that follows them.
 */
export function listTarball(filePath) {
  const archive = gunzipSync(readFileSync(filePath));
  const entries = [];

  let offset = 0;
  let pendingName;
  let pendingPax = {};

  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;

    const rawName = text(header, 0, 100);
    const prefix = text(header, 345, 155);
    const flag = header[156];
    const typeflag = flag === 0 ? "0" : String.fromCharCode(flag);
    const length = entrySize(header.subarray(124, 136));
    const dataStart = offset + BLOCK;
    const data = archive.subarray(dataStart, dataStart + length);
    const next = dataStart + Math.ceil(length / BLOCK) * BLOCK;

    if (typeflag === "x" || typeflag === "g") {
      pendingPax = { ...pendingPax, ...paxRecords(data) };
      offset = next;
      continue;
    }
    if (typeflag === "L") {
      pendingName = text(data, 0, data.length);
      offset = next;
      continue;
    }

    const name = pendingPax.path ?? pendingName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pendingName = undefined;
    pendingPax = {};
    const entryPath = name.replace(/\/+$/, "");

    if (typeflag === "5") {
      entries.push({ path: `${entryPath}/`, type: "directory", size: 0 });
    } else {
      entries.push({ path: entryPath, type: "file", size: length, read: () => data });
    }

    offset = next;
  }

  return entries;
}
