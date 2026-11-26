// ATRAC encode worker.
//
// One Wasm instance of the atracdenc encoder per worker. app.js
// runs a pool of these, sized from navigator.hardwareConcurrency,
// and feeds each worker one track's interleaved int16 PCM at a
// time. The glue (atrac3p.js) is a MODULARIZE build that supports
// worker environments and finds its .wasm next to this script.
//
// A job may carry a frameSize (the track's bitrate rung); the
// encoder context is then created with atrac3p_create2. Without
// one — or with the 376-byte default — the historical
// atrac3p_create path runs, byte-identical to before. A
// non-default frameSize on a module without create2 is a hard
// error, never a silent 64 kbps encode.
//
// Progress: the PCM is fed in frame-aligned blocks and the
// encode is driven one 2048-sample step at a time via
// atrac3p_process, posting {id, type: "progress", framesDone,
// framesTotal} as whole frames complete. The stepped driver runs
// the exact engine-call sequence the whole-file flush runs —
// output is byte-identical (verified at every rung; see
// web-app-ui-results.md). On a module without the stepped API
// (stale cached glue) the historical whole-file call runs and
// progress is reported once, at completion.

importScripts("atrac3p.js");

const DEFAULT_FRAME_SIZE = 376; // 64 kbps rung

function createContext(mod, frameSize) {
  const fs = frameSize ?? DEFAULT_FRAME_SIZE;
  if (mod._atrac3p_create2) {
    const ctx = mod._atrac3p_create2(2, fs);
    if (!ctx) throw new Error("encoder create failed (frame size " + fs + ")");
    return ctx;
  }
  if (fs !== DEFAULT_FRAME_SIZE)
    throw new Error("encoder module cannot do frame size " + fs);
  const ctx = mod._atrac3p_create(2);
  if (!ctx) throw new Error("encoder create failed");
  return ctx;
}

let mod = null;
const ready = (async () => {
  try {
    mod = await Atrac3p({});
    self.postMessage({ type: "ready" });
  } catch (err) {
    self.postMessage({
      type: "initError",
      error: String((err && err.message) || err),
    });
  }
})();

const FEED_BLOCK = 16384; // samples per channel per feed call

self.onmessage = async (e) => {
  const { id, pcm, perChannel, frameSize } = e.data;
  try {
    await ready;
    if (!mod) throw new Error("encoder failed to start");
    const pcm16 = new Int16Array(pcm);
    const ctx = createContext(mod, frameSize);
    const buf = mod._malloc(pcm16.length * 2);
    try {
      mod.HEAP16.set(pcm16, buf / 2);
      // Feed in frame-aligned blocks (2 channels x int16 = 4
      // bytes per sample frame in the pointer arithmetic).
      for (let fed = 0; fed < perChannel; fed += FEED_BLOCK) {
        const n = Math.min(FEED_BLOCK, perChannel - fed);
        if (mod._atrac3p_encode(ctx, buf + fed * 4, n) !== 0)
          throw new Error("encode failed");
      }
      const framesTotal = Math.floor(perChannel / 2048) + 1;
      if (typeof mod._atrac3p_process === "function") {
        let lastPosted = -1;
        for (;;) {
          const rc = mod._atrac3p_process(ctx);
          if (rc < 0) throw new Error("encode failed");
          const framesDone = mod._atrac3p_frames_ready(ctx);
          if (framesDone - lastPosted >= 8 || rc === 0) {
            lastPosted = framesDone;
            self.postMessage({ id, type: "progress", framesDone, framesTotal });
          }
          if (rc === 0) break;
        }
      }
      const outLen = mod._atrac3p_flush(ctx);
      if (outLen < 0) throw new Error("encode failed");
      const frames = new Uint8Array(
        mod.HEAPU8.buffer, mod._atrac3p_output(ctx), outLen).slice();
      self.postMessage({ id, ok: true, frames: frames.buffer }, [frames.buffer]);
    } finally {
      mod._atrac3p_destroy(ctx);
      mod._free(buf);
    }
  } catch (err) {
    self.postMessage({
      id, ok: false, error: String((err && err.message) || err),
    });
  }
};
