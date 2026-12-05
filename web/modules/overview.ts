import { HOOK_TARGET_SHOTS, assetById, batchToneIndex, characterPrimaryImage, mediaUrl, projectBatches, referenceImage, reviewOwnerShot, reviewedTake, shotHandoffInfo, timedShots } from './project.js';
import type { Project, Shot, TimedShot } from './project.js';
import { hookedCardsSection } from './custom-tracks.js';
import { timelineAttributes } from './timeline-panel.js';
import type { TimelineTarget } from './timeline-panel.js';
import { transitionSpec } from './transitions.js';
import { reviewVersionInfo, videoPlayer } from './review.js';
import { escapeHtml, frameSeconds, noShots, shotDetails, stagePlaceholder, timecode } from './view.js';

const zoomFactors = [1, 1.25, 1.6, 2, 2.5, 3.2, 4, 5, 7, 10, 14];
const lastZoomStep = zoomFactors.length - 1;

function zoomLabel(step: number): string { return `${Math.round(zoomFactors[step] * 100)}%`; }

function timelineRuler(durationMs: number, scale: number): { ticks: string; grid: string } {
  const ideal = Math.max(250, durationMs / scale / 6);
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  const interval = [1, 2, 3, 5, 10].map((size) => size * magnitude).find((value) => value >= ideal)!;
  const tick = (at: number, edge = '') => `<span class="overview-tick${edge}" style="--start:${at / durationMs * 100}%">${timecode(Math.round(at), Math.round(at) % 1000 !== 0)}</span>`;
  const ticks = [tick(0, ' first')];
  for (let at = interval; at < durationMs - interval / 2; at += interval) ticks.push(tick(at));
  ticks.push(tick(durationMs, ' last'));
  return { ticks: ticks.join(''), grid: `${Math.min(100, interval / durationMs * 100)}%` };
}

export function zoomOverview(root: HTMLElement, current: number, requested: number, clientX?: number): number {
  const next = Math.max(0, Math.min(lastZoomStep, requested));
  const viewport = root.querySelector<HTMLElement>('.overview-viewport');
  if (!viewport || next === current) return current;
  const board = viewport.querySelector<HTMLElement>('.overview-board')!;
  const track = board.querySelector<HTMLElement>('.overview-ruler .overview-track')!;
  const labelWidth = board.querySelector('.overview-ruler .overview-label')!.getBoundingClientRect().width;
  const visibleWidth = viewport.clientWidth - labelWidth;
  const anchor = clientX === undefined ? visibleWidth / 2
    : Math.max(0, Math.min(visibleWidth, clientX - viewport.getBoundingClientRect().left - viewport.clientLeft - labelWidth));
  const prevScale = zoomFactors[current] || 1;
  const prevTrackWidth = track.getBoundingClientRect().width;
  const time = prevTrackWidth > 0 ? (viewport.scrollLeft + anchor) / prevTrackWidth : 0;
  const scale = zoomFactors[next];
  const nextTrackWidth = prevTrackWidth * (scale / prevScale);
  const ruler = timelineRuler(Number(board.dataset.durationMs), scale);
  board.style.setProperty('--overview-scale', String(scale));
  board.style.setProperty('--overview-grid', ruler.grid);
  track.innerHTML = ruler.ticks;
  viewport.scrollLeft = next === 0 ? 0 : Math.max(0, time * nextTrackWidth - anchor);

  const range = root.querySelector<HTMLInputElement>('#overview-zoom-range')!;
  range.value = String(next);
  range.setAttribute('aria-valuetext', zoomLabel(next));
  root.querySelector<HTMLOutputElement>('#overview-zoom-value')!.value = zoomLabel(next);
  root.querySelector<HTMLButtonElement>('[data-action=overview-zoom-in]')!.disabled = next === lastZoomStep;
  root.querySelector<HTMLButtonElement>('[data-action=overview-zoom-out]')!.disabled = next === 0;
  root.querySelector('[data-action=overview-zoom-fit]')!.setAttribute('aria-pressed', String(next === 0));
  return next;
}

function trackPosition(start: number, end: number, total: number): string {
  return `--start:${start / total * 100}%;--length:${(end - start) / total * 100}%`;
}

