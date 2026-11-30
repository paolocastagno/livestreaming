/* global shaka */
'use strict';

const video = document.querySelector('#video');
const protocol = document.querySelector('#protocol');
const quality = document.querySelector('#quality');
const state = document.querySelector('#state');
const message = document.querySelector('#message');
let player;
let retryTimer;

const manifests = {
  dash: 'dash/manifest.mpd',
  hls: 'hls/master.m3u8',
};

const urlParams = new URLSearchParams(window.location.search);
const telemetryEnabled = urlParams.get('telemetry') === '1';

function parseBoolParam(name, fallback) {
  const raw = urlParams.get(name);
  if (raw === null) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

function parseNumParam(name, fallback) {
  const raw = urlParams.get(name);
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function formatRate(bits) {
  if (!bits || !Number.isFinite(bits)) return '—';
  return bits >= 1e6 ? `${(bits / 1e6).toFixed(2)} Mb/s` : `${Math.round(bits / 1e3)} kb/s`;
}

function setState(name, text) {
  state.className = `badge ${name}`;
  state.textContent = text;
}

function getBufferAhead() {
  let ahead = 0;
  for (let i = 0; i < video.buffered.length; i += 1) {
    if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) {
      ahead = video.buffered.end(i) - video.currentTime;
    }
  }
  return ahead;
}

// Buffer per traccia (SourceBuffer audio e video separati, Shaka getBufferedInfo): video.buffered e' l'intersezione
// delle tracce. Valore con segno: fine dell'ultimo intervallo iniziato entro la posizione corrente meno la posizione;
// negativo = la riproduzione e' oltre la fine dei dati (es. rinvio dell'underflow video di Chromium con audio attivo).
let telemetryShakaPlayer = null;
function trackAhead(ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return null;
  const t = video.currentTime;
  let ahead = null;
  for (const r of ranges) {
    if (r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.start <= t + 0.1) ahead = r.end - t;
  }
  return ahead;
}
function getTrackAhead() {
  try {
    const info = telemetryShakaPlayer ? telemetryShakaPlayer.getBufferedInfo() : null;
    if (!info) return { audio: null, video: null };
    return { audio: trackAhead(info.audio), video: trackAhead(info.video) };
  } catch (_err) {
    return { audio: null, video: null };
  }
}

function createTelemetryRecorder() {
  if (!telemetryEnabled) {
    return {
      attachPlayer() {},
      instrumentAbr() {},
      markStreamReady() {},
      isReady() { return false; },
      dump() { return null; },
    };
  }
  const anchorEpochMs = Date.now();
  const anchorPerfMs = performance.now();
  const inFlight = new Map();
  const perfEntries = [];
  const usedPerfEntries = new Set();
  const segments = [];
  const manifestEvents = [];
  // durate EXTINF della playlist audio (indice del segmento -> secondi): con AAC le durate alternano e decidono
  // quando la regola di Shaka MAX_RUN_AHEAD_SEGMENTS_ lascia l'audio due segmenti avanti al video
  const audioSegDur = new Map();

  function recordAudioPlaylist(data) {
    try {
      const text = new TextDecoder().decode(data);
      let dur = null;
      for (const line of text.split('\n')) {
        const s = line.trim();
        if (s.startsWith('#EXTINF:')) {
          dur = parseFloat(s.slice(8));
          continue;
        }
        if (dur !== null && s && !s.startsWith('#')) {
          const m = s.match(/(\d+)\.(m4s|ts|mp4)(\?|$)/);
          if (m && Number.isFinite(dur)) audioSegDur.set(Number(m[1]), dur);
          dur = null;
        }
      }
      while (audioSegDur.size > 400) audioSegDur.delete(audioSegDur.keys().next().value);
    } catch (e) {
      // telemetria opzionale: una playlist illeggibile non deve interrompere la sessione
    }
  }
  const stallEvents = [];
  const errors = [];
  // Eventi del player per validare il modello di replay (Mos_NN causal_inference_2, Workstream B2):
  // richieste abbandonate (StreamingEngine.makeAbortDecision_), decisioni ABR con la stima di banda,
  // segmenti audio (pipeline parallela) e posizione di avvio nel primo segmento.
  const failedRequests = [];
  const abrDecisions = [];
  const audioSegments = [];
  // Campioni dello stimatore di banda (SimpleAbrManager.segmentDownloaded: eventi di progresso di ogni richiesta di
  // segmento, audio e video) e valutazioni ABR (chooseVariant, anche senza cambio): ordine e fase reali per validare
  // l'emulazione dell'ABR nel modello di replay.
  const abrSamples = [];
  const abrEvaluations = [];
  const ABR_LOG_MAX = 20000;
  function instrumentAbr() {
    try {
      const proto = shaka.abr && shaka.abr.SimpleAbrManager && shaka.abr.SimpleAbrManager.prototype;
      if (!proto || proto.__mosnnInstrumented) return;
      const origSample = proto.segmentDownloaded;
      const origChoose = proto.chooseVariant;
      if (typeof origSample === 'function') {
        proto.segmentDownloaded = function (deltaTimeMs, numBytes, allowSwitch, request, context) {
          const res = origSample.apply(this, arguments);
          if (abrSamples.length < ABR_LOG_MAX) {
            let est = null;
            try { est = this.getBandwidthEstimate(); } catch (e) { est = null; }
            const uri = request && request.uris ? String(request.uris[0] || '') : '';
            abrSamples.push({
              t_perf_ms: performance.now(),
              dt_ms: deltaTimeMs,
              bytes: numBytes,
              kind: /\/audio\//.test(uri) ? 'audio' : 'video',
              uri,
              allow_switch: Boolean(allowSwitch),
              est_after_bps: Number.isFinite(est) ? est : null,
            });
          }
          return res;
        };
      }
      if (typeof origChoose === 'function') {
        proto.chooseVariant = function () {
          const res = origChoose.apply(this, arguments);
          if (abrEvaluations.length < ABR_LOG_MAX) {
            let est = null;
            try { est = this.getBandwidthEstimate(); } catch (e) { est = null; }
            abrEvaluations.push({
              t_perf_ms: performance.now(),
              est_bps: Number.isFinite(est) ? est : null,
              chosen_bps: res && Number.isFinite(res.bandwidth) ? res.bandwidth : null,
            });
          }
          return res;
        };
      }
      proto.__mosnnInstrumented = true;
    } catch (e) {
      // telemetria opzionale: se l'ABR non e' strumentabile la sessione prosegue senza questi campi
    }
  }
  // Intervalli senza fotogrammi presentati (requestVideoFrameCallback) piu' lunghi di FRAME_GAP_MIN_SEC, con il salto
  // di tempo media: separano il video fermo con audio in riproduzione (senza 'waiting') dagli stalli DOM.
  const FRAME_GAP_MIN_SEC = 0.25;
  const frameGaps = [];
  let lastFrameNowMs = null;
  let lastFrameMediaSec = null;
  let playStartMediaSec = null;
  const pendingBindQueue = [];
  let playbackStarted = false;
  let startupTimeSec = null;
  let openStall = null;
  let pendingStallSec = 0;
  let pendingDecoderStallSec = 0;
  let pendingInitSec = 0;
  let pendingInitBytes = 0;
  let pendingAppendSec = 0;
  let pendingRvfcSec = 0;
  let pendingRvfcFrames = 0;
  let prevTotalFrames = 0;
  let prevDroppedFrames = 0;
  let prevRespPerfMs = null;
  let prevVideoTime = null;
  let minFps = null;
  let seqCounter = 0;
  let activeVideoDownloads = 0;
  let streamReady = false;
  let initialLadderBps = [];
  const initialTracksByHeight = new Map();

  if (typeof performance.setResourceTimingBufferSize === 'function') {
    performance.setResourceTimingBufferSize(4000);
  }
  if (typeof PerformanceObserver === 'function') {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          perfEntries.push(entry);
        }
      });
      obs.observe({ type: 'resource', buffered: true });
    } catch (_err) {
      // Fallback uses performance.getEntriesByType('resource') directly.
    }
  }

  if (telemetryEnabled && typeof SourceBuffer !== 'undefined' && SourceBuffer.prototype.appendBuffer) {
    const origAppend = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function wrappedAppendBuffer(data) {
      const t0 = performance.now();
      const onEnd = () => {
        pendingAppendSec += Math.max(0, (performance.now() - t0) / 1000);
        this.removeEventListener('updateend', onEnd);
        this.removeEventListener('error', onEnd);
      };
      this.addEventListener('updateend', onEnd);
      this.addEventListener('error', onEnd);
      return origAppend.call(this, data);
    };
  }

  if (telemetryEnabled && typeof video.requestVideoFrameCallback === 'function') {
    const onFrame = (now, metadata) => {
      if (!playbackStarted) {
        video.requestVideoFrameCallback(onFrame);
        return;
      }
      pendingRvfcFrames += 1;
      const mediaSec = metadata && Number.isFinite(metadata.mediaTime) ? metadata.mediaTime : null;
      if (lastFrameNowMs !== null && Number.isFinite(now)) {
        const gapSec = (now - lastFrameNowMs) / 1000;
        if (gapSec >= FRAME_GAP_MIN_SEC && playbackStarted) {
          frameGaps.push({
            start_s: (lastFrameNowMs - anchorPerfMs) / 1000,
            end_s: (now - anchorPerfMs) / 1000,
            gap_sec: gapSec,
            media_advance_sec: mediaSec !== null && lastFrameMediaSec !== null ? mediaSec - lastFrameMediaSec : null,
          });
        }
      }
      if (Number.isFinite(now)) lastFrameNowMs = now;
      if (mediaSec !== null) lastFrameMediaSec = mediaSec;
      if (metadata && Number.isFinite(metadata.processingDuration)) {
        pendingRvfcSec += Math.max(0, metadata.processingDuration);
      }
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }

  function decodeHeader(headers, name) {
    if (!headers) return null;
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return String(v);
    }
    return null;
  }

  function parseUpstreamHeader(raw) {
    if (!raw || raw === '-') return 0;
    let total = 0;
    for (const part of String(raw).split(/[,\s]+/)) {
      const val = Number(part.trim());
      if (Number.isFinite(val) && val >= 0) total += val;
    }
    return total;
  }

  function classifyRequest(uri, type, context) {
    const reqTypes = shaka.net.NetworkingEngine.RequestType;
    const advTypes = shaka.net.NetworkingEngine.AdvancedRequestType || {};
    const advType = context?.type;
    if (type === reqTypes.MANIFEST || advType === advTypes.MASTER_PLAYLIST || advType === advTypes.MEDIA_PLAYLIST) {
      return 'manifest';
    }
    if (type !== reqTypes.SEGMENT) return 'other';
    const isInit = advType === advTypes.INIT_SEGMENT || /(?:^|\/)init[^/]*\.mp4(?:$|\?)/i.test(uri);
    const streamType = context?.stream?.type;
    let isAudio = streamType === 'audio';
    let isVideo = streamType === 'video';
    if (!isAudio && !isVideo) {
      if (/\/audio\/|chunk-stream6|init-stream6/i.test(uri)) isAudio = true;
      else if (/\/(240p|360p|480p|720p|1080p|2160p)\/|chunk-stream[0-5]|init-stream[0-5]/i.test(uri)) isVideo = true;
    }
    if (isAudio) return isInit ? 'audio_init' : 'audio_segment';
    if (isVideo) return isInit ? 'video_init' : 'video_segment';
    return isInit ? 'video_init' : 'video_segment';
  }

  function resolveVariantBitrate(uri, context) {
    const stream = context?.stream;
    const tracks = player ? player.getVariantTracks() : [];
    const heightMatch = uri.match(/\/(240|360|480|720|1080|2160)p\//);
    if (heightMatch) {
      const h = Number(heightMatch[1]);
      if (initialTracksByHeight.has(h)) return initialTracksByHeight.get(h);
      const byUriH = tracks.find((t) => t.height === h);
      if (byUriH && Number.isFinite(byUriH.bandwidth)) return byUriH.bandwidth;
    }
    if (stream?.height) {
      if (initialTracksByHeight.has(stream.height)) return initialTracksByHeight.get(stream.height);
      const byHeight = tracks.find((t) => t.height === stream.height);
      if (byHeight && Number.isFinite(byHeight.bandwidth)) return byHeight.bandwidth;
    }
    if (stream?.id !== undefined) {
      const byVideoId = tracks.find((t) => t.videoId === stream.id);
      if (byVideoId && Number.isFinite(byVideoId.bandwidth)) return byVideoId.bandwidth;
    }
    const active = tracks.find((t) => t.active);
    if (active && Number.isFinite(active.bandwidth)) return active.bandwidth;
    if (Number.isFinite(stream?.bandwidth)) return stream.bandwidth;
    return 0;
  }

  function bindResourceTiming(rec) {
    if (rec._timingBound) return;
    const allEntries = perfEntries.length ? perfEntries : performance.getEntriesByType('resource');
    let best = null;
    let bestDiff = Infinity;
    for (let i = allEntries.length - 1; i >= 0; i -= 1) {
      const entry = allEntries[i];
      if (usedPerfEntries.has(entry)) continue;
      if (entry.name !== rec.uri) continue;
      const diff = Math.abs(entry.fetchStart - rec.reqPerfMs);
      if (diff < bestDiff && diff <= 5000) {
        best = entry;
        bestDiff = diff;
      }
    }
    if (!best) return;
    usedPerfEntries.add(best);
    rec._timingBound = true;
    const reqStart = best.requestStart > 0 ? best.requestStart : best.fetchStart;
    if (best.responseStart > 0 && best.responseEnd > 0 && best.responseStart >= reqStart && best.responseEnd >= best.responseStart) {
      rec.ttfb_sec = Math.max(0.0005, (best.responseStart - reqStart) / 1000);
      rec.transfer_sec = Math.max(0.0005, (best.responseEnd - best.responseStart) / 1000);
      rec.resource_timing_ok = true;
    }
  }

  function closeStall(reason) {
    if (!openStall) return;
    const endPerfMs = performance.now();
    const dt = Math.max(0, (endPerfMs - openStall.startPerfMs) / 1000);
    const decoderLikely = openStall.bufferAtOnset >= 0.5;
    stallEvents.push({
      start_s: (openStall.startPerfMs - anchorPerfMs) / 1000,
      end_s: (endPerfMs - anchorPerfMs) / 1000,
      _startPerfMs: openStall.startPerfMs,
      _endPerfMs: endPerfMs,
      duration_sec: dt,
      buffer_at_onset_sec: openStall.bufferAtOnset,
      audio_ahead_at_onset_sec: openStall.audioAheadAtOnset,
      video_ahead_at_onset_sec: openStall.videoAheadAtOnset,
      decoder_likely: decoderLikely,
      reason,
    });
    if (dt > 0 && reason !== 'session_end') {
      if (segments.length > 1 && activeVideoDownloads === 0) {
        const last = segments[segments.length - 1];
        last.stall_sec += dt;
        if (decoderLikely) last.decoder_stall_sec += dt;
      } else {
        pendingStallSec += dt;
        if (decoderLikely) pendingDecoderStallSec += dt;
      }
    }
    openStall = null;
  }

  function beginStall(reason) {
    if (!playbackStarted || openStall) return;
    const tr = getTrackAhead();
    openStall = {
      startPerfMs: performance.now(),
      bufferAtOnset: getBufferAhead(),
      audioAheadAtOnset: tr.audio,
      videoAheadAtOnset: tr.video,
      reason,
    };
  }

  video.addEventListener('playing', () => {
    if (!playbackStarted) {
      playbackStarted = true;
      startupTimeSec = (performance.now() - anchorPerfMs) / 1000;
      playStartMediaSec = Number.isFinite(video.currentTime) ? video.currentTime : null;
    }
    closeStall('playing');
  });
  video.addEventListener('waiting', () => {
    beginStall('waiting');
  });

  function attachPlayer(shakaPlayer) {
    telemetryShakaPlayer = shakaPlayer;
    shakaPlayer.addEventListener('buffering', (ev) => {
      if (ev.buffering) beginStall('shaka_buffering');
      else closeStall('shaka_buffering_end');
    });
    shakaPlayer.addEventListener('downloadfailed', (ev) => {
      const uri = ev.request?.uris?.[0] || '';
      const queue = inFlight.get(uri);
      const meta = queue && queue.length ? queue.shift() : null;
      if (queue && queue.length === 0) inFlight.delete(uri);
      const kind = meta ? meta.kind : 'other';
      if (kind === 'video_segment') activeVideoDownloads = Math.max(0, activeVideoDownloads - 1);
      const errObj = ev.error || ev.detail || null;
      const errCode = errObj && errObj.code !== undefined ? errObj.code : null;
      const abortedCode = shaka?.util?.Error?.Code?.OPERATION_ABORTED ?? 7003;
      const isAborted = Boolean(ev.aborted || errCode === abortedCode || errCode === 7003);
      failedRequests.push({
        uri,
        kind,
        aborted: isAborted,
        error_code: errCode,
        request_perf_ms: meta ? meta.reqPerfMs : null,
        fail_perf_ms: performance.now(),
        bitrate_bps: meta && kind === 'video_segment' ? resolveVariantBitrate(uri, meta.context) : null,
        http_status: ev.httpResponseCode ?? null,
      });
    });
    shakaPlayer.addEventListener('adaptation', (ev) => {
      const stats = shakaPlayer.getStats();
      abrDecisions.push({
        t_perf_ms: performance.now(),
        new_bandwidth_bps: ev.newTrack?.bandwidth ?? null,
        old_bandwidth_bps: ev.oldTrack?.bandwidth ?? null,
        estimated_bandwidth_bps: Number.isFinite(stats.estimatedBandwidth) ? stats.estimatedBandwidth : null,
        buffer_ahead_sec: getBufferAhead(),
      });
    });
    shakaPlayer.addEventListener('error', (ev) => {
      errors.push({
        t_s: (performance.now() - anchorPerfMs) / 1000,
        code: ev.detail?.code ?? null,
        message: ev.detail?.message ?? String(ev.detail),
      });
    });

    const net = shakaPlayer.getNetworkingEngine();
    net.registerRequestFilter((type, request, context) => {
      const uri = request.uris?.[0] || '';
      const kind = classifyRequest(uri, type, context);
      if (parseBoolParam('bypassCache', false) && type === shaka.net.NetworkingEngine.RequestType.SEGMENT) {
        request.headers['X-Force-Bypass-Cache'] = '1';
      }
      if (kind === 'video_segment') activeVideoDownloads += 1;
      const meta = {
        uri,
        kind,
        reqPerfMs: performance.now(),
        reqEpochMs: Date.now(),
        bufferAtReq: getBufferAhead(),
        trackAheadAtReq: getTrackAhead(),
        videoTime: video.currentTime,
        context,
      };
      if (!inFlight.has(uri)) inFlight.set(uri, []);
      inFlight.get(uri).push(meta);
    });

    net.registerResponseFilter((type, response, context) => {
      const uri = response.originalUri || response.uri || '';
      const queue = inFlight.get(uri);
      const meta = queue && queue.length ? queue.shift() : {
        uri,
        kind: classifyRequest(uri, type, context),
        reqPerfMs: performance.now() - (response.timeMs || 0),
        reqEpochMs: Date.now() - (response.timeMs || 0),
        bufferAtReq: getBufferAhead(),
        videoTime: video.currentTime,
        context,
      };
      if (queue && queue.length === 0) inFlight.delete(uri);

      const respPerfMs = performance.now();
      const respEpochMs = Date.now();
      const totalSec = Math.max(0.001, (response.timeMs || (respPerfMs - meta.reqPerfMs)) / 1000);
      const bytes = response.data?.byteLength || 0;
      const cacheStatus = (decodeHeader(response.headers, 'x-cache-status') || 'HIT').toUpperCase();
      const upstreamRaw = decodeHeader(response.headers, 'x-upstream-header-time')
        || decodeHeader(response.headers, 'x-upstream-response-time');
      const upstreamSec = parseUpstreamHeader(upstreamRaw);

      if (meta.kind === 'manifest') {
        manifestEvents.push({
          t_request_s: (meta.reqPerfMs - anchorPerfMs) / 1000,
          t_response_s: (respPerfMs - anchorPerfMs) / 1000,
          duration_sec: totalSec,
          cache_status: cacheStatus,
          upstream_latency_sec: upstreamSec,
          uri,
        });
        if (uri.includes('/audio/') && uri.includes('.m3u8') && response.data) recordAudioPlaylist(response.data);
        return;
      }

      if (meta.kind === 'video_init') {
        pendingInitSec += totalSec;
        pendingInitBytes += bytes;
        return;
      }

      if (meta.kind === 'audio_segment') {
        audioSegments.push({
          uri,
          request_perf_ms: meta.reqPerfMs,
          response_perf_ms: respPerfMs,
          bytes,
          total_sec: totalSec,
          after_ready: streamReady,
          buffer_at_request_sec: meta.bufferAtReq,
          audio_ahead_at_request_sec: meta.trackAheadAtReq ? meta.trackAheadAtReq.audio : null,
          video_ahead_at_request_sec: meta.trackAheadAtReq ? meta.trackAheadAtReq.video : null,
        });
        return;
      }
      if (meta.kind !== 'video_segment') return;
      activeVideoDownloads = Math.max(0, activeVideoDownloads - 1);

      if (!streamReady) {
        pendingInitSec = 0;
        pendingInitBytes = 0;
        pendingAppendSec = 0;
        pendingRvfcSec = 0;
        pendingRvfcFrames = 0;
        return;
      }

      const segCtx = meta.context?.segment;
      let segDur = 4.0;
      if (segCtx && Number.isFinite(segCtx.endTime) && Number.isFinite(segCtx.startTime)) {
        const d = segCtx.endTime - segCtx.startTime;
        if (d > 0.1 && d < 30) segDur = d;
      }

      const pq = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;
      const totFrames = pq ? (pq.totalVideoFrames || 0) : 0;
      const dropFrames = pq ? (pq.droppedVideoFrames || 0) : 0;
      const deltaTot = Math.max(0, totFrames - prevTotalFrames);
      const deltaDrop = Math.max(0, dropFrames - prevDroppedFrames);
      prevTotalFrames = totFrames;
      prevDroppedFrames = dropFrames;

      const dtWallSec = prevRespPerfMs !== null ? Math.max(0, (respPerfMs - prevRespPerfMs) / 1000) : null;
      const curVideoTime = Number.isFinite(video.currentTime) ? video.currentTime : prevVideoTime;
      const dtMediaSec = (prevVideoTime !== null && curVideoTime !== null) ? (curVideoTime - prevVideoTime) : null;

      let domStallInInterval = 0;
      if (prevRespPerfMs !== null && respPerfMs > prevRespPerfMs) {
        const winStart = prevRespPerfMs;
        const winEnd = respPerfMs;
        for (let i = stallEvents.length - 1; i >= 0; i -= 1) {
          const ev = stallEvents[i];
          if (ev._endPerfMs <= winStart) break;
          const ov = Math.max(0, Math.min(winEnd, ev._endPerfMs) - Math.max(winStart, ev._startPerfMs));
          domStallInInterval += ov / 1000;
        }
        if (openStall && openStall.startPerfMs < winEnd) {
          domStallInInterval += Math.max(0, winEnd - Math.max(winStart, openStall.startPerfMs)) / 1000;
        }
      }

      const fpsEff = (dtWallSec !== null && dtWallSec >= 1.0 && deltaTot > 0) ? (deltaTot / dtWallSec) : null;
      if (fpsEff !== null && seqCounter > 0) {
        minFps = minFps === null ? fpsEff : Math.min(minFps, fpsEff);
      }

      const stats = shakaPlayer.getStats();
      const chunkSeq = seqCounter;
      seqCounter += 1;

      let playbackFreezeSec = 0;
      if (
        chunkSeq > 0
        && playbackStarted
        && !video.paused
        && dtWallSec !== null
        && dtWallSec >= 1.0
        && dtMediaSec !== null
        && dtMediaSec >= 0
        && dtMediaSec <= dtWallSec + 1.0
      ) {
        const activeWall = Math.max(0, dtWallSec - domStallInInterval);
        const rawFreeze = activeWall - dtMediaSec;
        if (rawFreeze >= 0.5 && activeWall > 0 && dtMediaSec < 0.85 * activeWall) {
          playbackFreezeSec = rawFreeze;
        }
      }

      prevRespPerfMs = respPerfMs;
      prevVideoTime = curVideoTime;

      const chunkStall = chunkSeq === 0 ? 0 : pendingStallSec;
      const chunkDecStall = chunkSeq === 0 ? 0 : pendingDecoderStallSec;
      pendingStallSec = 0;
      pendingDecoderStallSec = 0;

      const rec = {
        chunk_seq: chunkSeq,
        uri,
        request_perf_ms: meta.reqPerfMs,
        response_perf_ms: respPerfMs,
        request_epoch_ms: meta.reqEpochMs,
        response_epoch_ms: respEpochMs,
        t_request_s: (meta.reqPerfMs - anchorPerfMs) / 1000,
        t_response_s: (respPerfMs - anchorPerfMs) / 1000,
        reqPerfMs: meta.reqPerfMs,
        bytes,
        init_bytes: pendingInitBytes,
        init_sec: pendingInitSec,
        ttfb_sec: Math.max(0.001, Math.min(totalSec * 0.5, totalSec)),
        transfer_sec: Math.max(0.001, totalSec - Math.min(totalSec * 0.5, totalSec)),
        shaka_response_time_sec: totalSec,
        resource_timing_ok: false,
        bitrate_bps: resolveVariantBitrate(uri, meta.context),
        buffer_at_request_sec: meta.bufferAtReq,
        audio_ahead_at_request_sec: meta.trackAheadAtReq ? meta.trackAheadAtReq.audio : null,
        video_ahead_at_request_sec: meta.trackAheadAtReq ? meta.trackAheadAtReq.video : null,
        stall_sec: chunkStall,
        decoder_stall_sec: chunkDecStall,
        wall_delta_sec: dtWallSec,
        media_delta_sec: dtMediaSec,
        playback_freeze_sec: playbackFreezeSec,
        segment_duration_sec: segDur,
        media_start_sec: segCtx && Number.isFinite(segCtx.startTime) ? segCtx.startTime : null,
        live_wait_sec: 0,
        cache_status: cacheStatus,
        upstream_latency_sec: upstreamSec,
        rvfc_processing_sec: pendingRvfcSec,
        rvfc_frames: pendingRvfcFrames,
        append_sec: pendingAppendSec,
        frames_total_delta: deltaTot,
        frames_dropped_delta: deltaDrop,
        fps_effective: fpsEff,
        estimated_bandwidth_bps: Number.isFinite(stats.estimatedBandwidth) ? stats.estimatedBandwidth : null,
        _timingBound: false,
      };
      pendingInitSec = 0;
      pendingInitBytes = 0;
      pendingAppendSec = 0;
      pendingRvfcSec = 0;
      pendingRvfcFrames = 0;

      segments.push(rec);
      pendingBindQueue.push(rec);
      setTimeout(() => bindResourceTiming(rec), 0);
    });
  }

  function markStreamReady() {
    streamReady = true;
    prevRespPerfMs = performance.now();
    prevVideoTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const pq = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;
    if (pq) {
      prevTotalFrames = pq.totalVideoFrames || 0;
      prevDroppedFrames = pq.droppedVideoFrames || 0;
    }
    pendingInitSec = 0;
    pendingInitBytes = 0;
    pendingAppendSec = 0;
    pendingRvfcSec = 0;
    pendingRvfcFrames = 0;
    pendingStallSec = 0;
    pendingDecoderStallSec = 0;
    if (player) {
      const tracks = player.getVariantTracks();
      initialLadderBps = [...new Set(tracks.map((t) => t.bandwidth).filter((b) => Number.isFinite(b) && b > 0))]
        .sort((a, b) => a - b);
      for (const t of tracks) {
        if (t.height && Number.isFinite(t.bandwidth) && t.bandwidth > 0 && !initialTracksByHeight.has(t.height)) {
          initialTracksByHeight.set(t.height, t.bandwidth);
        }
      }
    }
  }

  function isReady() {
    return streamReady && (playbackStarted || segments.length >= 1);
  }

  function dump() {
    let censoredTailSec = 0;
    if (openStall) {
      censoredTailSec = Math.max(0, (performance.now() - openStall.startPerfMs) / 1000);
      closeStall('session_end');
    }
    for (const rec of pendingBindQueue) {
      bindResourceTiming(rec);
    }
    const cleanSegs = segments.map(({ _timingBound, reqPerfMs, ...rest }) => rest);
    const cleanStalls = stallEvents.map(({ _startPerfMs, _endPerfMs, ...rest }) => rest);
    const pq = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;
    const stats = player ? player.getStats() : {};
    const tracks = player ? player.getVariantTracks() : [];
    const currentLadderBps = [...new Set(tracks.map((t) => t.bandwidth).filter((b) => Number.isFinite(b) && b > 0))]
      .sort((a, b) => a - b);
    const ladderBps = initialLadderBps.length ? initialLadderBps : currentLadderBps;
    const shakaCfg = player ? player.getConfiguration() : {};
    return {
      session_id: urlParams.get('sessionId') || `shaka_${anchorEpochMs}`,
      protocol: protocol.value,
      anchor_epoch_ms: anchorEpochMs,
      anchor_perf_ms: anchorPerfMs,
      dump_epoch_ms: Date.now(),
      dump_perf_ms: performance.now(),
      startup_time_sec: startupTimeSec,
      play_start_media_sec: playStartMediaSec,
      censored_tail_stall_sec: censoredTailSec,
      ladder_bps: ladderBps,
      variant_tracks: tracks.map((t) => ({
        id: t.id,
        bandwidth: t.bandwidth,
        audioBandwidth: Number.isFinite(t.audioBandwidth) ? t.audioBandwidth : null,
        width: t.width,
        height: t.height,
        videoId: t.videoId,
      })),
      shaka_config: {
        abr: shakaCfg.abr || {},
        streaming: shakaCfg.streaming || {},
      },
      stats,
      playback_quality: {
        total_frames_received: pq ? (pq.totalVideoFrames ?? null) : null,
        dropped_frames: pq ? (pq.droppedVideoFrames ?? null) : (stats.droppedFrames ?? null),
        min_fps: minFps,
      },
      segments: cleanSegs,
      stall_events: cleanStalls,
      failed_requests: failedRequests,
      abr_decisions: abrDecisions,
      abr_samples: abrSamples,
      abr_evaluations: abrEvaluations,
      audio_segments: audioSegments,
      frame_gaps: frameGaps,
      manifest_events: manifestEvents,
      audio_playlist: Array.from(audioSegDur.entries())
        .sort((x, y) => x[0] - y[0])
        .map(([index, d]) => ({ index, duration_sec: d })),
      errors,
    };
  }

  return {
    attachPlayer,
    instrumentAbr,
    markStreamReady,
    isReady,
    dump,
  };
}

