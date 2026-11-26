// track-atp.js — one track's .ATP construction, shared verbatim
// by buildDisc (author.js, inline) and the parallel author
// workers (author-worker.js). Keeping it in one place is what
// makes the parallel output byte-identical by construction:
// given the same inputs, this is the only code that builds a
// track file, on whichever thread runs it.
//
// job: {index, frames, title, artist, album, frameSize, discId, iv,
//       onProgress?}
//   index: 0-based track position (drives the BlockSeed)
//   frames: the track's encoded ATRAC3+ payload (whole frames)
//   frameSize: the track's rung frame size in bytes
//   discId: Uint8Array(16), iv: Uint8Array(8) — this track's IV
//   onProgress: optional (bytesDone, bytesTotal) callback from the
//     chunked payload encryption (byte-identical output)
// -> {atp: Uint8Array (the complete .ATP file), frameCount}
import { writeTag } from "./id3.js";
import { headerToBytes } from "./header.js";
import { blockSeed, encryptPayload, CONNUM, TRACK_SLOT, MGD } from "./atrac.js";
import { ATP_OVERHEAD } from "./author.js";

export function buildTrackAtp(job) {
  const { index, frames, title, artist, album, frameSize, discId, iv, onProgress } = job;
  const frameCount = frames.length / frameSize;
  const header = headerToBytes({
    frameCount,
    frameSize,
    blockSeed: blockSeed(discId, index),
    initVector: iv,
    connum: CONNUM,
    trackSlot: TRACK_SLOT,
    mgd: MGD,
  });
  const atp = new Uint8Array(ATP_OVERHEAD + frames.length);
  atp.set(writeTag(title, artist, album), 0);
  atp.set(header, 1024);
  atp.set(encryptPayload(frames, iv, onProgress), ATP_OVERHEAD);
  return { atp, frameCount };
}
