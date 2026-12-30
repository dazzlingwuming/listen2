/* eslint-env node */
/* eslint-disable class-methods-use-this, max-classes-per-file, no-console, no-underscore-dangle */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function flushPromises() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createHarness(options = {}) {
  const filename = path.join(__dirname, '..', 'js', 'audio_visualizer.js');
  const source = fs.readFileSync(filename, 'utf8');
  const timers = new Map();
  const audioContexts = [];
  let nextTimerId = 1;
  let audioContext = null;

  class MockSource {
    constructor() {
      this.connections = [];
      this.connectionRecords = [];
    }

    connect(target, output, input) {
      if (target && target.failConnect) {
        throw target.failConnect;
      }
      this.connections.push(target);
      this.connectionRecords.push({ target, output, input });
    }

    disconnect() {}
  }

  class MockAnalyser extends MockSource {
    constructor() {
      super();
      this.frequencyBinCount = 1024;
      this.fftSize = 0;
    }

    getByteFrequencyData() {}

    getByteTimeDomainData() {}
  }

  class MockGain extends MockSource {
    constructor() {
      super();
      this.gain = {
        value: 1,
        calls: [],
        cancelScheduledValues(time) {
          this.calls.push(['cancel', time]);
        },
        setValueAtTime(value, time) {
          this.value = value;
          this.calls.push(['set', value, time]);
        },
        linearRampToValueAtTime(value, time) {
          this.value = value;
          this.calls.push(['ramp', value, time]);
        },
      };
    }
  }

  class MockEffectNode extends MockSource {
    constructor() {
      super();
      const parameter = () => ({
        value: 0,
        calls: [],
        cancelScheduledValues() {},
        setValueAtTime(value) {
          this.value = value;
          this.calls.push(value);
        },
        linearRampToValueAtTime(value) {
          this.value = value;
          this.calls.push(value);
        },
      });
      this.delayTime = parameter();
      this.frequency = parameter();
      this.gain = parameter();
      this.Q = parameter();
      this.threshold = parameter();
      this.knee = parameter();
      this.ratio = parameter();
      this.attack = parameter();
      this.release = parameter();
    }
  }

  class MockAudioContext {
    constructor() {
      this.state = options.initialState || 'suspended';
      this.destination = {
        failConnect: options.destinationConnectError || null,
      };
      this.sampleRate = 48000;
      this.resumeCalls = 0;
      this.listeners = new Map();
      this.sources = [];
      this.gains = [];
      this.delays = [];
      this.shapers = [];
      this.splitters = [];
      this.mergers = [];
      if (options.disableGain) {
        this.createGain = undefined;
      }
      if (!options.spatialNodes) {
        this.createWaveShaper = undefined;
      }
      audioContext = this;
      audioContexts.push(this);
    }

    addEventListener(event, callback) {
      this.listeners.set(event, callback);
    }

    removeEventListener(event, callback) {
      if (this.listeners.get(event) === callback) {
        this.listeners.delete(event);
      }
    }

    createAnalyser() {
      return new MockAnalyser();
    }

    createMediaElementSource() {
      const mediaSource = new MockSource();
      this.sources.push(mediaSource);
      return mediaSource;
    }

    createGain() {
      const gain = new MockGain();
      this.gains.push(gain);
      return gain;
    }

    createBiquadFilter() {
      return new MockEffectNode();
    }

    createWaveShaper() {
      const shaper = new MockEffectNode();
      this.shapers.push(shaper);
      return shaper;
    }

    createDynamicsCompressor() {
      return new MockEffectNode();
    }

    createChannelSplitter() {
      if (!options.spatialNodes) throw new Error('spatial nodes disabled');
      const splitter = new MockEffectNode();
      this.splitters.push(splitter);
      return splitter;
    }

    createChannelMerger() {
      if (!options.spatialNodes) throw new Error('spatial nodes disabled');
      const merger = new MockEffectNode();
      this.mergers.push(merger);
      return merger;
    }

    createDelay() {
      if (!options.spatialNodes) throw new Error('spatial nodes disabled');
      const delay = new MockEffectNode();
      this.delays.push(delay);
      return delay;
    }

    resume() {
      this.resumeCalls += 1;
      if (options.resume) {
        return options.resume(this);
      }
      this.setState('running');
      return Promise.resolve();
    }

    setState(nextState) {
      this.state = nextState;
      const listener = this.listeners.get('statechange');
      if (listener) {
        listener();
      }
    }
  }

  const angularModule = {
    directive() {
      return angularModule;
    },
  };
  const window = {
    AudioContext: MockAudioContext,
    angular: undefined,
    clearTimeout(id) {
      timers.delete(id);
    },
    setTimeout(callback, delay) {
      const id = nextTimerId;
      nextTimerId += 1;
      timers.set(id, { callback, delay });
      return id;
    },
  };
  const context = {
    Float32Array,
    Promise,
    URL,
    Uint8Array,
    angular: {
      module() {
        return angularModule;
      },
    },
    console,
    process: {
      versions: options.electron === false ? {} : { electron: 'test' },
    },
    window,
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename });

  const node = {
    crossOrigin: 'anonymous',
    currentSrc: 'https://cdn.example/audio.m4s?token=secret',
    pause() {},
    play() {},
  };
  const howl = {
    _sounds: [{ _node: node, _paused: false }],
    _webAudio: false,
  };

  return {
    context: () => audioContext,
    contexts: () => audioContexts.slice(),
    debug() {
      return window.Listen1AudioAnalysis.debug();
    },
    ensureOutput() {
      return window.Listen1AudioAnalysis.ensureOutput(howl);
    },
    getEffectState() {
      return window.Listen1AudioAnalysis.getEffectState();
    },
    setTrackGain(value) {
      howl._listen1TrackGain = value;
    },
    setEffectPreset(preset) {
      return window.Listen1AudioAnalysis.setEffectPreset(preset);
    },
    runNextTimer() {
      const entry = timers.entries().next().value;
      if (!entry) {
        return false;
      }
      const [id, timer] = entry;
      timers.delete(id);
      timer.callback();
      return true;
    },
    timerCount() {
      return timers.size;
    },
  };
}