const telemetryRecorder = createTelemetryRecorder();
if (telemetryEnabled) {
  window.__shakaTelemetry = telemetryRecorder;
}

function populateQualities() {
  const selected = quality.value;
  const tracks = player.getVariantTracks()
    .filter((track) => track.height)
    .sort((a, b) => a.height - b.height);
  const unique = [...new Map(tracks.map((track) => [track.height, track])).values()];
  quality.innerHTML = '<option value="auto">Auto (ABR)</option>';
  for (const track of unique) {
    const option = document.createElement('option');
    option.value = String(track.id);
    option.textContent = `${track.height}p · ${formatRate(track.bandwidth)}`;
    quality.append(option);
  }
  if ([...quality.options].some((option) => option.value === selected)) quality.value = selected;
}

function configureFromQueryParams() {
  const allowDroppedFramesBan = parseBoolParam('droppedFramesAbr', !telemetryEnabled);
  const abrCfg = {
    enabled: true,
    useNetworkInformation: parseBoolParam('useNetworkInfo', false),
    switchInterval: parseNumParam('switchInterval', 8),
    bandwidthUpgradeTarget: parseNumParam('upgradeTarget', 0.85),
    bandwidthDowngradeTarget: parseNumParam('downgradeTarget', 0.95),
    advanced: {
      fastHalfLife: parseNumParam('fastHalfLife', 2),
      slowHalfLife: parseNumParam('slowHalfLife', 5),
      droppedFramesThreshold: allowDroppedFramesBan ? 0.15 : 1.0,
      droppedFramesBanDuration: allowDroppedFramesBan ? 30 : 0,
    },
  };
  const streamingCfg = {
    bufferingGoal: parseNumParam('bufferingGoal', 10),
    rebufferingGoal: parseNumParam('rebufferingGoal', telemetryEnabled ? 0 : 2),
  };
  player.configure({ abr: abrCfg, streaming: streamingCfg });
}

