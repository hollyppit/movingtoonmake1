/* 빠른 영상 내보내기: 재생하며 녹화하지 않고, 한 프레임씩 그려 바로 MP4 로 압축한다 (WebCodecs + vendor/mp4-muxer.js).
   - 실제 재생 시간과 상관없이 PC 가 낼 수 있는 속도로 진행되고, 느린 PC 에서도 프레임이 빠지지 않는다
   - requestAnimationFrame·타이머를 쓰지 않아 탭이 뒤에 있어도 계속 진행한다
   - 지원하지 않는 브라우저에서는 index.html 의 녹화 방식(exportVideo)을 그대로 쓴다 */
const FAST_FPS = 30, FAST_RATE = 48000;
/* 화질: 1080×1920 기준 초당 비트 수. 고를 때 파일 크기를 가늠할 수 있게 1분당 용량도 적는다 */
const EXPORT_QUALITY = { normal: { name: '표준', bps: 8e6 }, high: { name: '고화질', bps: 16e6 }, best: { name: '최고화질', bps: 30e6 } };
const QUALITY_KEY = 'mms-export-quality';
const exportQuality = () => { try { const v = localStorage.getItem(QUALITY_KEY); if (EXPORT_QUALITY[v]) return v; } catch (e) {} return 'high'; };
const exportBitrate = () => Math.round(Math.min(60e6, Math.max(2e6, EXPORT_QUALITY[exportQuality()].bps * W * H / (1080 * 1920))));

/* 타이머는 뒤에 있는 탭에서 1초 넘게 밀리므로, 화면에 숨 돌릴 틈은 메시지로 준다 */
const fastYield = () => new Promise(done => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); done(); }; c.port2.postMessage(0); });

async function fastVideoConfig(width, height) {
  const bitrate = exportBitrate(), codecs = ['avc1.640028', 'avc1.640032', 'avc1.640033', 'avc1.640034', 'avc1.42E034'];
  for (const codec of bitrate > 24e6 ? codecs.slice(1) : codecs) { // 레벨 4.0 은 25Mbps 까지
    const config = { codec, width, height, bitrate, framerate: FAST_FPS, avc: { format: 'avc' } };
    try { if ((await VideoEncoder.isConfigSupported(config)).supported) return config; } catch (e) { /* 다음 후보 */ }
  }
  return null;
}

/* 이 브라우저에서 빠른 방식을 쓸 수 있으면 설정을, 아니면 null */
async function fastExportConfig(hasAudio) {
  if (!window.VideoEncoder || !window.AudioEncoder || !window.OfflineAudioContext || !window.Mp4Muxer) return null;
  const video = await fastVideoConfig(W - (W % 2), H - (H % 2)); if (!video) return null; // H.264 는 짝수 크기만
  const audio = hasAudio ? { codec: 'mp4a.40.2', sampleRate: FAST_RATE, numberOfChannels: 2, bitrate: 192000 } : null;
  if (audio) try { if (!(await AudioEncoder.isConfigSupported(audio)).supported) return null; } catch (e) { return null; }
  return { video, audio };
}

/* 전체 소리를 한 번에 섞는다 (미리보기와 같은 scheduleAudio 를 오프라인 컨텍스트에) */
async function fastMixAudio(total) {
  const ctx = new OfflineAudioContext(2, Math.max(1, Math.ceil(total * FAST_RATE)), FAST_RATE);
  scheduleAudio(0, total, { bgm: true, ctx });
  try { return await ctx.startRendering(); } finally { stopAudio(); }
}

/* ---- 영상 클립 순서대로 읽기: 프레임마다 위치를 찾아가는 대신 MP4 를 풀어서(vendor/mp4box) 차례로 디코딩한다.
   MP4 가 아니거나 회전 정보가 있는 영상, 디코딩이 안 되는 영상은 아래의 찾아가기(fastSeek)를 쓴다 ---- */
const clipFrames = new Map(); // 컷 → 지금 그릴 VideoFrame (drawPanel 이 영상 대신 사용)

async function clipDemux(blob) {
  const buffer = await blob.arrayBuffer(); buffer.fileStart = 0;
  const file = MP4Box.createFile(), samples = []; let info = null, error = null;
  file.onError = e => { error = e; };
  file.onReady = i => { info = i; const t = i.videoTracks[0]; if (!t) return; file.setExtractionOptions(t.id, null, { nbSamples: 1e9 }); file.start(); };
  file.onSamples = (id, user, list) => { for (const s of list) samples.push(s); };
  file.appendBuffer(buffer); file.flush();
  const track = info && info.videoTracks[0];
  if (error || !track || !samples.length || samples.length < track.nb_samples) throw new Error('영상을 풀 수 없습니다');
  const m = track.matrix; if (m && (m[0] !== 65536 || m[1] !== 0 || m[3] !== 0 || m[4] !== 65536)) throw new Error('회전 정보가 있는 영상');
  const entry = file.getTrackById(track.id).mdia.minf.stbl.stsd.entries[0], box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
  let description;
  if (box) { const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(stream); description = new Uint8Array(stream.buffer, 8); }
  const config = { codec: track.codec, codedWidth: track.video.width, codedHeight: track.video.height, ...(description ? { description } : {}) };
  if (!(await VideoDecoder.isConfigSupported(config)).supported) throw new Error('지원하지 않는 영상 형식');
  const first = samples.reduce((a, s) => Math.min(a, s.cts), Infinity);
  const chunks = samples.map(s => ({ type: s.is_sync ? 'key' : 'delta', timestamp: Math.round((s.cts - first) * 1e6 / s.timescale), duration: Math.round(s.duration * 1e6 / s.timescale), data: s.data }));
  return { config, chunks };
}

