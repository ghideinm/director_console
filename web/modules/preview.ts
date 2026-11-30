import { assetById, mediaUrl, referenceImage, timedAudioCues, timedShots } from './project.js';
import type { Project, Shot } from './project.js';
import { escapeHtml, frameSeconds, noShots, stagePlaceholder, timecode } from './view.js';

export function previewView(project: Project, shot: Shot | undefined): string {
  if (!shot) return noShots('生成草稿后，从分镜列表选择第一镜开始预演。');
  const timing = timedShots(project);
  const total = timing.at(-1)!.end;
  const clips = timing.map(({ shot: item, start }) => {
    const asset = referenceImage(project, item);
    const background = asset ? `;--shot-art:url('${mediaUrl(project, asset.id)}')` : '';
    return `<button type="button" class="timeline-clip${asset ? ' has-art' : ''}" data-action="shot" data-id="${escapeHtml(item.id)}" data-start="${start}" aria-current="${item.id === shot.id}" title="${escapeHtml(item.title)}" style="--shot-flex:${item.duration_frames}${escapeHtml(background)}"><span class="shot-code">${escapeHtml(item.id)}</span><span class="meta">${frameSeconds(item.duration_frames, project.fps)} 秒</span></button>`;
  }).join('');
  return `<div class="panel-heading editor-bar"><div class="heading-detail"><h1>有声预演</h1><span class="meta">${project.fps} fps</span></div></div>
    <div class="stage"><img id="preview-image" alt="" hidden><div class="stage-frame" id="preview-shot">${escapeHtml(shot.id)}</div><div id="preview-placeholder">${stagePlaceholder('等待分镜图', '这一镜先按计划时长占位')}</div></div>
    <div class="transport"><button class="button button-primary" type="button" data-action="toggle-preview" id="preview-play">播放</button>
      <input id="preview-seek" type="range" min="0" max="${total}" step="1" value="0" aria-label="预演播放位置">
      <span class="clock meta"><span id="preview-clock">00:00</span> / ${timecode(total / project.fps * 1000)}</span>
    </div><section class="timeline" aria-label="分镜时间轴"><div class="timeline-scroll"><div class="timeline-strip" id="timeline-strip">${clips}<div class="playhead" id="preview-playhead" aria-hidden="true"></div></div></div></section>`;
}

export function audioPanel(project: Project, shot: Shot, cueId?: string): string {
  const cues = project.audio.filter((item) => item.shot_id === shot.id && (!cueId || item.id === cueId));
  return `<section class="inspector-section"><h3>临时音轨</h3>
    ${cues.length ? `<div class="asset-list">${cues.map((cue) => {
      const asset = assetById(project, cue.asset_id);
      return `<form class="asset-row audio-cue" data-form="move-audio" data-id="${escapeHtml(cue.id)}"><span class="cue-name">${escapeHtml(asset?.name ?? '素材缺失')}</span><label class="field">起点（秒）<input type="number" name="offset" min="0" max="${(shot.duration_frames - 1) / project.fps}" step="any" value="${cue.offset_frames / project.fps}" required></label><button class="button button-small" type="submit">应用</button><button class="button button-small" data-action="remove-audio" data-id="${escapeHtml(cue.id)}" type="button">移除</button></form>`;
    }).join('')}</div>` : '<p class="empty-text">这一镜暂无临时声音</p>'}
    <div class="actions audio-upload"><label class="field">镜内起点（秒）<input id="audio-offset" type="number" min="0" max="${(shot.duration_frames - 1) / project.fps}" step="any" value="0"></label><button type="button" class="button button-small" data-action="upload" data-kind="audio">添加音频</button></div>
  </section>`;
}

const primeSeconds = 0.4;
const startupBudgetMs = 700;
const lookaheadSeconds = 5;
const lookaheadIntervalMs = 250;
const maxAudioLoads = 4;
const maxDecodedBytes = 64 * 1024 * 1024;

interface PlaybackCue {
  shotId: string;
  name: string;
  url?: string;
  start: number;
  end: number;
}

interface PlaybackRun {
  fps: number;
  startFrame: number;
  endFrame: number;
  context?: AudioContext;
  startTime?: number;
  cancel: AbortController;
  cues: PlaybackCue[];
  cursor: number;
  timer?: number;
  loads: Map<string, Promise<AudioBuffer>>;
  ready: { cue: PlaybackCue; buffer: AudioBuffer }[];
  sources: Set<AudioBufferSourceNode>;
}

function waitBounded(task: Promise<unknown>, signal: AbortSignal, timeout: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
    function stop() {
      cleanup();
      resolve(false);
    }
    const timer = window.setTimeout(stop, timeout);
    signal.addEventListener('abort', stop, { once: true });
    task.then(() => {
      cleanup();
      resolve(true);
    }, (error) => {
      cleanup();
      reject(error);
    });
    if (signal.aborted) stop();
  });
}

