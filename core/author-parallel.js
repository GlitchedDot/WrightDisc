// author-parallel.js — multithreaded variant of buildDisc
// (author.js) for the browser.
//
// buildDisc spends ~100% of its time in the per-track loop's
// encryptPayload (payload DES-CBC); the assembly that follows
// (NDBs, TOC, ISO layout) is negligible. The tracks are
// independent, so this variant farms the per-track .ATP
// construction (track-atp.js — the very code buildDisc runs
// inline) to a pool of Web Workers and then performs every
// remaining step identically to buildDisc, in the same order, on
// the main thread. For identical inputs the ISO is
// byte-identical to buildDisc's (verified at 1/4/12/43 tracks,
// with both the JS and Wasm ciphers, in the speed-work tests).
//
// buildDiscParallel(opts, { workers, workerFactory, onProgress })
//   opts: exactly buildDisc's opts.
//   workers: pool size (default 4), capped at the track count.
//   workerFactory: test hook; defaults to a module Worker on
//     author-worker.js next to this file.
//   onProgress: optional (index, bytesDone, bytesTotal) callback,
//     fed by the workers' payload-encryption progress messages.
// Returns a Promise for the same {iso, files, stats} shape.
//
// Failure contract: buildDisc's own validation errors (no tracks,
// bad discId/IVs, a payload that is not a whole number of frames,
// over-capacity) are thrown exactly as buildDisc throws them —
// they are NOT worker failures. Only pool machinery failures
// (worker spawn/message/exit errors, a worker reporting an
// error) reject with an error whose .workerFailure is true, so
// callers can fall back to buildDisc for those and only those.
import { writeNdb } from "./ndb.js";
import { writeToc, writePlf } from "./sti.js";
import { STK_BYTES, STK_FILENAME } from "./stk.js";
import { writeIso } from "./iso.js";
import { checkCapacity } from "./capacity.js";
import { icv, FRAME_SIZE } from "./atrac.js";
import { ATP_OVERHEAD, trackFilename } from "./author.js";

function workerFailure(message) {
  const e = new Error(message);
  e.workerFailure = true;
  return e;
}

function buildTrackAtpPool(tracks, discId, ivs, frameSizes, workerCount, workerFactory, onProgress) {
  return new Promise((resolve, reject) => {
    const atps = new Array(tracks.length);
    const frameCounts = new Array(tracks.length);
    const pool = [];
    let cursor = 0;
    let finished = 0;
    let settled = false;

    const cleanup = () => { for (const w of pool) { try { w.terminate(); } catch { /* already gone */ } } };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err && err.workerFailure ? err : workerFailure(String((err && err.message) || err)));
    };

    function dispatch(worker) {
      if (settled) return;
      const i = cursor++;
      if (i >= tracks.length) return;
      const t = tracks[i];
      try {
        worker.postMessage({
          index: i,
          frames: t.frames,
          title: t.title,
          artist: t.artist,
          album: t.album,
          frameSize: frameSizes[i],
          discId,
          iv: ivs[i],
        });
      } catch (e) {
        fail(e);
      }
    }

    for (let k = 0; k < workerCount; k++) {
      let worker;
      try {
        worker = workerFactory
          ? workerFactory()
          : new Worker(new URL("./author-worker.js", import.meta.url), { type: "module" });
      } catch (e) {
        fail(e);
        return;
      }
      pool.push(worker);
      worker.onmessage = (e) => {
        if (settled) return;
        const msg = e.data;
        if (msg && msg.type === "progress") {
          if (onProgress) {
            try { onProgress(msg.index, msg.bytesDone, msg.bytesTotal); } catch { /* display only */ }
          }
          return;
        }
        if (!msg || !msg.ok) {
          fail(new Error((msg && msg.error) || "author worker failed"));
          return;
        }
        atps[msg.index] = msg.atp;
        frameCounts[msg.index] = msg.frameCount;
        finished++;
        if (finished === tracks.length) {
          settled = true;
          cleanup();
          resolve({ atps, frameCounts });
        } else {
          dispatch(worker);
        }
      };
      worker.onerror = (e) => fail(new Error((e && e.message) || "author worker error"));
      dispatch(worker);
    }
  });
}

export async function buildDiscParallel(opts, { workers = 4, workerFactory, onProgress } = {}) {
  const tracks = opts.tracks;
  if (!tracks || tracks.length === 0) throw new Error("no tracks");
  const groups = opts.groups ?? [{ name: "New Group", first: 1, last: tracks.length }];
  const discId = opts.discId;
  const ivs = opts.ivs;
  if (!discId || discId.length !== 16) throw new Error("discId must be 16 bytes");
  if (!ivs || ivs.length !== tracks.length) throw new Error("one IV per track required");

  // Same per-track payload validation as buildDisc, in track order.
  const frameSizes = tracks.map((t, i) => {
    const frameSize = t.frameSize ?? FRAME_SIZE;
    if (t.frames.length % frameSize !== 0)
      throw new Error(`track ${i + 1}: payload is not a whole number of frames`);
    return frameSize;
  });

  const workerCount = Math.max(1, Math.min(Math.floor(workers) || 1, tracks.length));
  const { atps, frameCounts } = await buildTrackAtpPool(
    tracks, discId, ivs, frameSizes, workerCount, workerFactory, onProgress);

  // Everything below mirrors buildDisc step for step, in order.
  const files = new Map();
  tracks.forEach((t, i) => {
    files.set("/HIFI/" + trackFilename(i + 1), atps[i]);
  });

  files.set("/TRACK.NDB", writeNdb(tracks.map((t) => t.title)));
  files.set("/ALBUM.NDB", writeNdb(tracks.map((t) => t.album)));
  files.set("/ARTIST.NDB", writeNdb(tracks.map((t) => t.artist)));
  files.set("/GROUP.NDB", writeNdb(groups.map((g) => g.name)));
  files.set("/PLLIST.NDB", writeNdb([]));

  const sizes = tracks.map((t) => ATP_OVERHEAD + t.frames.length);
  const toc = writeToc({
    frameCounts,
    frameSizes,
    groups: groups.map((g) => [g.first, g.last]),
    icv: icv(discId, sizes),
    discId,
  });
  files.set("/TOC00000.STI", toc);
  files.set("/TOC00001.STI", writePlf());
  files.set("/" + STK_FILENAME, STK_BYTES);

  const capacitySectors = opts.capacitySectors ?? 360000;
  const sizeMap = new Map([...files.entries()].map(([p, d]) => [p, d.length]));
  const estSectors = checkCapacity(sizeMap, capacitySectors);
  const iso = writeIso(files, { timestamp: opts.timestamp ?? null });
  const exactSectors = Math.ceil(iso.length / 2048);
  if (exactSectors + 11709 > capacitySectors)
    throw new Error("built ISO exceeds blank capacity");

  return {
    iso,
    files,
    stats: {
      isoBytes: iso.length,
      isoSectors: exactSectors,
      estimatedSectors: estSectors,
      capacitySectors,
      trackCount: tracks.length,
    },
  };
}
