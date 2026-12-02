import { useEffect, useImperativeHandle, useRef, useState, forwardRef } from "react";
import { loadBonkCore } from "../core/physics-loader.js";
import { normalizeReplay } from "../core/decode.js";
import { makeStudioMotion } from "./studioMotion.js";
import {captureStudioAudio} from "./studioAudio.js";
import { createInputResolver } from "../core/inputs.js";
import { Muxer, ArrayBufferTarget } from "mp4-muxer";
import { GIFEncoder, quantize, applyPalette } from "gifenc";
import {
  prepareExportAudio,
  createSoundRecorder,
  mixSounds,
  encodeAudio,
  SAMPLE_RATE,
} from "./exportAudio.js";
import { isValidAvcC, repairAvcC } from "./avcConfig.js";

const STEP_DURATION = 30;
const STEPS_PER_SEC = 30;
const SPEEDS = [0.5, 1, 1.5, 2];

// 4.2 → "0:04"
function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const ReplayPlayer = forwardRef(function ReplayPlayer({
  blob,
  box2d,
  decodeReplayData,
  width = 730,
  height = 500,
  fullscreenTargetId,
  onExportStateChange,
  // Start paused by default so viewers press play themselves; a shared link
  // can open at a moment via initialTime (seconds).
  autoplay = false,
  initialTime = 0,
}, ref) {
  const playerRootRef = useRef(null);
  const containerRef = useRef(null);
  const engine = useRef(null);
  const hideTimer = useRef(null);

  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(autoplay);
  const playingRef = useRef(autoplay);
  playingRef.current = playing;
  // Playback speed: multiplies how fast the playhead advances per frame.
  const [rate, setRate] = useState(1);
  const [step, setStep] = useState(0);
  const [endStep, setEndStep] = useState(1);
  const [exporting, setExporting] = useState(false); // legacy webm fallback path
  const [exportPct, setExportPct] = useState(null); // null = not exporting (mp4 path)
  const [gifExportPct, setGifExportPct] = useState(null); // null = not exporting (gif path)
  const [nativeFs, setNativeFs] = useState(false);
  // iPhone Safari has no element fullscreen API (only <video> can go
  // fullscreen), so there we fake it: the player shell is pinned over the
  // whole viewport with CSS (.is-pseudo-fs). Everything downstream treats
  // both kinds the same through `isFs`.
  const [pseudoFs, setPseudoFs] = useState(false);
  const isFs = nativeFs || pseudoFs;
  const [controlsVisible, setControlsVisible] = useState(true);

  // On-screen player size when not fullscreen: the native width x height,
  // shrunk to fit narrower containers (phones) with the same aspect ratio.
  // Bonk renders natively at whatever size we feed it, so this stays sharp.
  const [box, setBox] = useState({ w: width, h: height });
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : width,
    h: typeof window !== "undefined" ? window.innerHeight : height,
  }));

  // ── Track fullscreen state ────────────────────────────────────────────────
  useEffect(() => {
    const onFsChange = () => setNativeFs(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  // ── Fit the player to its container's width ───────────────────────────────
  useEffect(() => {
    const parent = playerRootRef.current?.parentElement;
    if (!parent) return;

    const fit = () => {
      const avail = Math.floor(parent.clientWidth);
      if (!avail) return;
      const w = Math.min(width, avail);
      const h = Math.round((w * height) / width);
      setBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };

    fit();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", fit);
      return () => window.removeEventListener("resize", fit);
    }
    const ro = new ResizeObserver(fit);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [width, height]);

  // ── Follow the viewport while fullscreen (phone rotation, URL bar) ────────
  useEffect(() => {
    if (!isFs) return;
    const onResize = () =>
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    onResize();
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, [isFs]);

  // ── Pseudo-fullscreen: pin the shell over the page, lock page scroll ──────
  useEffect(() => {
    if (!pseudoFs) return;
    const target =
      document.getElementById(fullscreenTargetId) || playerRootRef.current;
    target?.classList.add("is-pseudo-fs");
    document.body.classList.add("no-scroll");
    const onKey = (ev) => {
      if (ev.key === "Escape") setPseudoFs(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      target?.classList.remove("is-pseudo-fs");
      document.body.classList.remove("no-scroll");
      window.removeEventListener("keydown", onKey);
    };
  }, [pseudoFs, fullscreenTargetId]);

  // ── Feed bonk the real on-screen size so it renders natively (no CSS upscale).
  //    Bonk's resizeRenderer() reads domContainer.offsetWidth/offsetHeight, fits a
  //    1.46 rectangle, and draws everything vector-scaled by scaleRatio — exactly
  //    how bonk.io stays sharp. We just mutate the size it reads and repaint.
  useEffect(() => {
    const e = engine.current;
    if (!ready || !e?.sizeRef) return;

    if (isFs) {
      e.sizeRef.w = viewport.w;
      e.sizeRef.h = viewport.h;
    } else {
      e.sizeRef.w = box.w;
      e.sizeRef.h = box.h;
    }

    // Repaint the current frame so bonk re-reads offsetWidth and resizes even
    // when the replay is paused (the render() path detects the size change).
    renderAt(Math.floor(e.playhead || 0));
  }, [isFs, ready, box, viewport]);

  // ── YouTube-style show-on-hover, hide-on-leave controls ───────────────────
  // Applies in both windowed and fullscreen mode: controls appear on mouse
  // movement over the player and auto-hide after a short idle period, but
  // also hide immediately the moment the mouse actually leaves the player
  // area — in windowed mode especially, the mouse is usually just off doing
  // something else on the page, not idling inside the video, so waiting out
  // the same idle timer there felt sluggish compared to hiding right away.
  useEffect(() => {
    const root = playerRootRef.current;
    // In fullscreen the OS-level fullscreen surface is `fullscreenTargetId`'s
    // element (what requestFullscreen() was actually called on), which can
    // extend beyond this component's own root — track both so movement
    // anywhere in the fullscreen view keeps controls alive.
    const fsShell = isFs ? document.getElementById(fullscreenTargetId) : null;

    // Controls stay up while paused (there's nothing to watch behind them
    // and the viewer is likely about to use them); they only auto-hide
    // during playback.
    const show = () => {
      setControlsVisible(true);
      clearTimeout(hideTimer.current);
      hideTimer.current = setTimeout(() => {
        if (playingRef.current) setControlsVisible(false);
      }, 2500);
    };
    const hideNow = () => {
      clearTimeout(hideTimer.current);
      if (playingRef.current) setControlsVisible(false);
    };

    show();
    root?.addEventListener("mousemove", show);
    root?.addEventListener("mouseleave", hideNow);
    // Touch screens never send mousemove while idle, so any touch on the
    // player brings the controls back too.
    root?.addEventListener("touchstart", show, { passive: true });
    fsShell?.addEventListener("mousemove", show);
    fsShell?.addEventListener("touchstart", show, { passive: true });

    return () => {
      root?.removeEventListener("mousemove", show);
      root?.removeEventListener("mouseleave", hideNow);
      root?.removeEventListener("touchstart", show);
      fsShell?.removeEventListener("mousemove", show);
      fsShell?.removeEventListener("touchstart", show);
      clearTimeout(hideTimer.current);
    };
  }, [isFs, fullscreenTargetId]);

  // Pausing always brings the controls back.
  useEffect(() => {
    if (!playing) setControlsVisible(true);
  }, [playing]);

  // Open at a shared moment (?t=) once the replay is ready.
  useEffect(() => {
    if (!ready || !(initialTime > 0)) return;
    seekToStep(Math.round(initialTime * STEPS_PER_SEC));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  function resetAudio(core) {
    try {
      core?.game?.soundManager?.resetSumVols?.();
    } catch {}

    try {
      globalThis.Howler?.stop?.();
    } catch {}
  }

  function resetReplayToStart({ autoplay = true } = {}) {
    const e = engine.current;
    if (!e) return;

    e.playhead = 0;
    e.playedManualSounds = new Set();

    resetAudio(e.core);

    if (e.core.SoundHandler) {
      e.core.game.soundManager = new e.core.SoundHandler();
    }

    setStep(0);
    setPlaying(autoplay);
    renderAt(0, 0);
  }

  // ── Legacy real-time webm fallback (used only when WebCodecs is missing) ───
  async function exportVisibleReplayVideo() {
    const e = engine.current;
    const canvas = e?.handler?.renderer?.view;

    if (!canvas) {
      alert("No replay canvas found.");
      return;
    }

    if (!canvas.captureStream || typeof MediaRecorder === "undefined") {
      alert("Your browser does not support canvas video export.");
      return;
    }

    setExporting(true);

    try {
      resetReplayToStart({ autoplay: true });

      const stream = canvas.captureStream(60);
      const recorder = new MediaRecorder(stream, {
        mimeType: MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
          ? "video/webm;codecs=vp9"
          : "video/webm",
        videoBitsPerSecond: 12_000_000,
      });

      const chunks = [];

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };

      recorder.onstop = () => {
        const videoBlob = new Blob(chunks, { type: "video/webm" });
        const url = URL.createObjectURL(videoBlob);

        const a = document.createElement("a");
        a.href = url;
        a.download = `bonkverse-replay-${Date.now()}.webm`;
        a.click();

        URL.revokeObjectURL(url);
        setExporting(false);
      };

      recorder.start();

      const durationMs = ((e.replay.es || endStep) / STEPS_PER_SEC) * 1000;

      setTimeout(() => {
        try {
          recorder.stop();
        } catch {
          setExporting(false);
        }

        setPlaying(false);
      }, durationMs + 500);
    } catch (err) {
      console.error("Video export failed:", err);
      setExporting(false);
      alert("Video export failed. Check the console.");
    }
  }

  // ── Offline, high-res mp4 export on a fully isolated core ──────────────────
  // Does NOT touch the live player: it builds its own bonk core + offscreen
  // renderer, reuses the steps the live engine already simulated, and reports
  // progress. The live replay keeps playing and stays interactive throughout.
  async function exportReplayMp4({
    scale = 2,
    fps = 60,
    bitrate = 16_000_000,
    startStep = 0,
    endStep: clipEnd = null,
    audio = true, // mix the game's sounds into the MP4 (see exportAudio.js)
  } = {}) {
    const e = engine.current;
    if (!e || typeof VideoEncoder === "undefined") {
      return exportVisibleReplayVideo(); // fall back to webm path
    }

    setExportPct(0); // drives progress UI; do NOT pause the live player

    // 1) Make sure every step is simulated once, on the LIVE engine (cheap,
    //    physics only) so we don't simulate the whole replay a second time.
    const es = e.replay.es || e.computed;
    const targetEnd = Math.min(clipEnd ?? es, es);
    ensureSimTo(targetEnd);
    const cap = e.stoppedEarly ? e.computed : Math.min(targetEnd, e.computed);
    const first = Math.max(0, Math.min(startStep, cap));

    const realPerfNow = performance.now.bind(performance);
    const realDateNow = Date.now.bind(Date);

    let core, handler, container, wasMuted;

    try {
      // 2) Fully isolated core — never repoints the live renderer's pointers.
      core = await loadBonkCore({ box2d, headless: false });
      // loadBonkCore caches one core, so the live player shares core.game:
      // remember its mute state and put it back afterwards.
      wasMuted = core.game.mute;
      globalThis.__bonkPatchGame?.(core);
      core.game.mute = true; // silence the export core during the fast render

      // Sound: null when the browser can't encode audio (video only, as before)
      // or when the caller turned it off.
      let sound = null;
      if (audio) {
        try {
          sound = await prepareExportAudio();
          if (!sound) console.warn("MP4 export: this browser can't encode audio; exporting video only.");
        } catch (err) {
          console.warn("MP4 export: audio setup failed; exporting video only.", err);
        }
      }

      const W = Math.round(width * scale),
        H = Math.round(height * scale);

      container = document.createElement("div");
      container.style.cssText = `position:absolute;left:-99999px;top:0;width:${W}px;height:${H}px;`;
      document.body.appendChild(container);
      Object.defineProperty(container, "offsetWidth", { get: () => W });
      Object.defineProperty(container, "offsetHeight", { get: () => H });

      handler = new core.CanvasHandler(container, "replay-export");

      // Rebuild avatars on the export core's Skin class from the raw objects we
      // stashed at setup (the live playerArray now holds live-core Skin
      // instances, which belong to a different core).
      const exportPlayers = e.replay.playerArray.map((p, i) => {
        const clone = { ...p };
        if (e.rawAvatars?.[i] && core.Skin) {
          const skin = new core.Skin();
          skin.fromObject(e.rawAvatars[i]);
          clone.avatar = skin;
        }
        return clone;
      });
      handler.setPlayerArray?.(exportPlayers);

      const exportCanvas = handler.renderer.view;

      // Video chunks are held until the audio is done, so the MP4 only gets
      // an audio track if the audio actually encoded. If anything about the
      // sound fails, the export still succeeds, just silent (as before).
      const videoChunks = [];
      const encoder = new VideoEncoder({
        output: (chunk, meta) => videoChunks.push([chunk, meta]),
        error: (err) => console.error("encoder", err),
      });
      encoder.configure({
        codec: "avc1.640028",
        width: W,
        height: H,
        bitrate,
        framerate: fps,
      });

      // Virtual clock so time-based effects (impact particles) advance exactly
      // one frame per encoded frame instead of by ~0 real compute time.
      const frameMs = 1000 / fps;
      const perfBase = realPerfNow();
      const dateBase = realDateNow();
      performance.now = () => perfBase + (performance.__v ?? 0);
      Date.now = () => dateBase + (performance.__v ?? 0);

      const stepsPerFrame = STEPS_PER_SEC / fps; // 30/60 = 0.5
      const frameDurUs = 1e6 / fps;
      const totalFrames = Math.ceil((cap - first || 1) / stepsPerFrame);

      // Sounds the renderer asks for are recorded with their time in the
      // video. The recorder is only installed for the export's own render
      // calls, so the live player (same core.game) is never recorded and can
      // never replace it mid-export.
      let videoTime = 0;
      const recorder = sound && createSoundRecorder({ now: () => videoTime, buffers: sound.buffers });
      // At fps above 30 a step is drawn more than once. Bonk's own game clears
      // a step's sounds after drawing it, but this player keeps them (for
      // scrubbing), so sounds with no step number (capture zones, map
      // collisions) would play on every draw. Only record a step's first draw.
      const noSound = { playSound() {}, resetSumVols() {} };
      let lastSoundStep = -1;

      for (let f = 0; f < totalFrames; f++) {
        performance.__v = f * frameMs; // virtual time for THIS frame
        videoTime = (f * frameMs) / 1000;
        const playhead = first + f * stepsPerFrame;
        const whole = Math.min(Math.floor(playhead), cap);
        const t = playhead - whole;

        const cur = e.steps[whole];
        if (cur) {
          const prev = e.steps[Math.max(0, whole - 1)] ?? cur;
          const liveSoundManager = core.game.soundManager;
          if (recorder) {
            core.game.soundManager = whole !== lastSoundStep ? recorder : noSound;
            lastSoundStep = whole;
          }
          try {
            handler.render(
              prev,
              cur,
              t,
              e.replay.gameSettings,
              e.resolver.at(whole),
              whole
            );
          } finally {
            core.game.soundManager = liveSoundManager;
          }

          const frame = new VideoFrame(exportCanvas, {
            timestamp: Math.round(f * frameDurUs),
            duration: Math.round(frameDurUs),
          });
          encoder.encode(frame);
          frame.close();
        }

        setExportPct(Math.round((f / totalFrames) * 100));
        if (f % 8 === 0) await new Promise(requestAnimationFrame); // let the live player breathe
      }

      await encoder.flush();

      let audioChunks = null;
      if (sound) {
        try {
          const seconds = (totalFrames * frameMs) / 1000;
          const mix = await mixSounds(recorder.events, sound.buffers, seconds);
          const chunks = [];
          await encodeAudio(mix, sound.codec, (chunk, meta) => chunks.push([chunk, meta]));
          audioChunks = chunks;
          console.info(`MP4 export: ${recorder.events.length} sounds, ${sound.codec.muxer} audio`);
        } catch (err) {
          console.warn("MP4 export: audio failed; exporting video only.", err);
        }
      }

      const muxer = new Muxer({
        target: new ArrayBufferTarget(),
        video: { codec: "avc", width: W, height: H },
        ...(audioChunks && {
          audio: { codec: sound.codec.muxer, numberOfChannels: 2, sampleRate: SAMPLE_RATE },
        }),
        fastStart: "in-memory",
      });
      // Firefox's encoder returns a malformed avcC (decoder config), which
      // makes Android show a black screen. Rebuild it from the keyframe's own
      // SPS/PPS. A valid one (Chrome's) is kept as is. See avcConfig.js.
      for (const entry of videoChunks) {
        const [chunk, meta] = entry;
        const config = meta?.decoderConfig;
        if (!config?.description || isValidAvcC(config.description)) continue;
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        const fixed = repairAvcC(config.description, bytes);
        if (fixed) {
          entry[1] = { ...meta, decoderConfig: { ...config, description: fixed } };
          console.info("MP4 export: repaired the browser's malformed H.264 decoder config");
        } else {
          console.warn("MP4 export: malformed H.264 decoder config; couldn't repair it");
        }
      }
      for (const [chunk, meta] of videoChunks) muxer.addVideoChunk(chunk, meta);
      for (const [chunk, meta] of audioChunks ?? []) muxer.addAudioChunk(chunk, meta);
      muxer.finalize();

      const blob = new Blob([muxer.target.buffer], { type: "video/mp4" });
      // A headless renderer (server/render-video) takes the file here
      // instead of a browser download.
      if (typeof globalThis.__onReplayExport === "function") {
        globalThis.__onReplayExport(blob);
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `bonkverse-replay-${realDateNow()}.mp4`; // real clock for filename
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("MP4 export failed:", err);
      alert("Video export failed. Check the console.");
    } finally {
      performance.now = realPerfNow; // always restore
      Date.now = realDateNow;
      delete performance.__v;
      try {
        handler?.destroy?.();
      } catch {}
      try {
        container?.remove();
      } catch {}
      if (core && wasMuted !== undefined) core.game.mute = wasMuted;
      setExportPct(null);
    }
  }

  // ── Offline GIF export on a fully isolated core ─────────────────────────
  // Same isolation pattern as exportReplayMp4: own core, own offscreen
  // renderer, reuses the steps the live engine already simulated.
  //
  // `startStep`/`endStep` let you export a clip instead of the whole replay;
  // wire these to a second (range) scrubber if you want clip selection in
  // the UI. Left as full-replay by default (endStep = null → export to es).
  async function exportReplayGif({
    scale = 1,
    maxWidth = 720, // downscale only if the native size exceeds this
    fps = 15,
    startStep = 0,
    endStep: clipEnd = null,
  } = {}) {
    const e = engine.current;
    if (!e) return;

    const effectiveScale = Math.min(scale, maxWidth / width);

    setGifExportPct(0);

    const es = e.replay.es || e.computed;
    const targetEnd = Math.min(clipEnd ?? es, es);
    ensureSimTo(targetEnd);
    const cap = e.stoppedEarly ? e.computed : Math.min(targetEnd, e.computed);

    const realPerfNow = performance.now.bind(performance);
    const realDateNow = Date.now.bind(Date);

    let core, handler, container, wasMuted;

    try {
      core = await loadBonkCore({ box2d, headless: false });
      wasMuted = core.game.mute; // shared with the live player; restored below
      globalThis.__bonkPatchGame?.(core);
      core.game.mute = true;

      const W = Math.round(width * effectiveScale),
        H = Math.round(height * effectiveScale);

      container = document.createElement("div");
      container.style.cssText = `position:absolute;left:-99999px;top:0;width:${W}px;height:${H}px;`;
      document.body.appendChild(container);
      Object.defineProperty(container, "offsetWidth", { get: () => W });
      Object.defineProperty(container, "offsetHeight", { get: () => H });

      handler = new core.CanvasHandler(container, "replay-gif-export");

      const exportPlayers = e.replay.playerArray.map((p, i) => {
        const clone = { ...p };
        if (e.rawAvatars?.[i] && core.Skin) {
          const skin = new core.Skin();
          skin.fromObject(e.rawAvatars[i]);
          clone.avatar = skin;
        }
        return clone;
      });
      handler.setPlayerArray?.(exportPlayers);

      const gif = GIFEncoder();

      const frameMs = 1000 / fps;
      const perfBase = realPerfNow();
      const dateBase = realDateNow();
      performance.now = () => perfBase + (performance.__v ?? 0);
      Date.now = () => dateBase + (performance.__v ?? 0);

      const stepsPerFrame = STEPS_PER_SEC / fps;
      const span = cap - startStep;
      const totalFrames = Math.max(1, Math.ceil(span / stepsPerFrame));

      for (let f = 0; f < totalFrames; f++) {
        performance.__v = f * frameMs;
        const playhead = startStep + f * stepsPerFrame;
        const whole = Math.min(Math.floor(playhead), cap);
        const t = playhead - whole;

        const cur = e.steps[whole];
        if (cur) {
          const prev = e.steps[Math.max(0, whole - 1)] ?? cur;
          handler.render(
            prev,
            cur,
            t,
            e.replay.gameSettings,
            e.resolver.at(whole),
            whole
          );

          // extract.canvas() gives a 2D snapshot of the WebGL frame — the
          // renderer view itself is a GL context, so getImageData won't
          // work directly on it.
          const snap = handler.renderer.extract.canvas();
          const ctx2d = snap.getContext("2d");
          const { data } = ctx2d.getImageData(0, 0, W, H);

          const palette = quantize(data, 256);
          const index = applyPalette(data, palette);

          gif.writeFrame(index, W, H, {
            palette,
            delay: frameMs,
            transparent: false,
          });
        }

        setGifExportPct(Math.round((f / totalFrames) * 100));
        if (f % 8 === 0) await new Promise(requestAnimationFrame);
      }

      gif.finish();

      const blob = new Blob([gif.bytes()], { type: "image/gif" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `bonkverse-replay-${realDateNow()}.gif`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("GIF export failed:", err);
      alert("GIF export failed. Check the console.");
    } finally {
      performance.now = realPerfNow;
      Date.now = realDateNow;
      delete performance.__v;
      try {
        handler?.destroy?.();
      } catch {}
      try {
        container?.remove();
      } catch {}
      if (core && wasMuted !== undefined) core.game.mute = wasMuted;
      setGifExportPct(null);
    }
  }

  useEffect(() => {
    let alive = true;

    async function setup() {
      setReady(false);
      setPlaying(autoplay);
      setStep(0);
      setEndStep(1);

      const core = await loadBonkCore({ box2d, headless: false });
      globalThis.__bonkPatchGame?.(core);
      core.game.mute = false;

      resetAudio(core);

      if (core.SoundHandler) {
        core.game.soundManager = new core.SoundHandler();
      }

      const decoded =
        blob instanceof ArrayBuffer || ArrayBuffer.isView(blob)
          ? await decodeReplayData(blob)
          : blob;

      const replay = normalizeReplay(decoded);

      // Stash raw avatar objects BEFORE replacing them with live-core Skin
      // instances — the export core needs to rebuild skins on its own Skin class.
      const rawAvatars = replay.playerArray.map((p) => p?.avatar ?? null);

      for (const p of replay.playerArray) {
        if (p?.avatar && core.Skin) {
          const skin = new core.Skin();
          skin.fromObject(p.avatar);
          p.avatar = skin;
        }
      }

      replay.startingState.rc = (replay.startingState.rc ?? 0) + 1;

      const container = containerRef.current;
      if (!container) throw new Error("Replay container not mounted yet.");

      // Mutable size bonk reads via offsetWidth/offsetHeight. We change w/h on
      // fullscreen and bonk renders natively at that size (see the size effect).
      const sizeRef = { w: width, h: height };
      Object.defineProperty(container, "offsetWidth", {
        configurable: true,
        get: () => sizeRef.w,
      });
      Object.defineProperty(container, "offsetHeight", {
        configurable: true,
        get: () => sizeRef.h,
      });

      const handler = new core.CanvasHandler(container, "replay");
      handler.setPlayerArray?.(replay.playerArray);

      const physics = new core.Physics();
      const resolver = createInputResolver(replay.inputs);

      if (!alive) {
        handler.destroy?.();
        return;
      }

      engine.current = {
        core,
        replay,
        handler,
        physics,
        resolver,
        rawAvatars,
        sizeRef,
        steps: [replay.startingState],
        computed: 0,
        playhead: 0,
        raf: 0,
        last: 0,
        stoppedEarly: false,
      };

      setEndStep(replay.es || 1);
      setReady(true);
    }

    setup().catch((err) => {
      console.error("Replay setup failed:", err);
    });

    return () => {
      alive = false;

      const e = engine.current;
      if (!e) return;

      cancelAnimationFrame(e.raf);
      resetAudio(e.core);

      try {
        e.handler?.renderer?.clear?.();
      } catch {}

      try {
        e.handler?.destroy?.();
      } catch {}

      engine.current = null;
    };
  }, [blob, box2d, decodeReplayData, width, height]);

  function ensureSimTo(target) {
    const e = engine.current;
    if (!e || e.stoppedEarly) return;

    const end = e.replay.es || target;

    while (e.computed < target && e.computed < end) {
      const current = e.steps[e.computed];
      if (!current) break;

      const input = e.resolver.at(e.computed);

      let next;

      try {
        next = e.physics.step(
          current,
          input,
          e.replay.adminInputs[e.computed],
          STEP_DURATION,
          e.replay.gameSettings,
          1
        );
      } catch (err) {
        console.warn("Stopping replay before invalid transition:", {
          step: e.computed,
          error: err,
        });

        e.stoppedEarly = true;
        setEndStep(e.computed);
        setPlaying(false);
        break;
      }

      if (!next) break;

      if (next.rc !== current.rc) {
        console.log("Round transition:", current.rc, "->", next.rc);

        next.dontInterpolate = true;
        e.physics = new e.core.Physics();

        resetAudio(e.core);

        if (e.core.SoundHandler) {
          e.core.game.soundManager = new e.core.SoundHandler();
        }
      }

      e.steps[e.computed + 1] = next;
      e.computed++;
    }
  }

  function renderAt(target, t = 0) {
    const e = engine.current;
    if (!e) return;

    const s = Math.max(0, Math.min(target, e.computed));
    if (!e.steps[s]) return;

    try {
      const prevStep = e.steps[Math.max(0, s - 1)] ?? e.steps[s];
      const currentStep = e.steps[s];

      e.handler.render(
        prevStep,
        currentStep,
        t,
        e.replay.gameSettings,
        e.resolver.at(s),
        s
      );
    } catch (err) {
      console.warn("renderAt skipped bad frame:", {
        step: s,
        error: err,
      });
    }
  }

  useEffect(() => {
    if (!ready) return;

    const e = engine.current;
    if (!e) return;

    e.last = performance.now();

    const tick = (now) => {
      const currentEngine = engine.current;
      if (!currentEngine) return;

      const dt = Math.min(now - currentEngine.last, 100) / 1000;
      currentEngine.last = now;

      if (playing) {
        const effectiveEnd = currentEngine.stoppedEarly
          ? currentEngine.computed
          : currentEngine.replay.es || 0;

        currentEngine.playhead += dt * STEPS_PER_SEC * rate;

        if (currentEngine.playhead >= effectiveEnd) {
          currentEngine.playhead = effectiveEnd;
          setPlaying(false);
        }

        const whole = Math.floor(currentEngine.playhead);

        ensureSimTo(whole + 1);

        if (currentEngine.steps[whole]) {
          renderAt(whole, currentEngine.playhead - whole);
        }

        setStep(whole);
      }

      currentEngine.raf = requestAnimationFrame(tick);
    };

    e.raf = requestAnimationFrame(tick);

    return () => {
      const currentEngine = engine.current;
      if (currentEngine) cancelAnimationFrame(currentEngine.raf);
    };
  }, [ready, playing, rate]);

  function seekToStep(target) {
    const e = engine.current;
    if (!e) return;

    e.playedManualSounds = new Set();

    const clamped = Math.max(0, Math.min(target, endStep));
    e.playhead = clamped;

    resetAudio(e.core);

    if (e.core.SoundHandler) {
      e.core.game.soundManager = new e.core.SoundHandler();
    }

    ensureSimTo(clamped + 1);

    if (e.steps[clamped]) {
      renderAt(clamped, 0);
    }

    setStep(clamped);
    return clamped;
  }

  function onScrub(value) {
    seekToStep(Number(value));
  }

  // Shared by the play/pause button, click-on-video, and the space bar.
  function togglePlayPause() {
    const e = engine.current;
    if (!e || !ready) return;

    if (e.playhead >= (e.replay.es || 0)) {
      resetReplayToStart({ autoplay: true });
      return;
    }

    setPlaying((p) => !p);
  }

  // Frame-by-frame when paused (arrow keys), or a 5s skip when playing —
  // matches the common YouTube-style convention (arrow-skip while playing
  // keeps playing; a single-frame nudge while paused stays paused for
  // precise scrubbing).
  function stepBy(deltaSteps) {
    const e = engine.current;
    if (!e || !ready) return;
    seekToStep(Math.floor(e.playhead ?? step) + deltaSteps);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen?.();
      return;
    }
    if (pseudoFs) {
      setPseudoFs(false);
      return;
    }

    const target =
      document.getElementById(fullscreenTargetId) || containerRef.current;
    if (target?.requestFullscreen && document.fullscreenEnabled !== false) {
      try {
        Promise.resolve(target.requestFullscreen()).catch(() => setPseudoFs(true));
      } catch {
        setPseudoFs(true);
      }
    } else {
      // No element fullscreen (iPhone Safari): fall back to the CSS version.
      setPseudoFs(true);
    }
  }

  // ── Keyboard shortcuts: space (play/pause), arrows (seek/frame-step), f
  //    (fullscreen) — standard video-player conventions. Ignored while a
  //    text input elsewhere on the page has focus, so this doesn't hijack
  //    typing in the search box.
  useEffect(() => {
    function isTypingTarget(el) {
      if (!el) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
    }

    function onKeyDown(ev) {
      if (!ready || isTypingTarget(document.activeElement)) return;

      switch (ev.key) {
        case " ":
        case "Spacebar":
          if (ev.repeat) return; // don't rapid-fire toggle while held
          ev.preventDefault();
          togglePlayPause();
          break;
        case "ArrowRight":
          ev.preventDefault();
          stepBy(playing ? STEPS_PER_SEC * 5 : 1);
          break;
        case "ArrowLeft":
          ev.preventDefault();
          stepBy(playing ? -STEPS_PER_SEC * 5 : -1);
          break;
        case "f":
        case "F":
          if (ev.repeat) return;
          ev.preventDefault();
          toggleFullscreen();
          break;
        default:
          break;
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ready, playing, endStep]);

  const isExporting = exportPct !== null || gifExportPct !== null || exporting;

  // Exposes the two export actions to the parent, which renders their
  // buttons entirely outside this component (see dev.jsx's action-row) —
  // export isn't a video-playback control, so it shouldn't live inside the
  // player's own DOM/visual frame at all. onExportStateChange keeps the
  // parent's button disabled/labeled correctly without needing to lift the
  // underlying export state itself, which is entangled with the internal
  // engine ref.
  async function exportStudioMotion() {
    const e=engine.current;
    if(!e)return;
    try{
      const end=e.replay.es||e.computed;
      if(end>18000)throw new Error("Map Studio motion export supports up to 10 minutes.");
      ensureSimTo(end);
      if(e.computed<1)throw new Error("No simulated motion available.");
      const data=makeStudioMotion(e.replay,e.steps.slice(0,e.computed+1));
      // Export bounded raster artwork, not raw avatar layers or account data.
      for(let i=0;i<data.players.length;i++){
        const avatar=e.rawAvatars?.[i];
        if(!avatar)continue;
        if(Number.isInteger(avatar.bc)&&avatar.bc>=0&&avatar.bc<=0xffffff)data.players[i].baseColor=avatar.bc;
        if(typeof window.renderBonkAvatar!=='function')continue;
        try{
          const skinCanvas=document.createElement('canvas');
          await window.renderBonkAvatar(skinCanvas,avatar,256);
          const image=skinCanvas.toDataURL('image/png');
          if(image.length<=350000)data.players[i].skinImage=image;
        }catch(err){console.warn('Studio skin export unavailable for player',i,err);}
      }
      // Separate renderer prevents export from advancing the visible replay's particles.
      let container,handler;
      try{container=document.createElement('div');container.style.cssText='position:absolute;left:-10000px;top:0;width:730px;height:500px';document.body.append(container);handler=new e.core.CanvasHandler(container,'studio-audio');handler.setPlayerArray?.(e.replay.playerArray);data.audio=await captureStudioAudio({engine:e,handler});}catch(err){console.warn('Studio audio export unavailable',err);}finally{handler?.destroy?.();container?.remove();}
      const blob=new Blob([JSON.stringify(data)],{type:"application/json"});
      if(blob.size>25*1024*1024)throw new Error("Motion export exceeds Map Studio's 25 MB limit.");
      const url=URL.createObjectURL(blob),a=document.createElement("a");
      a.href=url;a.download="replay-motion.bonkreplay";a.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(err){console.error("Map Studio export failed",err);alert(err.message);}
  }
  useImperativeHandle(ref, () => ({
    exportStudioMotion,
    exportMp4: (options) => exportReplayMp4(options),
    exportGif: () => exportReplayGif(),
    // True once the replay is loaded and simulated enough to export.
    isReady: () => ready && !!engine.current,
    // Current playhead in seconds, for "share at this moment" links.
    getTime: () => (engine.current?.playhead ?? 0) / STEPS_PER_SEC,
  }));

  useEffect(() => {
    onExportStateChange?.({ isExporting, exportPct, gifExportPct });
  }, [isExporting, exportPct, gifExportPct]);

  return (
    <div
      className="replay-player"
      ref={playerRootRef}
      style={{
        width: isFs ? `${viewport.w}px` : `${box.w}px`,
        maxWidth: "100%",
        position: "relative", // anchor for the export progress overlay
      }}
    >
      <div
        id="bgreplay"
        ref={containerRef}
        onClick={togglePlayPause}
        title={playing ? "Pause" : "Play"}
        style={{
          width: isFs ? `${viewport.w}px` : `${box.w}px`,
          height: isFs ? `${viewport.h}px` : `${box.h}px`,
          background: isFs ? "#0f172a" : "#102033",
          borderRadius: isFs ? 0 : 8,
          overflow: "hidden",
          position: "relative",
          flex: "0 0 auto",
          cursor: "pointer",
          // bonk renders its canvas at the size we feed via offsetWidth/Height;
          // we just center that canvas. No CSS scaling = no blur.
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      />

      {exportPct !== null && (
        <div className="export-overlay">
          <div className="export-bar">
            <div style={{ width: `${exportPct}%` }} />
          </div>
          <span>Rendering video… {exportPct}%</span>
        </div>
      )}

      {gifExportPct !== null && (
        <div className="export-overlay">
          <div className="export-bar">
            <div style={{ width: `${gifExportPct}%` }} />
          </div>
          <span>Rendering GIF… {gifExportPct}%</span>
        </div>
      )}

      <div
        className={`replay-toolbar ${isFs ? "replay-toolbar--fs" : "replay-toolbar--overlay"} ${
          !controlsVisible ? "replay-toolbar--hidden" : ""
        }`}
      >
        {/* Timeline sits above the buttons, like most video players */}
        <input
          className="scrubber"
          type="range"
          min={0}
          max={endStep}
          value={step}
          onChange={(ev) => onScrub(ev.target.value)}
          disabled={!ready}
          aria-label="Seek"
          aria-valuetext={`${formatClock(step / STEPS_PER_SEC)} of ${formatClock(endStep / STEPS_PER_SEC)}`}
        />

        <div className="toolbar-row">
          <button
            className="icon-btn"
            title={playing ? "Pause (space)" : "Play (space)"}
            aria-label={playing ? "Pause" : "Play"}
            onClick={togglePlayPause}
            disabled={!ready}
          >
            {playing ? "⏸" : "▶"}
          </button>

          <button
            className="icon-btn"
            title="Restart"
            aria-label="Restart"
            onClick={() => resetReplayToStart({ autoplay: true })}
            disabled={!ready}
          >
            ↺
          </button>

          <span className="time-label">
            {formatClock(step / STEPS_PER_SEC)} / {formatClock(endStep / STEPS_PER_SEC)}
          </span>

          <span className="toolbar-spacer" />

          <button
            className="icon-btn icon-btn--text"
            title="Playback speed"
            aria-label={`Playback speed ${rate}×. Change speed`}
            onClick={() => setRate((r) => SPEEDS.at((SPEEDS.indexOf(r) + 1) % SPEEDS.length))}
            disabled={!ready}
          >
            {rate}×
          </button>

          <button
            className="icon-btn"
            title={isFs ? "Exit fullscreen (f)" : "Fullscreen (f)"}
            aria-label={isFs ? "Exit fullscreen" : "Fullscreen"}
            onClick={toggleFullscreen}
            disabled={!ready}
          >
            {isFs ? "✕" : "⛶"}
          </button>
        </div>
      </div>

      {!ready && <div className="player-loading">Loading replay…</div>}
    </div>
  );
});

export default ReplayPlayer;