// desfast.js — Wasm DES engine: a drop-in fast cipher for des.js.
//
// des.js (per-bit arrays) runs at ~0.25 MB/s; authoring a full
// disc is ~100% payload DES-CBC, so it dominated build time.
// This module loads des.wasm — a bare wasm32 build of des.c, a
// table-driven DES whose fast tables are generated from the same
// FIPS 46-3 constants des.js carries — and exposes the same
// operations with the same semantics:
//
//   desCbcEncrypt(key8, iv8, data)  -> Uint8Array (new array)
//   desCbcDecrypt(key8, iv8, data)  -> Uint8Array (new array)
//   edeEncryptBlock(key16, block8)  -> Uint8Array(8)
//   edeDecryptBlock(key16, block8)  -> Uint8Array(8)
//
// Byte-identical to des.js: verified against it on the FIPS test
// vectors, 2,000 random key/block pairs per operation, CBC chains
// up to 1 MiB, and full multi-MB payloads (hashes match).
//
// Usage: `await initDesFast()` once; it resolves true when the
// engine is ready, false when Wasm is unavailable for any reason
// (old browser, fetch failure, file:// page). On false, callers
// simply keep using des.js — nothing else changes. Install into
// the author core with atrac.js's setDesImpl(desFastImpl).
//
// The sync functions throw if called before a successful init;
// guard with desFastReady() or the init result.

let inst = null;
let initPromise = null;

export function initDesFast(bytes) {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      let buf = bytes;
      if (!buf) {
        const url = new URL("./des.wasm", import.meta.url);
        try {
          const res = await fetch(url);
          if (!res.ok) throw new Error("des.wasm fetch: " + res.status);
          buf = await res.arrayBuffer();
        } catch (fetchErr) {
          // Node (tests) cannot fetch file: URLs; read directly.
          if (url.protocol !== "file:") throw fetchErr;
          const fs = await import("node:fs");
          const { fileURLToPath } = await import("node:url");
          buf = fs.readFileSync(fileURLToPath(url));
        }
      }
      const { instance } = await WebAssembly.instantiate(buf, {});
      inst = instance.exports;
      inst.des_init();
      return true;
    } catch (e) {
      inst = null;
      return false;
    }
  })();
  return initPromise;
}

export function desFastReady() {
  return inst !== null;
}

function heapBase() {
  const g = inst.__heap_base;
  return typeof g === "number" ? g : g.value;
}

// Scratch arena above the module's own static data:
// key at +0, iv at +16, block out at +32, bulk data at +64.
function arena(needBytes) {
  const base = heapBase();
  const cap = inst.memory.buffer.byteLength;
  if (base + needBytes > cap) {
    inst.memory.grow(Math.ceil((base + needBytes - cap) / 65536));
  }
  return base;
}

function cbc(encrypt, key8, iv8, data) {
  if (!inst) throw new Error("Wasm DES not initialized");
  if (data.length % 8 !== 0) throw new Error("CBC data must be block-aligned");
  const base = arena(64 + data.length);
  const mem = new Uint8Array(inst.memory.buffer);
  mem.set(key8.subarray(0, 8), base);
  mem.set(iv8.subarray(0, 8), base + 16);
  mem.set(data, base + 64);
  (encrypt ? inst.des_cbc_encrypt : inst.des_cbc_decrypt)(
    base, base + 16, base + 64, data.length);
  return mem.slice(base + 64, base + 64 + data.length);
}

export function desCbcEncrypt(key8, iv8, data) {
  return cbc(true, key8, iv8, data);
}
export function desCbcDecrypt(key8, iv8, data) {
  return cbc(false, key8, iv8, data);
}

function ede(encrypt, key16, block8) {
  if (!inst) throw new Error("Wasm DES not initialized");
  const base = arena(64);
  const mem = new Uint8Array(inst.memory.buffer);
  mem.set(key16.subarray(0, 16), base);
  mem.set(block8.subarray(0, 8), base + 16);
  (encrypt ? inst.des_ede_encrypt_block : inst.des_ede_decrypt_block)(
    base, base + 16, base + 32);
  return mem.slice(base + 32, base + 40);
}

export function edeEncryptBlock(key16, block8) {
  return ede(true, key16, block8);
}
export function edeDecryptBlock(key16, block8) {
  return ede(false, key16, block8);
}

// The bundle atrac.js's setDesImpl() expects.
export const desFastImpl = {
  desCbcEncrypt,
  desCbcDecrypt,
  edeEncryptBlock,
  edeDecryptBlock,
};