/* 시각이 앞으로만 가는 읽기. frameAt(초) → 그 시각에 보일 VideoFrame (끝을 지나면 마지막 장면) */
function clipReader(source) {
  let decoder, queue = [], next = 0, flushed = false, ended = false, failure = null, wake = null;
  const signal = () => { const w = wake; wake = null; if (w) w(); };
  const open = () => {
    decoder = new VideoDecoder({
      output: f => { f.videoWidth = f.displayWidth; f.videoHeight = f.displayHeight; queue.push(f); signal(); },
      error: e => { failure = e; signal(); },
    });
    decoder.addEventListener('dequeue', signal);
    decoder.configure(source.config);
  };
  const clear = () => { queue.forEach(f => f.close()); queue = []; if (decoder && decoder.state !== 'closed') decoder.close(); };
  const trim = us => { while (queue.length > 1 && queue[1].timestamp <= us) queue.shift().close(); };
  open();
  return {
    async frameAt(seconds) {
      const us = Math.max(0, Math.round(seconds * 1e6)) + 500;
      if (queue.length && queue[0].timestamp > us) { clear(); next = 0; flushed = ended = false; open(); } // 뒤로 가면 처음부터
      for (let idle = 0; ;) {
        if (failure) throw failure;
        trim(us);
        if ((queue.length && queue[queue.length - 1].timestamp > us) || ended) break;
        if (next < source.chunks.length && decoder.decodeQueueSize < 8 && queue.length < 8) { decoder.decode(new EncodedVideoChunk(source.chunks[next++])); continue; }
        if (next >= source.chunks.length && !flushed) { flushed = true; decoder.flush().then(() => { ended = true; signal(); }, e => { failure = failure || e; signal(); }); }
        const before = next + ':' + queue.length;
        await new Promise(done => { const timer = setTimeout(done, 1000); wake = () => { clearTimeout(timer); done(); }; });
        idle = before === next + ':' + queue.length && !ended ? idle + 1 : 0;
        if (idle > 5) throw new Error('영상 디코딩이 멈췄습니다');
      }
      if (!queue.length) throw new Error('영상 프레임이 없습니다');
      return queue[0];
    },
    close: clear,
  };
}

/* 이번 프레임에 보이는 컷들의 영상 장면을 준비한다 */
function clipSession() {
  const sources = new Map(), readers = new Map(); // 파일 → 풀어 둔 조각, 컷 → 읽기 (null = 찾아가기 방식)
  const drop = p => { readers.get(p)?.close(); clipFrames.delete(p); };
  const stats = { decoded: 0, sought: 0 };
  return {
    stats,
    async prepare(segs, t) {
      const shown = fastShown(segs, t), waits = [], seeking = new Set();
      for (const p of [...readers.keys()]) if (readers.get(p) && !shown.some(s => s.seg.p === p)) { drop(p); readers.delete(p); } // 지나간 컷의 디코더는 닫는다
      for (const { seg, time } of shown) {
        if (!usesClip(seg.p)) continue;
        const id = curClip(seg.p).assetId, p = seg.p;
        if (readers.get(p) !== null && window.VideoDecoder && window.MP4Box) {
          try {
            if (!sources.has(id)) sources.set(id, clipDemux(assets.get(id).blob));
            const source = await sources.get(id);
            if (!readers.has(p)) readers.set(p, clipReader(source));
            clipFrames.set(p, await readers.get(p).frameAt(time)); stats.decoded++; continue;
          } catch (e) { console.warn('영상 클립을 찾아가기 방식으로 읽습니다:', e.message || e); drop(p); readers.set(p, null); }
        }
        const v = getVideo(id); if (v && !seeking.has(v)) { seeking.add(v); v.pause(); waits.push(fastSeek(v, time)); stats.sought++; }
      }
      await Promise.all(waits);
    },
    close() { for (const p of [...readers.keys()]) drop(p); clipFrames.clear(); },
  };
}