function overviewTrack(label: string, content: string, kind: string, target?: TimelineTarget, title = label): string {
  const safeTitle = escapeHtml(title);
  const name = escapeHtml(label);
  const header = target
    ? `<button type="button" class="overview-label overview-custom-label" ${timelineAttributes(target)} title="${safeTitle}">${name}</button>`
    : `<div class="overview-label" title="${safeTitle}">${name}</div>`;
  const ruler = kind === 'ruler' ? ' data-timeline-ruler tabindex="0" role="slider" aria-label="总览时间定位" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"' : '';
  return `<div class="overview-row overview-${kind}">${header}<div class="overview-track"${ruler}>${content}</div></div>`;
}

function overviewItem(start: number, end: number, total: number, target: TimelineTarget, label: string, content: string, className: string, current = false): string {
  const description = escapeHtml(label);
  return `<button type="button" class="overview-segment ${className}" style="${trackPosition(start, end, total)}" ${timelineAttributes(target)} aria-current="${current}" aria-label="${description}" title="${description}">${content}</button>`;
}

function overviewShot(selectedShotId: string | undefined, { shot, start, end }: TimedShot, total: number, label: string, content: string, className: string, target: TimelineTarget = { kind: 'shot', id: shot.id }): string {
  return overviewItem(start, end, total, target, label, content, className, selectedShotId === shot.id);
}

function overviewCustomTracks(item: Project, timing: TimedShot[], total: number, selectedShotId?: string, tracks = item.custom_tracks): string {
  if (!tracks.length) return '';
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const byCharacter = new Map(item.draft.characters.map((c) => [c.id, c]));
  const rows = tracks.map((track) => {
    const id = escapeHtml(track.id);
    const name = escapeHtml(track.title);
    const markers = track.entries.flatMap((entry) => {
      const part = byShot.get(entry.shot_id);
      if (!part) return [];
      const endPart = entry.end_shot_id ? byShot.get(entry.end_shot_id) : undefined;
      const point = entry.offset_frames != null && !endPart;
      const start = part.start + (point ? (entry.offset_frames ?? 0) : 0);
      const end = point ? start : (endPart ? Math.max(part.end, endPart.end) : part.end);
      const primaryImgId = entry.image_asset_id ?? entry.image_asset_ids?.[0];
      const asset = primaryImgId ? assetById(item, primaryImgId) : undefined;
      const art = asset ? `<img src="${escapeHtml(mediaUrl(item, asset.id, 160))}" alt="" loading="lazy" decoding="async">` : '';
      const hasAudio = (entry.audio_asset_ids?.length ?? 0) > 0;
      const hasVideo = (entry.video_asset_ids?.length ?? 0) > 0;
      const charIds = entry.character_ids ?? [];
      const charChips = charIds.map((cid) => {
        const ch = byCharacter.get(cid);
        if (!ch) return '';
        const thumb = characterPrimaryImage(item, ch);
        return `<span class="marker-char-chip">${thumb ? `<img src="${escapeHtml(mediaUrl(item, thumb.id, 64))}" alt="" loading="lazy" decoding="async">` : ''}${escapeHtml(ch.name)}</span>`;
      }).join('');
      const badge = `${hasAudio ? '<span class="marker-icon">🔊</span>' : ''}${hasVideo ? '<span class="marker-icon">🎬</span>' : ''}`;
      const spanText = endPart ? `${entry.shot_id}→${endPart.shot.id}` : (point ? `${entry.shot_id} · 第 ${entry.offset_frames} 帧` : `${entry.shot_id} · 整镜`);
      const label = `${track.title} · ${spanText}${entry.label ? ` · ${entry.label}` : ''}${asset ? ` · ${asset.name}` : ''}`;
      const inner = charChips
        ? `${art}${badge}${charChips}${entry.label ? `<span>${escapeHtml(entry.label)}</span>` : ''}`
        : `${art}${badge}<span>${escapeHtml(entry.label || (point ? '◆' : entry.shot_id))}</span>`;
      const toneClass = hasVideo ? ' has-video' : hasAudio && !asset ? ' has-audio' : charIds.length && !asset ? ' has-char' : endPart ? ' is-span' : '';
      return overviewItem(start, end, total,
        { kind: 'custom', id: track.id, shotId: entry.shot_id, entryId: entry.id }, label,
        inner,
        `overview-custom-marker${point ? ' overview-point' : ''}${asset ? ' has-image' : ''}${toneClass}`,
        selectedShotId === entry.shot_id);
    }).join('');
    return `<div class="overview-row overview-custom" data-track-id="${id}"><button type="button" class="overview-label overview-custom-label"
      ${timelineAttributes({ kind: 'custom', id: track.id })} title="编辑轨道 ${name}">${name}</button><div class="overview-track">${markers || '<span class="overview-empty-track">点击左侧添加卡片</span>'}</div></div>`;
  }).join('');
  return `<div role="group" aria-label="轨道列表" class="overview-custom-tracks">${rows}</div>`;
}