export class Preview {
  frame = 0;
  private context?: AudioContext;
  private readonly buffers = new Map<string, { buffer: AudioBuffer; bytes: number }>();
  private decodedBytes = 0;
  private run?: PlaybackRun;
  private animation = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly project: () => Project | null,
    private readonly onShotChange: (id: string) => void,
    private readonly notify: (message: string, error?: boolean) => void,
  ) {}

  get active(): boolean { return this.run !== undefined; }

  private cachedBuffer(url: string): AudioBuffer | undefined {
    const entry = this.buffers.get(url);
    if (entry) {
      this.buffers.delete(url);
      this.buffers.set(url, entry);
    }
    return entry?.buffer;
  }

  private rememberBuffer(url: string, buffer: AudioBuffer): void {
    const bytes = buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
    if (bytes > maxDecodedBytes) return;
    for (const [key, entry] of this.buffers) {
      if (this.decodedBytes + bytes <= maxDecodedBytes) break;
      this.buffers.delete(key);
      this.decodedBytes -= entry.bytes;
    }
    this.buffers.set(url, { buffer, bytes });
    this.decodedBytes += bytes;
  }

  private async readBuffer(url: string, run: PlaybackRun): Promise<AudioBuffer> {
    const signal = AbortSignal.any([run.cancel.signal, AbortSignal.timeout(12_000)]);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`读取声音失败（${response.status}）`);
    const data = await response.arrayBuffer();
    signal.throwIfAborted();
    const buffer = await run.context!.decodeAudioData(data);
    signal.throwIfAborted();
    this.rememberBuffer(url, buffer);
    return buffer;
  }

  private warn(run: PlaybackRun, cue: PlaybackCue): void {
    if (this.run === run) this.notify(`镜头 ${cue.shotId} 的临时声音「${cue.name}」读取失败`, true);
  }

  private fillWindow(run: PlaybackRun, until: number): Promise<void>[] {
    const position = this.currentFrame(run) / run.fps;
    const launched: Promise<void>[] = [];
    while (run.cursor < run.cues.length) {
      const cue = run.cues[run.cursor];
      if (cue.start > until) break;
      if (cue.end <= position) {
        run.cursor++;
        continue;
      }
      if (!cue.url) {
        this.warn(run, cue);
        run.cursor++;
        continue;
      }
      const cached = this.cachedBuffer(cue.url);
      if (cached) {
        this.acceptBuffer(run, cue, cached);
      } else {
        let load = run.loads.get(cue.url);
        if (!load) {
          if (run.loads.size >= maxAudioLoads) break;
          const url = cue.url;
          load = this.readBuffer(url, run).finally(() => run.loads.delete(url));
          run.loads.set(url, load);
        }
        launched.push(load.then((buffer) => this.acceptBuffer(run, cue, buffer), () => this.warn(run, cue)));
      }
      run.cursor++;
    }
    return launched;
  }

  private acceptBuffer(run: PlaybackRun, cue: PlaybackCue, buffer: AudioBuffer): void {
    if (this.run !== run) return;
    const { context, startTime } = run;
    if (startTime === undefined) {
      run.ready.push({ cue, buffer });
      return;
    }
    if (!context) return;
    const now = context.currentTime;
    const position = run.startFrame / run.fps;
    const first = Math.max(cue.start, position + Math.max(0, now - startTime));
    const last = Math.min(run.endFrame / run.fps, cue.start + buffer.duration);
    if (first >= last) return;
    let source: AudioBufferSourceNode | undefined;
    try {
      source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.start(Math.max(now, startTime + first - position), first - cue.start, last - first);
      const node = source;
      node.onended = () => {
        run.sources.delete(node);
        node.onended = null;
        node.disconnect();
      };
      run.sources.add(node);
    } catch {
      source?.disconnect();
      this.warn(run, cue);
    }
  }

  private schedule(run: PlaybackRun): void {
    if (this.run !== run || !run.context) return;
    const position = this.currentFrame(run) / run.fps;
    this.fillWindow(run, position + lookaheadSeconds);
    if (run.cursor < run.cues.length) {
      // Web Audio needs new buffers even when background tabs stop drawing frames.
      run.timer = window.setTimeout(() => this.schedule(run), lookaheadIntervalMs);
    }
  }

  async play(item: Project): Promise<void> {
    const timing = timedShots(item);
    const endFrame = timing.at(-1)?.end ?? 0;
    if (!endFrame || this.active) return;
    if (this.frame >= endFrame) this.frame = 0;
    const position = this.frame / item.fps;
    const cues = timedAudioCues(item, timing).map(({ cue, asset, start, end }) => ({
      shotId: cue.shot_id,
      name: asset?.name ?? cue.asset_id,
      url: asset?.kind === 'audio' ? mediaUrl(item, asset.id) : undefined,
      start: start / item.fps,
      end: (end ?? endFrame) / item.fps,
    })).filter((cue) => cue.end > position && cue.start < endFrame / item.fps)
      .sort((first, second) => first.start - second.start);
    const run: PlaybackRun = {
      fps: item.fps, startFrame: this.frame, endFrame, cues, cursor: 0,
      cancel: new AbortController(), loads: new Map(), ready: [], sources: new Set(),
    };
    this.run = run;
    this.refresh();

    const deadline = performance.now() + startupBudgetMs;
    if (cues.length) {
      try {
        if (!this.context || this.context.state === 'closed') this.context = new AudioContext();
        const context = this.context;
        if (context.state !== 'running') {
          await waitBounded(context.resume(), run.cancel.signal, startupBudgetMs);
        }
        if (this.run !== run) return;
        if (context.state !== 'running') throw new Error('声音输出不可用');
        run.context = context;
      } catch {
        if (this.run !== run) return;
        this.notify('声音输出不可用，继续无声预演', true);
      }
    }
    if (run.context) {
      const prime = this.fillWindow(run, position + primeSeconds);
      const remaining = deadline - performance.now();
      if (prime.length && remaining > 0) {
        await waitBounded(Promise.all(prime), run.cancel.signal, remaining);
      }
    }
    if (this.run !== run) return;
    run.startTime = run.context ? run.context.currentTime + 0.05 : performance.now() / 1000;
    for (const { cue, buffer } of run.ready) this.acceptBuffer(run, cue, buffer);
    run.ready = [];
    this.schedule(run);
    this.tick();
  }

  private currentFrame(run = this.run): number {
    if (!run || run.startTime === undefined) return this.frame;
    const now = run.context ? run.context.currentTime : performance.now() / 1000;
    const elapsed = Math.max(0, now - run.startTime);
    return Math.min(run.endFrame, run.startFrame + elapsed * run.fps);
  }

  private tick = (): void => {
    const run = this.run;
    if (!run) return;
    this.frame = this.currentFrame(run);
    if (this.frame >= run.endFrame) {
      this.pause();
      return;
    }
    this.refresh();
    this.animation = requestAnimationFrame(this.tick);
  };

  pause(): void {
    const run = this.run;
    if (run) {
      this.frame = this.currentFrame(run);
      this.run = undefined;
      run.cancel.abort();
      window.clearTimeout(run.timer);
      cancelAnimationFrame(this.animation);
      for (const source of run.sources) {
        source.onended = null;
        source.stop();
        source.disconnect();
      }
      run.sources.clear();
      run.ready = [];
    }
    this.refresh();
  }

  seek(frame: number): void {
    this.pause();
    this.frame = frame;
    this.refresh();
  }

  refresh(): void {
    const project = this.project();
    if (!project) return;
    const slider = this.root.querySelector<HTMLInputElement>('#preview-seek');
    if (!slider) return;
    slider.value = String(Math.floor(this.frame));
    const position = timecode(this.frame / project.fps * 1000);
    const clock = this.root.querySelector<HTMLElement>('#preview-clock')!;
    if (clock.textContent !== position) clock.textContent = position;
    const play = this.root.querySelector<HTMLButtonElement>('#preview-play')!;
    const label = !this.run ? '播放' : this.run.startTime === undefined ? '取消加载' : '暂停';
    if (play.textContent !== label) play.textContent = label;
    const sequence = timedShots(project);
    const current = sequence.find(({ end }) => this.frame < end) ?? sequence.at(-1)!;
    const image = this.root.querySelector<HTMLImageElement>('#preview-image')!;
    if (image.dataset.shot !== current.shot.id) {
      image.dataset.shot = current.shot.id;
      const art = referenceImage(project, current.shot);
      const placeholder = this.root.querySelector<HTMLElement>('#preview-placeholder')!;
      if (art) {
        image.src = mediaUrl(project, art.id);
        image.alt = `${current.shot.id} ${current.shot.title}`;
      } else {
        image.removeAttribute('src');
      }
      image.hidden = !art;
      placeholder.hidden = !!art;
      this.root.querySelector<HTMLElement>('#preview-shot')!.textContent = current.shot.id;
      this.onShotChange(current.shot.id);
      for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-action=shot]')) {
        button.setAttribute('aria-current', String(button.dataset.id === current.shot.id));
      }
    }
    const strip = this.root.querySelector<HTMLElement>('#timeline-strip')!;
    const clip = Array.from(strip.querySelectorAll<HTMLButtonElement>('.timeline-clip'))
      .find((button) => button.dataset.id === current.shot.id)!;
    const progress = (this.frame - current.start) / (current.end - current.start);
    this.root.querySelector<HTMLElement>('#preview-playhead')!.style.left = `${clip.offsetLeft + progress * clip.clientWidth}px`;
  }
}
