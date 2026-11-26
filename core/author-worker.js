// author-worker.js — Web Worker for buildDiscParallel
// (author-parallel.js). Builds one track's .ATP at a time via
// track-atp.js — the same code buildDisc runs inline — so the
// parallel disc is byte-identical to the serial one.
//
// The worker first tries to install the Wasm DES engine
// (desfast.js) into its own copy of the author core; if Wasm is
// unavailable it silently keeps the JS cipher. Either way the
// output bytes are the same (the two ciphers are verified
// byte-identical); only the speed differs.
//
// Protocol: receives a job (see track-atp.js) plus nothing else;
// replies {index, ok: true, atp, frameCount} with the .ATP buffer
// transferred, or {index, ok: false, error}. While a job runs it
// may also post {index, type: "progress", bytesDone, bytesTotal}
// messages from the chunked payload encryption — informational
// only; the result message is unchanged.
import { buildTrackAtp } from "./track-atp.js";
import { initDesFast, desFastImpl } from "./desfast.js";
import { setDesImpl } from "./atrac.js";

const cipherReady = initDesFast().then((ok) => {
  if (ok) setDesImpl(desFastImpl);
});

self.onmessage = async (e) => {
  const job = e.data;
  try {
    await cipherReady;
    const { atp, frameCount } = buildTrackAtp({
      ...job,
      onProgress: (bytesDone, bytesTotal) => {
        self.postMessage({ index: job.index, type: "progress", bytesDone, bytesTotal });
      },
    });
    self.postMessage(
      { index: job.index, ok: true, atp, frameCount },
      [atp.buffer]);
  } catch (err) {
    self.postMessage({
      index: job && job.index,
      ok: false,
      error: String((err && err.message) || err),
    });
  }
};