export function bindOverviewMarkers(root: HTMLElement): (() => void) | undefined {
  const board = root.querySelector<HTMLElement>('.overview-board');
  if (!board) return;
  for (const row of board.querySelectorAll<HTMLElement>('.overview-custom')) {
    row.style.setProperty('--entry-lanes', '1');
    for (const marker of row.querySelectorAll<HTMLElement>('.overview-custom-marker')) {
      marker.style.setProperty('--entry-lane', '0');
    }
  }
  return undefined;
}

function overviewDetail(item: Project, shot: Shot): string {
  const owner = reviewOwnerShot(item, shot);
  const inherited = owner.id !== shot.id;
  const take = reviewedTake(owner);
  const asset = take && assetById(item, take.asset_id);
  const art = referenceImage(item, shot) ?? (inherited ? referenceImage(item, owner) : undefined);
  const handoff = shotHandoffInfo(item, shot);
  const handoffPill = handoff.batchId
    ? `<span class="shot-batch-pill batch-tone-${batchToneIndex(handoff.batchId)}">${escapeHtml(handoff.batchId)}${handoff.upstreamId ? ` · 接 ${escapeHtml(handoff.upstreamId)}` : ' · 起点'}</span>`
    : handoff.upstreamId
      ? `<span class="shot-batch-pill batch-tone-0">接 ${escapeHtml(handoff.upstreamId)}</span>`
      : '';
  const handoffBtn = handoff.upstreamId
    ? `<button type="button" class="button" data-action="extract-handoff-frame" data-shot-id="${escapeHtml(shot.id)}" ${handoff.upstreamApproved ? '' : 'disabled'} title="${escapeHtml(handoff.upstreamApproved ? `提取 ${handoff.upstreamId} 已通过视频的尾帧作为本镜首帧` : `等待上游 ${handoff.upstreamId} 审核通过`)}">${handoff.upstreamApproved ? `取 ${escapeHtml(handoff.upstreamId)} 尾帧作首帧` : `等 ${escapeHtml(handoff.upstreamId)} 审过`}</button>`
    : '';
  const buttons = `${handoffBtn}<button type="button" class="button" data-action="overview-edit" data-id="${escapeHtml(shot.id)}">编辑分镜</button>
    <button type="button" class="button button-primary" data-action="overview-review" data-id="${escapeHtml(shot.id)}" ${take ? `data-take="${escapeHtml(take.id)}"` : ''}>打开审查</button>`;
  return `<section class="overview-detail" aria-labelledby="overview-shot-title">
    <div class="panel-heading overview-detail-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span>${handoffPill}<h2 id="overview-shot-title">${escapeHtml(shot.title)}</h2>
    ${reviewVersionInfo(owner, take)}</div><div class="actions">${buttons}</div></div>
    ${handoff.note ? `<p class="meta overview-handoff-note">接力要点：${escapeHtml(handoff.note)}</p>` : ''}
    ${hookedCardsSection(item, HOOK_TARGET_SHOTS, shot.id)}
    <div class="overview-detail-body"><div class="stage">${take && asset ? videoPlayer(item, owner, take, asset, art)
      : art ? `<img src="${escapeHtml(mediaUrl(item, art.id))}" alt="${escapeHtml(shot.title)}参考图">`
      : stagePlaceholder('暂无参考图和视频', '打开镜头可添加素材')}</div>
      <div class="overview-detail-notes">${shotDetails(item, shot)}</div></div></section>`;
}

function overviewPlanning(item: Project): string {
  const groups = [
    { kind: 'story', label: '剧情', count: item.draft.outline.trim() ? 1 : 0 },
    { kind: 'locations', label: '场景', count: item.draft.locations.length },
    { kind: 'scenes', label: '场次', count: item.draft.scenes.length },
    { kind: 'characters', label: '角色卡', count: item.draft.characters.length },
  ] as const;
  return `<section class="overview-planning" aria-label="前期设定"><div class="actions">
    ${groups.map(({ kind, label, count }) => `<button class="button" type="button" ${timelineAttributes({ kind })}>
      <span>${label}</span> <span class="meta">${count}</span></button>`).join('')}</div></section>`;
}

