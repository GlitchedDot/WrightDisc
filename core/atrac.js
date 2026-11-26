// The ATRAC CD recipe, proven on D-NE1 hardware 2026-11-03
// (discs 11, 12, 13). All constants below are the held,
// hardware-validated values; see the repo's breakthrough note.
//
// - Payload: DES-CBC encrypt the ATRAC3+ frames under the content
//   key d2[0:8], IV = the track header's InitVector, one chain.
// - BlockSeed (per track): two-key triple-DES EDE under V of
//   (DiscID[0:8] ^ DiscID[8:16]) ^ BE64(bindIndex+1) ^ d2[0:8],
//   bindIndex = the track's 0-based position in bind order.
// - ICV (TOC field): A = BE64(DiscID[0:8]), B = BE64(DiscID[8:16]);
//   X = A; for each track's full .ATP size s in order:
//   X = (X*s + B) mod 2^64; ICV = BE64(X). Unkeyed.
// - Registration papers: the genuine install's connum / track
//   slot / mgd, carried in every header.
import { desCbcEncrypt, edeEncryptBlock } from "./des.js";

// The ciphers are swappable so the app can install the Wasm DES
// engine (desfast.js) — byte-identical output, differentially
// verified against des.js. The default is the JS implementation
// above; if the Wasm engine is never installed (or fails to
// load), behavior is exactly as before.
let cbcEncrypt = desCbcEncrypt;
let edeBlock = edeEncryptBlock;
export function setDesImpl(impl) {
  if (impl && typeof impl.desCbcEncrypt === "function" &&
      typeof impl.edeEncryptBlock === "function") {
    cbcEncrypt = impl.desCbcEncrypt;
    edeBlock = impl.edeEncryptBlock;
    return true;
  }
  return false;
}

export const D2 = Uint8Array.from(
  "3d14fb8d372a3b5b17010dbb4fd1b3fecf4a0570".match(/../g).map((h) => parseInt(h, 16))
);
export const V = Uint8Array.from(
  "3c8e092d257ffa7d3a3986d75b1b4c2b".match(/../g).map((h) => parseInt(h, 16))
);
export const CONNUM = Uint8Array.from([0x4f, 0x7e]);
export const TRACK_SLOT = Uint8Array.from([0xb4, 0xf3, 0x7f, 0xbb]);
export const MGD = Uint8Array.from(
  "2ad14387ddfb4b86".match(/../g).map((h) => parseInt(h, 16))
);
export const FRAME_SIZE = 376; // 64 kbps ATRAC3+ frame

function xor8(a, b) {
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) out[i] = a[i] ^ b[i];
  return out;
}

function be64(n) {
  // n: BigInt or number
  let x = BigInt(n);
  const out = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

export function blockSeed(discId, bindIndex) {
  const fold = xor8(discId.subarray(0, 8), discId.subarray(8, 16));
  const p = xor8(xor8(fold, be64(bindIndex + 1)), D2.subarray(0, 8));
  return edeBlock(V, p);
}

export function icv(discId, sizes) {
  const a = BigInt("0x" + [...discId.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(""));
  const b = BigInt("0x" + [...discId.subarray(8, 16)].map((x) => x.toString(16).padStart(2, "0")).join(""));
  let x = a;
  const mask = (1n << 64n) - 1n;
  for (const s of sizes) x = (x * BigInt(s) + b) & mask;
  return be64(x);
}

// Payload encryption, optionally reporting progress in BYTES —
// the authoring work unit. With a callback, the payload is
// encrypted in 256 KiB chunks with the CBC chain carried across
// chunk boundaries (each chunk's IV is the previous chunk's last
// ciphertext block), which is byte-for-byte the single-shot CBC
// result — verified against the unchunked path and the authoring
// baseline ISO hash. Without a callback this is exactly the
// historical single call.
const CBC_CHUNK = 262144; // 256 KiB, a multiple of the 8-byte block

export function encryptPayload(frames, iv, onProgress) {
  const key = D2.subarray(0, 8);
  if (!onProgress || frames.length <= CBC_CHUNK) {
    const out = cbcEncrypt(key, iv, frames);
    if (onProgress) onProgress(frames.length, frames.length);
    return out;
  }
  const out = new Uint8Array(frames.length);
  let chain = iv;
  for (let off = 0; off < frames.length; off += CBC_CHUNK) {
    const chunk = frames.subarray(off, Math.min(frames.length, off + CBC_CHUNK));
    const enc = cbcEncrypt(key, chain, chunk);
    out.set(enc, off);
    chain = enc.subarray(enc.length - 8);
    onProgress(off + chunk.length, frames.length);
  }
  return out;
}