/* 영상 클립을 그 시각의 장면으로 옮기고 준비될 때까지 기다린다 */
function fastSeek(v, time) {
  const t = Math.max(0, Math.min(time, (v.duration || 1) - 0.05)); // 영상이 컷보다 짧으면 마지막 장면 유지
  if (Math.abs(v.currentTime - t) < 0.001 && !v.seeking && v.readyState >= 2) return null;
  return new Promise(done => {
    const end = () => { clearTimeout(timer); v.removeEventListener('seeked', end); done(); }, timer = setTimeout(end, 3000);
    v.addEventListener('seeked', end); v.currentTime = t;
  });
}
/* 시각 t 에 화면에 보이는 컷들과 각 컷 안에서의 시각 */
function fastShown(segs, t) {
  let i = segs.findIndex(s => t >= s.start && t < s.start + s.dur); if (i < 0) i = segs.length - 1;
  const s = segs[i], lt = t - s.start, list = [{ seg: s, time: lt }];
  if (i > 0 && s.p.trans !== 'cut' && lt < Math.min(TR, s.dur * 0.6)) list.push({ seg: segs[i - 1], time: segs[i - 1].dur - 0.001 }); // 전환 중에는 앞 컷도 보인다
  return list;
}

const fastQueueRoom = (encoder, limit) => encoder.encodeQueueSize <= limit ? null
  : new Promise(done => encoder.addEventListener('dequeue', done, { once: true }));

/* 만들어진 MP4 Blob, 취소하면 null. job = { cancel }, progress(설명, 0~1) */
async function fastExportVideo(config, job, progress) {
  const segs = timeline(), total = totalDur(), frames = Math.max(1, Math.round(total * FAST_FPS));
  const { width, height } = config.video, target = new Mp4Muxer.ArrayBufferTarget();
  const muxer = new Mp4Muxer.Muxer({
    target, fastStart: 'in-memory', firstTimestampBehavior: 'offset',
    video: { codec: 'avc', width, height, frameRate: FAST_FPS },
    ...(config.audio ? { audio: { codec: 'aac', sampleRate: FAST_RATE, numberOfChannels: 2 } } : {}),
  });
  let failure = null;
  const fail = e => { failure = failure || e; };
  const video = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: fail });
  const audio = config.audio ? new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: fail }) : null;
  const check = () => { if (failure) throw failure; };
  const clips = clipSession();
  /* 홀수 크기는 한 줄을 잘라 짝수로 맞춘다 */
  const crop = width !== W || height !== H ? Object.assign(document.createElement('canvas'), { width, height }) : null;
  try {
    video.configure(config.video);
    if (audio) {
      progress('소리를 섞는 중…', 0);
      const mixed = await fastMixAudio(total), left = mixed.getChannelData(0), right = mixed.getChannelData(1);
      audio.configure(config.audio);
      for (let at = 0; at < mixed.length && !job.cancel; at += 4096) {
        const n = Math.min(4096, mixed.length - at), planes = new Float32Array(n * 2);
        planes.set(left.subarray(at, at + n), 0); planes.set(right.subarray(at, at + n), n);
        const data = new AudioData({ format: 'f32-planar', sampleRate: FAST_RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round(at * 1e6 / FAST_RATE), data: planes });
        audio.encode(data); data.close(); check();
        await fastQueueRoom(audio, 20);
      }
    }
    Object.assign(player, { mode: 'all', segs, from: 0, to: total });
    const started = performance.now();
    for (let i = 0; i < frames; i++) {
      if (job.cancel) return null;
      const t = i / FAST_FPS;
      await clips.prepare(segs, t);
      cx.imageSmoothingQuality = 'high'; // 그림·영상을 키워 그릴 때 덜 뭉개지게
      renderAt(t); // 그리자마자(중간에 await 없이) 프레임으로 떠야 다른 화면 갱신이 끼어들지 않는다
      if (crop) crop.getContext('2d').drawImage(cv, 0, 0);
      const frame = new VideoFrame(crop || cv, { timestamp: Math.round(i * 1e6 / FAST_FPS), duration: Math.round(1e6 / FAST_FPS) });
      video.encode(frame, { keyFrame: i % (FAST_FPS * 2) === 0 }); frame.close(); check();
      await fastQueueRoom(video, 4);
      if (i % 15 === 0) {
        const spent = (performance.now() - started) / 1000, left = i > 60 ? spent / i * (frames - i) : 0;
        progress(`만드는 중… ${t.toFixed(1)} / ${total.toFixed(1)}초` + (left ? ` · 남은 시간 약 ${left < 90 ? Math.ceil(left) + '초' : Math.ceil(left / 60) + '분'}` : ''), i / frames);
        await fastYield();
      }
    }
    progress('파일을 마무리하는 중…', 1);
    await video.flush(); if (audio) await audio.flush(); check();
    if (job.cancel) return null;
    muxer.finalize();
    window.lastExportStats = { ...clips.stats, frames, seconds: +((performance.now() - started) / 1000).toFixed(1) };
    return new Blob([target.buffer], { type: 'video/mp4' });
  } finally {
    clips.close();
    for (const e of [video, audio]) if (e && e.state !== 'closed') e.close();
    pauseAllVideos(); requestDraw();
  }
}