export function overviewView(item: Project, shot: Shot | undefined, zoom: number, highlightedBatchId: string | null = null): string {
  const selectedShotId = shot?.id;
  const timing = timedShots(item);
  const total = timing.at(-1)?.end ?? 0;
  const add = '<button type="button" class="button" data-action="timeline-add">＋ 添加</button>';
  if (!total) return `<main class="overview" data-project="${escapeHtml(item.id)}">
    <div class="panel-heading"><h1>${escapeHtml(item.title)}</h1>${add}</div>
    ${overviewPlanning(item)}
    ${item.custom_tracks.length ? `<div class="overview-viewport"><div class="overview-board">${overviewCustomTracks(item, timing, 1)}</div></div>` : ''}
    ${noShots(item.draft.scenes.length ? '打开场次，为已有场次添加分镜。' : '先建立场景和场次，再添加分镜。')}</main>`;
  const durationMs = total / item.fps * 1000;
  const scale = zoomFactors[zoom];
  const ruler = timelineRuler(durationMs, scale);
  const batches = projectBatches(item);
  const activeBatch = highlightedBatchId && batches.some((b) => b.id === highlightedBatchId) ? highlightedBatchId : null;
  const batchBar = batches.length
    ? `<div class="overview-batch-bar" role="group" aria-label="生成批次接力链"><span class="meta">接力批次</span>${batches.map((b) => {
      const pressed = activeBatch === b.id;
      const chainText = b.shots.map((s) => s.id).join(' → ');
      return `<button type="button" class="shot-batch-pill batch-tone-${b.tone}${pressed ? ' is-active' : ''}" data-action="toggle-batch-highlight" data-batch-id="${escapeHtml(b.id)}" aria-pressed="${pressed}" title="${escapeHtml(`${b.id}：${chainText}（点击高亮整条接力链）`)}">${escapeHtml(b.id)} <span class="batch-count">${b.shots.length}镜</span></button>`;
    }).join('')}${activeBatch ? '<button type="button" class="button button-small button-quiet" data-action="toggle-batch-highlight" data-batch-id="">取消高亮</button>' : ''}</div>`
    : '';
  const clips = timing.map((part) => {
    const { shot } = part;
    const handoff = shotHandoffInfo(item, shot);
    const inActiveBatch = activeBatch !== null && handoff.batchId === activeBatch;
    const dimmed = activeBatch !== null && !inActiveBatch;
    const stepText = inActiveBatch && handoff.indexInChain >= 0 ? `${handoff.indexInChain + 1}/${handoff.chain.length}` : '';
    const badge = handoff.batchId
      ? `<span class="shot-batch-pill batch-tone-${batchToneIndex(handoff.batchId)}">${escapeHtml(handoff.batchId)}${stepText ? ` ${stepText}` : handoff.upstreamId ? `·接${escapeHtml(handoff.upstreamId)}` : '·起'}</span>`
      : handoff.upstreamId
        ? `<span class="shot-batch-pill batch-tone-0">接${escapeHtml(handoff.upstreamId)}</span>`
        : '';
    const stateTag = handoff.upstreamId
      ? (handoff.upstreamApproved
        ? '<span class="shot-handoff-state is-ready">可接力</span>'
        : `<span class="shot-handoff-state is-blocked">等${escapeHtml(handoff.upstreamId)}</span>`)
      : '';
    const tipExtra = [
      handoff.batchId ? `批次 ${handoff.batchId}` : '',
      handoff.upstreamId ? (handoff.upstreamApproved ? `接 ${handoff.upstreamId}（上游已审过，可接力）` : `接 ${handoff.upstreamId}（等待上游审核通过）`) : '',
      handoff.note,
    ].filter(Boolean).join(' · ');
    const clipClass = [
      'overview-clip',
      handoff.batchId ? `has-batch batch-border-${batchToneIndex(handoff.batchId)}` : '',
      handoff.upstreamId && !handoff.upstreamApproved ? 'is-handoff-blocked' : '',
      inActiveBatch ? 'is-batch-highlighted' : '',
      dimmed ? 'is-batch-dimmed' : '',
    ].filter(Boolean).join(' ');
    return overviewShot(selectedShotId, part, total, `${shot.id} · ${shot.title} · ${frameSeconds(shot.duration_frames, item.fps)} 秒${tipExtra ? ` · ${tipExtra}` : ''}`,
      `<span class="clip-top"><strong>${escapeHtml(shot.id)}</strong>${badge}${stateTag}</span><span class="clip-title">${escapeHtml(shot.title)}</span>`, clipClass);
  }).join('') + timing.slice(1).map((part, idx) => {
    const prev = timing[idx]!.shot;
    const { shot, start } = part;
    const transition = shot.transition_in;
    const spec = transitionSpec(transition?.kind);
    const active = !!transition && (transition.kind !== 'cut' || !!transition.note);
    const dur = transition?.duration_frames ? ` · ${transition.duration_frames}帧` : '';
    const note = transition?.note ? ` · ${transition.note}` : '';
    const tip = `${prev.id} → ${shot.id} · ${spec.name} (${spec.en})${dur}${note}（点击设置转场）`;
    return `<button type="button" class="overview-cut-badge tone-${spec.tone}${active ? ' is-set' : ''}" style="--at:${start / total * 100}%" ${timelineAttributes({ kind: 'transition', shotId: shot.id })} title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">${escapeHtml(active ? spec.badge : '切')}</button>`;
  }).join('');
  const pending = timing.filter(({ shot }) => reviewOwnerShot(item, shot).takes.some((take) => take.status === 'pending')).length;
  const selected = timing.filter(({ shot }) => reviewOwnerShot(item, shot).selected_take_id).length;
  const jumpOptions = timing.map(({ shot }) => {
    const label = `${shot.id} · ${shot.title}`;
    return `<option value="${escapeHtml(shot.id)}" ${shot.id === selectedShotId ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');
  const isHeaderTrack = (t: Project['custom_tracks'][number]) => t.id === 'track-story' || t.id === 'track-scenes' || t.title === '剧情' || t.title === '场次';
  const headerTracks = item.custom_tracks.filter(isHeaderTrack).sort((a, b) => {
    const rank = (t: Project['custom_tracks'][number]) => (t.id === 'track-story' || t.title === '剧情') ? 0 : 1;
    return rank(a) - rank(b);
  });
  const bodyTracks = item.custom_tracks.filter((t) => !isHeaderTrack(t));
  return `<main class="overview" data-project="${escapeHtml(item.id)}"><div class="panel-heading overview-heading"><div><h1>${escapeHtml(item.title)}</h1>
    <p class="overview-summary"><span>${item.custom_tracks.length} 轨</span><span>${timing.length} 镜</span><span>${timecode(durationMs)}</span><span>${item.fps} fps</span><span>待审 ${pending} 镜</span><span>已选 ${selected} 镜</span></p></div>
    <div class="overview-controls"><select id="overview-shot-jump" aria-label="按镜号定位">${jumpOptions}</select><output data-overview-position aria-label="当前时间定位"></output><div class="overview-zoom" role="group" aria-label="时间轴缩放">
      <button type="button" class="button button-small" data-action="overview-zoom-out" aria-label="缩小时间轴" ${zoom === 0 ? 'disabled' : ''}>−</button>
      <input type="range" id="overview-zoom-range" min="0" max="${lastZoomStep}" value="${zoom}" aria-label="缩放倍率" aria-valuetext="${zoomLabel(zoom)}">
      <button type="button" class="button button-small" data-action="overview-zoom-in" aria-label="放大时间轴" ${zoom === lastZoomStep ? 'disabled' : ''}>+</button>
      <output id="overview-zoom-value" for="overview-zoom-range">${zoomLabel(zoom)}</output>
      <button type="button" class="button button-small" data-action="overview-zoom-fit" aria-pressed="${zoom === 0}">全览</button></div>
      <button class="button button-small" type="button" ${timelineAttributes({ kind: 'characters' })}>角色卡库</button>
      <button class="button button-small" type="button" ${timelineAttributes({ kind: 'custom' })}>＋ 轨道</button>${add}</div></div>
    ${batchBar}
    <div class="overview-viewport" aria-label="全片时间轴" role="region" tabindex="0"><div class="overview-board" data-duration-ms="${durationMs}" style="--overview-scale:${scale};--overview-grid:${ruler.grid}">
      ${overviewTrack('时间', ruler.ticks, 'ruler')}${overviewCustomTracks(item, timing, total, selectedShotId, headerTracks)}${overviewTrack('分镜', clips, 'clips', { kind: 'shots' })}${overviewCustomTracks(item, timing, total, selectedShotId, bodyTracks)}
      <span class="overview-cursor" data-overview-cursor hidden aria-hidden="true"></span>
    </div></div>${overviewDetail(item, shot ?? timing[0]!.shot)}</main>`;
}
