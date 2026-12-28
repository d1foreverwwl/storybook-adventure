// iPad Safari & Web Browser Voice Bridge for Storybook Learning Adventure
// Captures 16kHz mono 16-bit PCM WAV via Web Audio API and submits directly to Azure Speech Pronunciation Assessment.
(function () {
  if (window.KidWebVoice) return;

  // Tell iPadOS 17+ Safari to play Web Audio loudly even if the Silent bell is toggled!
  function setAudioSession(mode) {
    try {
      if (navigator.audioSession && navigator.audioSession.type !== mode) {
        navigator.audioSession.type = mode;
      }
    } catch (_) {}
  }
  setAudioSession("playback");
  window.addEventListener("pointerdown", () => { if (state === "idle") setAudioSession("playback"); }, { capture: true, passive: true });
  window.addEventListener("touchend", () => { if (state === "idle") setAudioSession("playback"); }, { capture: true, passive: true });

  // Auto-activate fresh PWA updates on iPad Home Screen without manual double-restarts!
  if ("serviceWorker" in navigator) {
    let reloadedForUpdate = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloadedForUpdate) return;
      reloadedForUpdate = true;
      window.location.reload();
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.getRegistrations().then((regs) => {
        regs.forEach((r) => r.update().catch(() => {}));
      }).catch(() => {});
    });
  }

  const TARGET_RATE = 16000;
  const SPEECH_THRESHOLD_DB = -36.0;
  const SILENCE_STOP_SEC = 1.15;
  const MAX_RECORD_SEC = 4.5;

  let audioCtx = null;
  let mediaStream = null;
  let sourceNode = null;
  let procNode = null;
  let silentGain = null;
  let chunks = [];
  let sampleRate = 48000;

  let state = "idle"; // idle | opening | recording | evaluating | done | error
  let rms = 0.0;
  let reason = "";
  let body = "";
  let latencyMs = 0;
  let activeSession = 0;
  let currentCfg = null;
  let heardSpeech = false;
  let silenceSec = 0.0;
  let elapsedSec = 0.0;

  function cleanupAudio() {
    try { if (procNode) { procNode.onaudioprocess = null; procNode.disconnect(); } } catch (_) {}
    try { if (sourceNode) sourceNode.disconnect(); } catch (_) {}
    try { if (silentGain) silentGain.disconnect(); } catch (_) {}
    try {
      if (mediaStream) {
        mediaStream.getTracks().forEach((t) => t.stop());
      }
    } catch (_) {}
    procNode = null;
    sourceNode = null;
    silentGain = null;
    mediaStream = null;
    setAudioSession("playback");
  }

  function mergeAndResampleToWav(floatChunks, srcRate) {
    let total = 0;
    for (let i = 0; i < floatChunks.length; i++) total += floatChunks[i].length;
    if (total <= 0) return null;

    const mono = new Float32Array(total);
    let offset = 0;
    for (let i = 0; i < floatChunks.length; i++) {
      mono.set(floatChunks[i], offset);
      offset += floatChunks[i].length;
    }

    // Trim leading & trailing silence with 150ms margin
    const thresh = 0.015;
    let first = 0;
    while (first < total && Math.abs(mono[first]) < thresh) first++;
    let last = total - 1;
    while (last > first && Math.abs(mono[last]) < thresh) last--;
    if (first >= last) return null;

    const margin = Math.floor(srcRate * 0.15);
    first = Math.max(0, first - margin);
    last = Math.min(total - 1, last + margin);
    const trimmedLen = last - first + 1;

    const outFrames = Math.floor((trimmedLen * TARGET_RATE) / srcRate);
    if (outFrames < 800) return null; // < 50ms audio = too quiet

    const dataSize = outFrames * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    function writeStr(off, s) {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    }
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, TARGET_RATE, true);
    view.setUint32(28, TARGET_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataSize, true);

    const ratio = srcRate / TARGET_RATE;
    for (let o = 0; o < outFrames; o++) {
      const pos = first + o * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, last);
      const frac = pos - i0;
      const s = mono[i0] + (mono[i1] - mono[i0]) * frac;
      const clamped = Math.max(-1, Math.min(1, s));
      view.setInt16(44 + o * 2, Math.round(clamped * 32767), true);
    }
    return new Uint8Array(buffer);
  }

  async function finishAndEvaluate(sessionId) {
    if (sessionId !== activeSession || state !== "recording") return;
    state = "evaluating";
    rms = 0.0;
    const captured = chunks;
    chunks = [];
    cleanupAudio();

    const wavBytes = mergeAndResampleToWav(captured, sampleRate);
    if (!wavBytes) {
      if (sessionId === activeSession) {
        state = "error";
        reason = "too_quiet";
      }
      return;
    }

    const cfg = currentCfg || {};
    const region = (cfg.region || "westus2").trim();
    const key = (cfg.key || "").trim();
    const expected = (cfg.expected || "").trim();
    const taskType = (cfg.task_type || "word").trim();

    const url =
      "https://" +
      region +
      ".stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed";

    const headers = {
      "Ocp-Apim-Subscription-Key": key,
      "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000",
      Accept: "application/json",
    };

    if (taskType === "word" && expected) {
      const pa = JSON.stringify({
        ReferenceText: expected,
        GradingSystem: "HundredMark",
        Granularity: "Phoneme",
        Dimension: "Comprehensive",
      });
      headers["Pronunciation-Assessment"] = btoa(unescape(encodeURIComponent(pa)));
    }

    const t0 = performance.now();
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: headers,
        body: wavBytes,
      });
      const text = await resp.text();
      if (sessionId !== activeSession) return;
      latencyMs = Math.round(performance.now() - t0);
      if (!resp.ok) {
        state = "error";
        reason = "http_" + resp.status;
        return;
      }
      body = text;
      state = "done";
    } catch (e) {
      if (sessionId !== activeSession) return;
      state = "error";
      reason = "network_error";
    }
  }

  window.KidWebVoice = {
    consumeUrlConfig: function () {
      try {
        const h = (window.location.hash || "").replace(/^#/, "");
        if (!h || h.indexOf("azure_key=") === -1) return "";
        const params = new URLSearchParams(h);
        const key = (params.get("azure_key") || "").trim();
        const region = (params.get("azure_region") || "westus2").trim();
        if (!key) return "";
        try {
          window.history.replaceState(null, "", window.location.pathname + window.location.search);
        } catch (_) {}
        return JSON.stringify({ key: key, region: region });
      } catch (_) {
        return "";
      }
    },

    start: function (cfg) {
      activeSession++;
      const sid = activeSession;
      cleanupAudio();
      currentCfg = cfg || {};
      chunks = [];
      rms = 0.0;
      reason = "";
      body = "";
      heardSpeech = false;
      silenceSec = 0.0;
      elapsedSec = 0.0;
      state = "opening";

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        state = "error";
        reason = "https_required";
        return;
      }

      // Create/resume AudioContext synchronously inside the tap user gesture (required on iOS Safari!)
      setAudioSession("play-and-record");
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!audioCtx) {
        audioCtx = new AudioCtx();
      }
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }

      navigator.mediaDevices
        .getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
        })
        .then((stream) => {
          if (sid !== activeSession) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          mediaStream = stream;
          sampleRate = audioCtx.sampleRate || 48000;
          sourceNode = audioCtx.createMediaStreamSource(stream);
          procNode = audioCtx.createScriptProcessor(4096, 1, 1);
          silentGain = audioCtx.createGain();
          silentGain.gain.value = 0;

          procNode.onaudioprocess = function (ev) {
            if (sid !== activeSession || state !== "recording") return;
            const input = ev.inputBuffer.getChannelData(0);
            const copy = new Float32Array(input.length);
            let peak = 0.0;
            for (let i = 0; i < input.length; i++) {
              const v = input[i];
              copy[i] = v;
              const av = Math.abs(v);
              if (av > peak) peak = av;
            }
            chunks.push(copy);

            const peakDb = peak > 1e-6 ? 20.0 * Math.log10(peak) : -100.0;
            rms = Math.max(0.0, Math.min(1.0, (peakDb + 55.0) / 50.0));

            const dt = input.length / sampleRate;
            elapsedSec += dt;
            if (peakDb > SPEECH_THRESHOLD_DB) {
              heardSpeech = true;
              silenceSec = 0.0;
            } else if (heardSpeech) {
              silenceSec += dt;
            }

            if ((heardSpeech && silenceSec >= SILENCE_STOP_SEC) || elapsedSec >= MAX_RECORD_SEC) {
              finishAndEvaluate(sid);
            }
          };

          sourceNode.connect(procNode);
          procNode.connect(silentGain);
          silentGain.connect(audioCtx.destination);
          state = "recording";
        })
        .catch(() => {
          if (sid !== activeSession) return;
          state = "error";
          reason = "permission_needed";
        });
    },

    stop: function () {
      if (state === "recording") {
        finishAndEvaluate(activeSession);
      }
    },

    cancel: function () {
      activeSession++;
      cleanupAudio();
      chunks = [];
      state = "idle";
      rms = 0.0;
    },

    poll: function () {
      const out = { state: state, rms: rms, reason: reason, body: body, latency_ms: latencyMs };
      if (state === "done" || state === "error") {
        state = "idle";
        body = "";
        reason = "";
      }
      return JSON.stringify(out);
    },
  };
})();