async function loadStream(attempt = 0) {
  clearTimeout(retryTimer);
  setState('waiting', 'loading');
  message.textContent = `Loading ${protocol.value.toUpperCase()} live manifest…`;
  try {
    configureFromQueryParams();
    await player.load(manifests[protocol.value]);
    populateQualities();
    const abrFault = (urlParams.get('abrFault') || '').toLowerCase();
    if (abrFault === 'reckless' || abrFault === 'conservative') {
      const tracks = player.getVariantTracks().filter((t) => t.height).sort((a, b) => a.bandwidth - b.bandwidth);
      const chosen = abrFault === 'reckless' ? tracks[tracks.length - 1] : tracks[0];
      if (chosen) {
        player.configure({ abr: { enabled: false } });
        player.selectVariantTrack(chosen, true, 2);
      }
    } else {
      quality.value = 'auto';
      player.configure({ abr: { enabled: true } });
    }
    telemetryRecorder.markStreamReady();
    await video.play().catch(() => {});
    setState('live', 'live');
    message.textContent = 'Adaptive playback is active through the CDN and residential access path.';
  } catch (error) {
    const delay = Math.min(2000 + attempt * 1000, 7000);
    setState('waiting', 'retrying');
    message.textContent = `Manifest is not ready (${error.code || error.message}). Retrying…`;
    retryTimer = setTimeout(() => loadStream(attempt + 1), delay);
  }
}

