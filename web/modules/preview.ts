import { assetById, mediaUrl, referenceImage, timedShots } from './project.js';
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

export class Preview {
  frame = 0;
  private loading = false;
  private generation = 0;
  private context?: AudioContext;
  private readonly buffers = new Map<string, Promise<AudioBuffer>>();
  private sources: AudioBufferSourceNode[] = [];
  private playing?: { startTime: number; startFrame: number; item: Project; end: number };
  private animation = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly project: () => Project | null,
    private readonly onShotChange: (id: string) => void,
    private readonly notify: (message: string, error?: boolean) => void,
  ) {}

  get active(): boolean { return !!this.playing || this.loading; }

  private buffer(url: string, context: AudioContext): Promise<AudioBuffer> {
    let buffer = this.buffers.get(url);
    if (!buffer) {
      buffer = fetch(url).then(async (response) => {
        if (!response.ok) throw new Error(`读取声音失败（${response.status}）`);
        return context.decodeAudioData(await response.arrayBuffer());
      }).catch((error) => {
        this.buffers.delete(url);
        throw error;
      });
      this.buffers.set(url, buffer);
    }
    return buffer;
  }

  async play(item: Project): Promise<void> {
    const timing = timedShots(item);
    const end = timing.at(-1)?.end ?? 0;
    if (!end || this.active) return;
    if (this.frame >= end) this.frame = 0;
    const generation = ++this.generation;
    this.loading = true;
    this.refresh();
    try {
      const context = this.context ??= new AudioContext();
      await context.resume();
      const cues = await Promise.allSettled(item.audio.map(async (cue) => {
        const shot = timing.find((entry) => entry.shot.id === cue.shot_id)!;
        const buffer = await this.buffer(mediaUrl(item, cue.asset_id), context);
        return { buffer, start: (shot.start + cue.offset_frames) / item.fps };
      }));
      if (generation !== this.generation) return;
      const unavailable = cues.filter((cue) => cue.status === 'rejected').length;
      if (unavailable) this.notify(`${unavailable} 段临时声音读取失败`, true);
      const position = this.frame / item.fps;
      const startTime = context.currentTime + 0.05;
      for (const cue of cues) {
        if (cue.status !== 'fulfilled') continue;
        const { buffer, start } = cue.value;
        const first = Math.max(position, start);
        const last = Math.min(end / item.fps, start + buffer.duration);
        if (first >= last) continue;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.start(startTime + first - position, first - start, last - first);
        this.sources.push(source);
      }
      this.loading = false;
      this.playing = { startTime, startFrame: this.frame, item, end };
      this.tick();
    } catch (error) {
      if (generation !== this.generation) return;
      this.pause();
      this.notify(error instanceof Error ? error.message : String(error), true);
    }
  }

  private currentFrame(): number {
    const playback = this.playing;
    if (!playback) return this.frame;
    const elapsed = Math.max(0, this.context!.currentTime - playback.startTime);
    return Math.min(playback.end, playback.startFrame + elapsed * playback.item.fps);
  }

  private tick = (): void => {
    if (!this.playing) return;
    this.frame = this.currentFrame();
    if (this.frame >= this.playing.end) {
      this.pause();
      return;
    }
    this.refresh();
    this.animation = requestAnimationFrame(this.tick);
  };

  pause(): void {
    this.frame = this.currentFrame();
    this.generation++;
    this.loading = false;
    this.playing = undefined;
    cancelAnimationFrame(this.animation);
    for (const source of this.sources) {
      source.stop();
      source.disconnect();
    }
    this.sources = [];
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
    const label = this.loading ? '取消加载' : this.playing ? '暂停' : '播放';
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
