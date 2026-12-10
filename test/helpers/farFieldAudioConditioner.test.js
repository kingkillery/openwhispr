const test = require("node:test");
const assert = require("node:assert/strict");

function makeFakeTrack(label = "Desk Mic") {
  const listeners = new Map();
  return {
    label,
    readyState: "live",
    muted: false,
    stopped: false,
    getSettings() {
      return { deviceId: "mic-123", sampleRate: 48000, channelCount: 1 };
    },
    stop() {
      this.stopped = true;
      this.readyState = "ended";
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((item) => item !== fn)
      );
    },
    emit(type) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
}

function makeFakeStream(track) {
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };
}

test("falls back cleanly to raw stream when AudioContext is unavailable", async () => {
  const { conditionFarFieldStream } = await import(
    "../../src/helpers/farFieldAudioConditioner.js"
  );
  const rawTrack = makeFakeTrack();
  const rawStream = makeFakeStream(rawTrack);

  const result = conditionFarFieldStream(rawStream, { AudioContextCtor: null });
  assert.equal(result, rawStream);
  assert.equal(rawTrack.stopped, false);
});

test("builds high-pass -> pre-gain -> compressor chain and forwards stop/metadata", async () => {
  const { conditionFarFieldStream, FAR_FIELD_CONDITIONER_DEFAULTS } = await import(
    "../../src/helpers/farFieldAudioConditioner.js"
  );

  const connections = [];
  const outTrack = makeFakeTrack("MediaStreamDestination");
  const outStream = makeFakeStream(outTrack);
  let ctxClosed = false;
  let hpNode = null;
  let gainNode = null;
  let compNode = null;

  class FakeAudioContext {
    constructor() {
      this.state = "running";
    }
    createMediaStreamSource(stream) {
      return {
        kind: "source",
        stream,
        connect(target) {
          connections.push(["source", target.kind]);
        },
        disconnect() {},
      };
    }
    createBiquadFilter() {
      hpNode = {
        kind: "highpass",
        type: "",
        frequency: { value: 0 },
        Q: { value: 0 },
        connect(target) {
          connections.push(["highpass", target.kind]);
        },
        disconnect() {},
      };
      return hpNode;
    }
    createGain() {
      gainNode = {
        kind: "gain",
        gain: { value: 1 },
        connect(target) {
          connections.push(["gain", target.kind]);
        },
        disconnect() {},
      };
      return gainNode;
    }
    createDynamicsCompressor() {
      compNode = {
        kind: "compressor",
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 1 },
        attack: { value: 0 },
        release: { value: 0 },
        connect(target) {
          connections.push(["compressor", target.kind]);
        },
        disconnect() {},
      };
      return compNode;
    }
    createMediaStreamDestination() {
      return { kind: "destination", stream: outStream };
    }
    close() {
      ctxClosed = true;
      return Promise.resolve();
    }
  }

  const rawTrack = makeFakeTrack("Blue Yeti");
  const rawStream = makeFakeStream(rawTrack);
  const conditioned = conditionFarFieldStream(rawStream, {
    AudioContextCtor: FakeAudioContext,
  });

  assert.equal(conditioned, outStream);
  assert.deepEqual(connections, [
    ["source", "highpass"],
    ["highpass", "gain"],
    ["gain", "compressor"],
    ["compressor", "destination"],
  ]);
  assert.equal(hpNode.type, "highpass");
  assert.equal(hpNode.frequency.value, FAR_FIELD_CONDITIONER_DEFAULTS.highPassHz);
  assert.equal(gainNode.gain.value, FAR_FIELD_CONDITIONER_DEFAULTS.preGainLinear);
  assert.equal(compNode.threshold.value, FAR_FIELD_CONDITIONER_DEFAULTS.compressorThresholdDb);
  assert.equal(compNode.ratio.value, FAR_FIELD_CONDITIONER_DEFAULTS.compressorRatio);

  // Hardware metadata preserved
  const conditionedTrack = conditioned.getAudioTracks()[0];
  assert.equal(conditionedTrack.label, "Blue Yeti");
  assert.equal(conditionedTrack.getSettings().deviceId, "mic-123");

  // Stopping conditioned track tears down hardware track + AudioContext
  conditionedTrack.stop();
  assert.equal(rawTrack.stopped, true);
  assert.equal(ctxClosed, true);
});

test("cleans up AudioContext and ends output track if hardware track disconnects", async () => {
  const { conditionFarFieldStream } = await import(
    "../../src/helpers/farFieldAudioConditioner.js"
  );

  const outTrack = makeFakeTrack("MediaStreamDestination");
  const outStream = makeFakeStream(outTrack);
  let ctxClosed = false;

  class FakeAudioContext {
    constructor() {
      this.state = "running";
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createBiquadFilter() {
      return { type: "", frequency: { value: 0 }, Q: { value: 0 }, connect() {}, disconnect() {} };
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    createDynamicsCompressor() {
      return {
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 1 },
        attack: { value: 0 },
        release: { value: 0 },
        connect() {},
        disconnect() {},
      };
    }
    createMediaStreamDestination() {
      return { stream: outStream };
    }
    close() {
      ctxClosed = true;
      return Promise.resolve();
    }
  }

  const rawTrack = makeFakeTrack("USB Mic");
  const rawStream = makeFakeStream(rawTrack);
  conditionFarFieldStream(rawStream, { AudioContextCtor: FakeAudioContext });

  const { ActiveMicRecoveryController } = await import("../../src/helpers/activeMicRecovery.js");
  const recovery = new ActiveMicRecoveryController({});
  const reasons = [];
  recovery.recover = (reason) => reasons.push(reason);
  await recovery.start(outStream);
  assert.equal(recovery.track, rawTrack);

  rawTrack.emit("ended");
  assert.deepEqual(reasons, ["ended"]);
  recovery.stop();
  assert.equal(outTrack.stopped, true);
  assert.equal(ctxClosed, true);
});