function updateStats() {
  if (!player) return;
  const stats = player.getStats();
  const active = player.getVariantTracks().find((track) => track.active);
  document.querySelector('#resolution').textContent = active?.height ? `${active.width}×${active.height}` : '—';
  document.querySelector('#bitrate').textContent = formatRate(active?.bandwidth);
  document.querySelector('#bandwidth').textContent = formatRate(stats.estimatedBandwidth);
  document.querySelector('#buffer').textContent = `${getBufferAhead().toFixed(1)} s`;

  const range = player.seekRange();
  const latency = range.end > 0 ? Math.max(0, range.end - video.currentTime) : NaN;
  document.querySelector('#latency').textContent = Number.isFinite(latency) ? `${latency.toFixed(1)} s` : '—';
  document.querySelector('#dropped').textContent = String(stats.droppedFrames ?? 0);
}

async function init() {
  shaka.polyfill.installAll();
  if (!shaka.Player.isBrowserSupported()) {
    setState('error', 'unsupported');
    message.textContent = 'This browser does not provide the Media Source APIs required by Shaka Player.';
    return;
  }

  const reqProto = (urlParams.get('protocol') || '').toLowerCase();
  if (reqProto === 'hls' || reqProto === 'dash') {
    protocol.value = reqProto;
  }

  telemetryRecorder.instrumentAbr();
  player = new shaka.Player();
  await player.attach(video);
  telemetryRecorder.attachPlayer(player);
  player.addEventListener('error', (event) => {
    console.error('Shaka error', event.detail);
  });
  player.addEventListener('adaptation', populateQualities);

  protocol.addEventListener('change', () => loadStream());
  document.querySelector('#reload').addEventListener('click', () => loadStream());
  quality.addEventListener('change', () => {
    if (quality.value === 'auto') {
      player.configure({ abr: { enabled: true } });
      return;
    }
    player.configure({ abr: { enabled: false } });
    const track = player.getVariantTracks().find((candidate) => String(candidate.id) === quality.value);
    if (track) player.selectVariantTrack(track, true, 2);
  });

  setInterval(updateStats, 1000);
  await loadStream();
}

document.addEventListener('DOMContentLoaded', init);
