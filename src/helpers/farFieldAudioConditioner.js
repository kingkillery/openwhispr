// Far-field microphone conditioning via Web Audio API.
// Runs before Opus encoding and OpenWhispr's 8-bit speech-gate analyser so
// quiet/distant speech stays clear without enabling Windows WASAPI AGC (which
// mutates the user's OS microphone volume slider).
//
// Chain: raw mic -> 85 Hz high-pass (rumble/fan cut) -> +10 dB pre-gain ->
// soft 4:1 DynamicsCompressor (levels distant speech & guards close speech from
// clipping) -> MediaStreamAudioDestinationNode.

const hardwareTracks = new WeakMap();

export function getHardwareMicTrack(track) {
  return hardwareTracks.get(track) ?? track;
}

export const FAR_FIELD_CONDITIONER_DEFAULTS = Object.freeze({
  highPassHz: 85,
  highPassQ: 0.707,
  preGainLinear: 3.162, // +10 dB
  compressorThresholdDb: -26,
  compressorKneeDb: 18,
  compressorRatio: 4,
  compressorAttackSec: 0.003,
  compressorReleaseSec: 0.18,
});

function resolveAudioContextCtor(overrideCtor) {
  if (typeof overrideCtor === "function") return overrideCtor;
  if (typeof globalThis !== "undefined") {
    if (typeof globalThis.AudioContext === "function") return globalThis.AudioContext;
    if (typeof globalThis.webkitAudioContext === "function") return globalThis.webkitAudioContext;
  }
  return null;
}

export function conditionFarFieldStream(rawStream, options = {}) {
  if (!rawStream || typeof rawStream.getAudioTracks !== "function") {
    return rawStream;
  }
  const rawTrack = rawStream.getAudioTracks()[0];
  if (!rawTrack || rawTrack.readyState === "ended") {
    return rawStream;
  }

  const AudioContextCtor = resolveAudioContextCtor(options.AudioContextCtor);
  if (!AudioContextCtor) {
    return rawStream;
  }

  const cfg = { ...FAR_FIELD_CONDITIONER_DEFAULTS, ...options };
  let ctx = null;
  let source = null;
  let highPass = null;
  let preGain = null;
  let compressor = null;
  let destination = null;

  try {
    ctx = new AudioContextCtor();
    if (
      typeof ctx.createMediaStreamSource !== "function" ||
      typeof ctx.createMediaStreamDestination !== "function" ||
      typeof ctx.createBiquadFilter !== "function" ||
      typeof ctx.createGain !== "function" ||
      typeof ctx.createDynamicsCompressor !== "function"
    ) {
      ctx.close?.().catch?.(() => {});
      return rawStream;
    }

    if (ctx.state === "suspended") {
      ctx.resume?.().catch?.(() => {});
    }

    source = ctx.createMediaStreamSource(rawStream);
    highPass = ctx.createBiquadFilter();
    highPass.type = "highpass";
    highPass.frequency.value = cfg.highPassHz;
    highPass.Q.value = cfg.highPassQ;

    preGain = ctx.createGain();
    preGain.gain.value = cfg.preGainLinear;

    compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = cfg.compressorThresholdDb;
    compressor.knee.value = cfg.compressorKneeDb;
    compressor.ratio.value = cfg.compressorRatio;
    compressor.attack.value = cfg.compressorAttackSec;
    compressor.release.value = cfg.compressorReleaseSec;

    destination = ctx.createMediaStreamDestination();
    source.connect(highPass);
    highPass.connect(preGain);
    preGain.connect(compressor);
    compressor.connect(destination);

    const outStream = destination.stream;
    const outTrack = outStream?.getAudioTracks?.()[0];
    if (!outStream || !outTrack) {
      ctx.close?.().catch?.(() => {});
      return rawStream;
    }

    let tornDown = false;
    const origOutStop = typeof outTrack.stop === "function" ? outTrack.stop.bind(outTrack) : null;

    const cleanup = (stopRaw) => {
      if (tornDown) return;
      tornDown = true;
      try {
        rawTrack.removeEventListener?.("ended", onRawEnded);
      } catch {}
      try {
        source?.disconnect?.();
        highPass?.disconnect?.();
        preGain?.disconnect?.();
        compressor?.disconnect?.();
      } catch {}
      try {
        origOutStop?.();
      } catch {}
      if (stopRaw) {
        try {
          rawStream.getTracks?.().forEach((track) => track.stop?.());
        } catch {}
      }
      try {
        ctx?.close?.().catch?.(() => {});
      } catch {}
    };

    const onRawEnded = () => cleanup(false);
    rawTrack.addEventListener?.("ended", onRawEnded, { once: true });

    // Stopping the conditioned track tears down both the Web Audio graph and the
    // underlying hardware capture track so no mic indicator or AudioContext leaks.
    outTrack.stop = () => cleanup(true);

    // Preserve hardware mic metadata for logging and ActiveMicRecovery checks.
    if (typeof rawTrack.getSettings === "function") {
      outTrack.getSettings = () => rawTrack.getSettings();
    }
    if (rawTrack.label) {
      try {
        Object.defineProperty(outTrack, "label", {
          configurable: true,
          get: () => rawTrack.label,
        });
      } catch {}
    }

    hardwareTracks.set(outTrack, rawTrack);
    return outStream;
  } catch {
    try {
      ctx?.close?.().catch?.(() => {});
    } catch {}
    return rawStream;
  }
}