async function run() {
  {
    const harness = createHarness({ spatialNodes: true });
    assert.strictEqual(harness.ensureOutput(), true);
    assert.strictEqual(
      harness.context().shapers.length,
      0,
      'original must remain a true pass-through without a limiter'
    );
    const state = harness.setEffectPreset('immersive-3d');
    assert.strictEqual(state.ok, true);
    assert.strictEqual(state.preset, 'immersive-3d');
    assert.strictEqual(harness.context().delays.length, 2);
    assert.strictEqual(
      harness.context().delays[0].delayTime.value,
      harness.context().delays[1].delayTime.value,
      '3D crossfeed delays must remain symmetric'
    );
    assert.strictEqual(
      harness.context().delays[0].delayTime.calls.length,
      1,
      'a newly connected delay must start at its target without ramping from zero'
    );
    const stereoUpmix = harness
      .context()
      .gains.find((gain) => gain.channelCountMode === 'explicit');
    assert.ok(stereoUpmix, '3D must force a safe mono-to-stereo up-mix');
    assert.strictEqual(stereoUpmix.channelCount, 2);
    assert.strictEqual(stereoUpmix.channelInterpretation, 'speakers');
    const crossfeedGains = harness
      .context()
      .gains.filter((gain) => gain.gain.value === -0.08);
    assert.strictEqual(crossfeedGains.length, 2);
    crossfeedGains.forEach((gain) => {
      assert.deepStrictEqual(
        gain.gain.calls,
        [
          ['cancel', 0],
          ['set', -0.08, 0],
        ],
        'new crossfeed gains must never ramp from the +1 default'
      );
    });
    const splitter = harness.context().splitters[0];
    const merger = harness.context().mergers[0];
    const routeFromSplitter = (output) =>
      splitter.connectionRecords.filter((record) => record.output === output);
    [0, 1].forEach((output) => {
      const routes = routeFromSplitter(output);
      assert.strictEqual(
        routes.length,
        2,
        'each input channel needs direct and cross routes'
      );
      const direct = routes.find(
        (route) => route.target.gain && !route.target.delayTime
      );
      const delayed = routes.find((route) => route.target.delayTime);
      assert.ok(direct && delayed);
      assert.deepStrictEqual(direct.target.connectionRecords[0], {
        target: merger,
        output: 0,
        input: output,
      });
      const filter = delayed.target.connectionRecords[0].target;
      const crossfeed = filter.connectionRecords[0].target;
      assert.deepStrictEqual(crossfeed.connectionRecords[0], {
        target: merger,
        output: 0,
        input: output === 0 ? 1 : 0,
      });
    });
    assert.strictEqual(harness.context().shapers.length, 1);
    assert.ok(
      Math.abs(harness.context().shapers[0].curve[1536] - 0.5) < 1e-6,
      'the safety limiter must preserve ordinary signal levels'
    );
    assert.ok(
      harness.context().shapers[0].curve[2048] <= 0.981,
      'the safety limiter must reduce full-scale peaks instead of boosting them'
    );
    [0.91, 0.95].forEach((input) => {
      const index = Math.round(((input + 1) / 2) * 2048);
      const sampledInput = (index / 2048) * 2 - 1;
      assert.ok(
        harness.context().shapers[0].curve[index] <= sampledInput,
        'the soft knee must never expand near-peak samples'
      );
      assert.ok(
        Math.abs(
          harness.context().shapers[0].curve[2048 - index] +
            harness.context().shapers[0].curve[index]
        ) < 1e-6,
        'the limiter curve must remain odd-symmetric'
      );
    });
  }

  {
    const harness = createHarness();
    assert.strictEqual(harness.ensureOutput(), true);
    await flushPromises();
    assert.strictEqual(harness.context().state, 'running');
    assert.strictEqual(harness.debug().output.status, 'running');
    assert.strictEqual(harness.debug().output.attempts, 0);
    assert.strictEqual(harness.debug().source, 'https://cdn.example/audio.m4s');
    assert.strictEqual(harness.context().sources.length, 1);
    assert.strictEqual(harness.context().gains.length, 2);
    assert.strictEqual(
      harness.context().sources[0].connections[0],
      harness.context().gains[0],
      'the media source must feed the per-track gain node'
    );
    assert.strictEqual(
      harness.context().gains[0].connections[0],
      harness.context().gains[1],
      'the loudness gain must feed the effect-chain input'
    );
    assert.strictEqual(
      harness
        .context()
        .gains[1].connections.filter(
          (target) => target === harness.context().destination
        ).length,
      1,
      'the audible output must be connected once'
    );
    harness.setTrackGain(10 ** (6 / 20));
    harness.ensureOutput();
    assert.ok(
      harness
        .context()
        .gains[0].gain.calls.some((call) => call[0] === 'ramp' && call[1] > 1),
      'positive per-track gain must use a short AudioParam ramp'
    );
    harness.setTrackGain(10 ** (-6 / 20));
    harness.ensureOutput();
    assert.ok(
      harness
        .context()
        .gains[0].gain.calls.some((call) => call[0] === 'ramp' && call[1] < 1),
      'negative per-track gain must use the same output node'
    );
    assert.strictEqual(
      harness
        .context()
        .gains[1].connections.filter(
          (target) => target !== harness.context().destination
        ).length,
      1,
      'repeated output preparation must not duplicate the analyser branch'
    );
    const degraded3d = harness.setEffectPreset('immersive-3d');
    assert.strictEqual(degraded3d.degraded, true);
    assert.strictEqual(degraded3d.preset, 'original');
    assert.strictEqual(
      harness.getEffectState().error,
      'effect-unavailable',
      'missing symmetric spatial nodes must explicitly fall back to original'
    );
  }

  {
    const harness = createHarness();
    harness.ensureOutput();
    await flushPromises();
    const context = harness.context();
    context.setState('interrupted');
    await flushPromises();
    assert.strictEqual(context.state, 'running');
    assert.ok(context.resumeCalls >= 2);
    assert.strictEqual(harness.debug().output.status, 'running');
  }

  {
    const harness = createHarness({
      resume() {
        return Promise.reject(new Error('temporary output failure'));
      },
    });
    harness.ensureOutput();
    for (let index = 0; index < 8; index += 1) {
      // Let a rejected resume queue its bounded retry, then execute it.
      // More iterations than necessary prove no fourth retry is introduced.
      // eslint-disable-next-line no-await-in-loop
      await flushPromises();
      harness.runNextTimer();
    }
    await flushPromises();
    assert.strictEqual(harness.context().resumeCalls, 3);
    assert.strictEqual(harness.timerCount(), 0);
    assert.strictEqual(
      harness.debug().output.failure.stage,
      'resume-exhausted'
    );
    assert.strictEqual(harness.debug().output.hint, 'recreate-media-element');
  }

  {
    const harness = createHarness({ initialState: 'running' });
    harness.ensureOutput();
    const firstContext = harness.context();
    firstContext.setState('closed');
    assert.strictEqual(firstContext.resumeCalls, 0);
    assert.strictEqual(harness.debug().output.failure.stage, 'context-closed');
    assert.strictEqual(harness.debug().output.hint, 'recreate-media-element');
    assert.strictEqual(harness.ensureOutput(), false);
    assert.strictEqual(harness.contexts().length, 2);
    assert.strictEqual(firstContext.listeners.has('statechange'), false);
  }

  {
    const harness = createHarness({
      destinationConnectError: new Error(
        'https://signed.example/audio?secret=1'
      ),
    });
    assert.strictEqual(harness.ensureOutput(), false);
    assert.strictEqual(
      harness.debug().output.failure.stage,
      'connect-destination'
    );
    assert.strictEqual(
      harness.debug().output.failure.message.includes('signed.example'),
      false
    );
    assert.strictEqual(harness.debug().output.hint, 'recreate-media-element');
  }

  {
    const harness = createHarness({ disableGain: true });
    assert.strictEqual(harness.ensureOutput(), false);
    assert.strictEqual(
      harness.debug().output.hint,
      'recreate-media-element',
      'a missing GainNode implementation must use the existing rebuild path'
    );
    assert.strictEqual(
      harness.context().sources.length,
      0,
      'the native media route must remain untouched when GainNode is unavailable'
    );
  }

  {
    const harness = createHarness({ electron: false });
    assert.strictEqual(harness.ensureOutput(), false);
    assert.strictEqual(harness.debug().output.status, 'native');
    assert.strictEqual(harness.debug().output.failure, null);
  }

  {
    // Real-time adaptive loudness leveling for uncached loud/quiet tracks.
    const filename = path.join(__dirname, '..', 'js', 'audio_visualizer.js');
    const source = fs.readFileSync(filename, 'utf8');
    let currentAmplitude = 0.72; // Loud -3 dBFS source
    let currentAppliedGain = 1;
    let fakeNow = 1000;
    const intervals = new Map();
    let nextInterval = 1;
    class LevelMockNode {
      connect() {}
      disconnect() {}
    }
    class LevelMockAnalyser extends LevelMockNode {
      constructor() {
        super();
        this.frequencyBinCount = 1024;
        this.fftSize = 2048;
      }
      getByteFrequencyData() {}
      getByteTimeDomainData() {}
      getFloatTimeDomainData(target) {
        const effectiveAmp = currentAmplitude * currentAppliedGain;
        for (let i = 0; i < target.length; i += 1) {
          target[i] = effectiveAmp * Math.sin((2 * Math.PI * 997 * i) / 48000);
        }
      }
    }
    class LevelMockGain extends LevelMockNode {
      constructor(trackGain) {
        super();
        const self = this;
        this.gain = {
          value: 1,
          cancelScheduledValues() {},
          setValueAtTime(v) {
            this.value = v;
            if (trackGain) currentAppliedGain = v;
          },
          linearRampToValueAtTime(v) {
            this.value = v;
            if (trackGain) currentAppliedGain = v;
          },
        };
        this._isTrackGain = trackGain;
      }
    }
    let gainIndex = 0;
    class LevelMockContext {
      constructor() {
        this.state = 'running';
        this.currentTime = 0;
        this.sampleRate = 48000;
        this.destination = {};
      }
      addEventListener() {}
      createAnalyser() {
        return new LevelMockAnalyser();
      }
      createMediaElementSource() {
        return new LevelMockNode();
      }
      createGain() {
        const isTrack = gainIndex === 0;
        gainIndex += 1;
        return new LevelMockGain(isTrack);
      }
      resume() {
        return Promise.resolve();
      }
    }
    const angularModule = { directive: () => angularModule };
    const win = {
      AudioContext: LevelMockContext,
      performance: { now: () => fakeNow },
      setTimeout,
      clearTimeout,
      setInterval(cb) {
        const id = nextInterval++;
        intervals.set(id, cb);
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
    };
    const ctx = {
      Float32Array,
      Uint8Array,
      Promise,
      URL,
      angular: { module: () => angularModule },
      console,
      process: { versions: { electron: 'test' } },
      window: win,
    };
    vm.createContext(ctx);
    vm.runInContext(source, ctx, { filename });
    const api = win.Listen1AudioAnalysis;
    api.setLoudnessNormalizationEnabled(true);
    const loudNode = {
      currentSrc: 'https://cdn.example/loud.m4s',
      paused: false,
      ended: false,
      play() {},
      pause() {},
    };
    const loudHowl = {
      _sounds: [{ _node: loudNode, _paused: false }],
      _webAudio: false,
      _listen1TrackId: 'bitrack_v_loud-1',
      _listen1NormalizationEnabled: true,
    };
    assert.strictEqual(api.ensureOutput(loudHowl), true);
    assert.ok(
      api.getLoudnessState().appliedGain < 0.75,
      'uncached tracks must start with protective headroom instead of 1.0'
    );
    for (let step = 0; step < 30; step += 1) {
      fakeNow += 50;
      api.stepAdaptiveLoudness(50);
    }
    const loudSettledGain = api.getLoudnessState().appliedGain;
    assert.ok(
      loudSettledGain < 0.45,
      `loud track must be attenuated smoothly (got ${loudSettledGain})`
    );

    // Switch to a very quiet uncached Bilibili track (0.045 amplitude)
    gainIndex = 0;
    currentAmplitude = 0.045;
    currentAppliedGain = 1;
    const quietNode = {
      currentSrc: 'https://cdn.example/quiet.m4s',
      paused: false,
      ended: false,
      play() {},
      pause() {},
    };
    const quietHowl = {
      _sounds: [{ _node: quietNode, _paused: false }],
      _webAudio: false,
      _listen1TrackId: 'bitrack_v_quiet-1',
      _listen1NormalizationEnabled: true,
    };
    assert.strictEqual(api.ensureOutput(quietHowl), true);
    for (let step = 0; step < 60; step += 1) {
      fakeNow += 50;
      api.stepAdaptiveLoudness(50);
    }
    const quietSettledGain = api.getLoudnessState().appliedGain;
    assert.ok(
      quietSettledGain > 1.8,
      `quiet track must be boosted smoothly (got ${quietSettledGain})`
    );
    const loudEffective = 0.72 * loudSettledGain;
    const quietEffective = 0.045 * quietSettledGain;
    assert.ok(
      Math.abs(20 * Math.log10(loudEffective / quietEffective)) < 3.5,
      `quiet and loud tracks must converge within 3.5 dB (ratio ${loudEffective / quietEffective})`
    );

    // Regression 1: Dynamic music (quiet verses, loud chorus, vocal pauses,
    // snare spikes, plus 1-tick post-gain analyser lag) must NOT pump mid-song!
    let laggedGain = 0.72;
    const origGetFloat = LevelMockAnalyser.prototype.getFloatTimeDomainData;
    LevelMockAnalyser.prototype.getFloatTimeDomainData = function getLaggedFloat(target) {
      const effectiveAmp = currentAmplitude * laggedGain;
      laggedGain = currentAppliedGain;
      for (let i = 0; i < target.length; i += 1) {
        target[i] = effectiveAmp * Math.sin((2 * Math.PI * 997 * i) / 48000);
      }
    };
    gainIndex = 0;
    currentAmplitude = 0.24;
    currentAppliedGain = 0.72;
    laggedGain = 0.72;
    const dynNode = {
      currentSrc: 'https://cdn.example/dynamic-pop.m4s',
      paused: false,
      ended: false,
      play() {},
      pause() {},
    };
    const dynHowl = {
      _sounds: [{ _node: dynNode, _paused: false }],
      _webAudio: false,
      _listen1TrackId: 'bitrack_v_dynamic-1',
      _listen1NormalizationEnabled: true,
    };
    assert.strictEqual(api.ensureOutput(dynHowl), true);
    // First 4 seconds: normal verse/chorus settle
    for (let step = 0; step < 80; step += 1) {
      currentAmplitude = step % 20 < 10 ? 0.24 : 0.34;
      fakeNow += 50;
      api.stepAdaptiveLoudness(50);
    }
    // Next 20 seconds: alternating quiet verse, vocal pauses, loud chorus + drum spikes
    let minPostSettleGain = Infinity;
    let maxPostSettleGain = 0;
    for (let step = 0; step < 400; step += 1) {
      const phase = step % 100;
      if (phase < 10) currentAmplitude = 0.004; // silent breath / gap
      else if (phase < 45) currentAmplitude = 0.14; // quiet verse (-6 dB)
      else if (phase === 50 || phase === 65 || phase === 80) currentAmplitude = 0.55; // sharp drum hit
      else currentAmplitude = 0.36; // loud chorus
      fakeNow += 50;
      const g = api.stepAdaptiveLoudness(50);
      if (g < minPostSettleGain) minPostSettleGain = g;
      if (g > maxPostSettleGain) maxPostSettleGain = g;
    }
    LevelMockAnalyser.prototype.getFloatTimeDomainData = origGetFloat;
    const swingDb = 20 * Math.log10(maxPostSettleGain / minPostSettleGain);
    assert.ok(
      swingDb < 1.2,
      `settled track gain must stay rock-steady without pumping (got ${swingDb.toFixed(2)} dB swing: ${minPostSettleGain.toFixed(3)}..${maxPostSettleGain.toFixed(3)})`
    );

    // Regression 2: Offline-analyzed high-crest track must stay pure offline-static
    // (no peakDuck pumping loop, no active polling interval).
    gainIndex = 0;
    currentAmplitude = 0.95;
    currentAppliedGain = 1;
    const offlineNode = {
      currentSrc: 'listen2-cache://audio/high-crest',
      paused: false,
      ended: false,
      play() {},
      pause() {},
    };
    const offlineHowl = {
      _sounds: [{ _node: offlineNode, _paused: false }],
      _webAudio: false,
      _listen1TrackId: 'bitrack_v_offline-1',
      _listen1TrackGain: 10 ** (1 / 20),
      _listen1Loudness: {
        integratedLufs: -20,
        truePeakDbtp: -2,
      },
      _listen1NormalizationEnabled: true,
    };
    assert.strictEqual(api.ensureOutput(offlineHowl), true);
    assert.strictEqual(
      api.getLoudnessState().mode,
      'offline-static',
      'offline-analyzed tracks must use pure constant offline-static gain without peak-duck pumping'
    );
    assert.strictEqual(
      intervals.size,
      0,
      'offline-static tracks must not run a polling leveler interval'
    );
    const offlineBefore = api.getLoudnessState().appliedGain;
    for (let step = 0; step < 30; step += 1) {
      fakeNow += 50;
      api.stepAdaptiveLoudness(50);
    }
    assert.strictEqual(
      api.getLoudnessState().appliedGain,
      offlineBefore,
      'offline-static gain must remain strictly constant across loud transients'
    );

    api.setLoudnessNormalizationEnabled(false);
    assert.strictEqual(intervals.size, 0, 'disabling must clear the leveler interval');
  }

  console.log('audio_visualizer_output_recovery.test.js: passed');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
