import { assetById, mediaUrl, referenceImage, sceneGroups, timedShots } from './project.js';
import type { Project, Shot, TimedShot } from './project.js';
import { videoPlayer } from './review.js';
import { escapeHtml, frameSeconds, noShots, shotDetails, stagePlaceholder, statusClass, statuses, takeCode, timecode } from './view.js';

function trackPosition(start: number, end: number, total: number): string {
  return `--start:${start / total * 100}%;--length:${(end - start) / total * 100}%`;
}

function overviewTrack(label: string, content: string, kind: string): string {
  return `<div class="overview-row overview-${kind}"><div class="overview-label" title="${escapeHtml(label)}">${escapeHtml(label)}</div><div class="overview-track">${content}</div></div>`;
}

function overviewShot(selectedShotId: string | undefined, { shot, start, end }: TimedShot, total: number, label: string, content: string, className: string): string {
  return `<button type="button" class="overview-segment ${className}" style="${trackPosition(start, end, total)}" data-action="shot" data-id="${escapeHtml(shot.id)}" aria-current="${shot.id === selectedShotId}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${content}</button>`;
}

function overviewAudio(item: Project, timing: TimedShot[], total: number, selectedShotId?: string): string {
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const cues = item.audio.flatMap((cue) => {
    const part = byShot.get(cue.shot_id);
    const asset = assetById(item, cue.asset_id);
    if (!part || !asset?.duration_ms) return [];
    const start = part.start + cue.offset_frames;
    const end = Math.min(total, start + asset.duration_ms * item.fps / 1000);
    return [{ shot: part.shot, start, end, name: asset.name }];
  }).sort((first, second) => first.start - second.start);
  const lanes: { end: number; clips: string[] }[] = [];
  for (const cue of cues) {
    let lane = lanes.find((entry) => entry.end <= cue.start);
    if (!lane) {
      lane = { end: 0, clips: [] };
      lanes.push(lane);
    }
    lane.end = cue.end;
    lane.clips.push(overviewShot(selectedShotId, cue, total, `${cue.shot.id} · ${cue.name}`, escapeHtml(cue.name), 'overview-audio-clip'));
  }
  return lanes.length
    ? lanes.map((lane, index) => overviewTrack(index ? `声音 ${index + 1}` : '声音', lane.clips.join(''), 'audio')).join('')
    : overviewTrack('声音', '<span class="overview-empty-track">暂无临时音轨</span>', 'audio');
}

function overviewDetail(item: Project, shot: Shot): string {
  const take = shot.takes.at(-1);
  const asset = take && assetById(item, take.asset_id);
  const art = referenceImage(item, shot);
  const selected = shot.takes.find((entry) => entry.id === shot.selected_take_id);
  const buttons = `<button type="button" class="button" data-action="overview-edit" data-id="${escapeHtml(shot.id)}">编辑分镜</button>
    <button type="button" class="button button-primary" data-action="overview-review" data-id="${escapeHtml(shot.id)}" ${take ? `data-take="${escapeHtml(take.id)}"` : ''}>打开审查</button>`;
  return `<section class="overview-detail" aria-labelledby="overview-shot-title">
    <div class="panel-heading overview-detail-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2 id="overview-shot-title">${escapeHtml(shot.title)}</h2>
    ${take ? `<span class="pill status-${statusClass(take.status)}">${takeCode(take)} · ${statuses[take.status]}</span>` : ''}${selected ? `<span class="meta">已选 ${takeCode(selected)}</span>` : ''}</div><div class="actions">${buttons}</div></div>
    <div class="overview-detail-body"><div class="stage">${take && asset ? videoPlayer(item, shot, take, asset, art)
      : art ? `<img src="${escapeHtml(mediaUrl(item, art.id))}" alt="${escapeHtml(shot.title)}参考图">`
      : stagePlaceholder('暂无参考图和视频', '打开镜头可添加素材')}</div>
      <div class="overview-detail-notes">${shotDetails(item, shot)}<div class="info-block overview-reference-info"><div class="info-label">参考图</div>
      ${art ? `<a href="${escapeHtml(mediaUrl(item, art.id))}" target="_blank" rel="noopener">${escapeHtml(art.name)}</a>` : '<span class="description">未关联</span>'}</div></div></div></section>`;
}

export function overviewView(item: Project, shot: Shot | undefined, expanded: boolean): string {
  const selectedShotId = shot?.id;
  const timing = timedShots(item);
  const total = timing.at(-1)?.end ?? 0;
  if (!total) return noShots('生成草稿后，可在这里查看全片镜序和素材。');
  const scenes = sceneGroups(item, timing);
  const durationMs = total / item.fps * 1000;
  const divisions = Math.min(6, Math.max(1, Math.floor(durationMs / 1000)));
  const ruler = Array.from({ length: divisions + 1 }, (_, index) => {
    const edge = index === 0 ? ' first' : index === divisions ? ' last' : '';
    return `<span class="overview-tick${edge}" style="--start:${index / divisions * 100}%">${timecode(durationMs * index / divisions)}</span>`;
  }).join('');
  const sceneBands = scenes.map(({ scene, start, end, shots: clips }) =>
    overviewShot(selectedShotId, { shot: clips[0]!, start, end }, total, scene.title, escapeHtml(scene.title), 'overview-scene-band')).join('');
  const clips = timing.map((part) => {
    const { shot } = part;
    return overviewShot(selectedShotId, part, total, `${shot.id} · ${shot.title} · ${frameSeconds(shot.duration_frames, item.fps)} 秒`,
      `<strong>${escapeHtml(shot.id)}</strong><span>${escapeHtml(shot.title)}</span>`, 'overview-clip');
  }).join('');
  const references = timing.map((part) => {
    const shot = part.shot;
    const art = referenceImage(item, shot);
    return overviewShot(selectedShotId, part, total, `${shot.id} · ${art?.name ?? '缺参考图'}`, art
      ? `<img src="${escapeHtml(mediaUrl(item, art.id))}" alt="" loading="lazy" decoding="async">`
      : '<span>缺参考图</span>', 'overview-reference');
  }).join('');
  const review = timing.map((part) => {
    const { shot } = part;
    const take = shot.takes.at(-1);
    return `<button type="button" class="overview-segment overview-review-button ${take ? `status-${statusClass(take.status)}` : ''}" style="${trackPosition(part.start, part.end, total)}"
      data-action="overview-review" data-id="${escapeHtml(shot.id)}" ${take ? `data-take="${escapeHtml(take.id)}"` : ''} title="${escapeHtml(`${shot.id} · ${take ? `${takeCode(take)} ${statuses[take.status]}` : '未导入视频'}`)}">
      ${take ? `${takeCode(take)} · ${statuses[take.status]}` : '无视频'}</button>`;
  }).join('');
  const cast = item.draft.characters.map((character) => {
    const appearances = timing.filter(({ shot }) => shot.character_ids.includes(character.id));
    return overviewTrack(character.name, appearances.map((part) => overviewShot(selectedShotId, part, total,
      `${character.name} · ${part.shot.id}`, escapeHtml(part.shot.id), 'overview-appearance')).join(''), 'cast');
  }).join('');
  const pending = timing.filter(({ shot }) => shot.takes.some((take) => take.status === 'pending')).length;
  const selected = timing.filter(({ shot }) => shot.selected_take_id).length;
  const jumpOptions = timing.map(({ shot }) => `<option value="${escapeHtml(shot.id)}" ${shot.id === selectedShotId ? 'selected' : ''}>${escapeHtml(`${shot.id} · ${shot.title}`)}</option>`).join('');
  const width = expanded ? `${Math.max(1080, timing.length * 92 + 100)}px` : '100%';
  return `<main class="overview" data-project="${escapeHtml(item.id)}"><div class="panel-heading overview-heading"><div><h1>${escapeHtml(item.title)}</h1>
    <p class="overview-summary"><span>${item.draft.scenes.length} 场</span><span>${timing.length} 镜</span><span>${timecode(durationMs)}</span><span>${item.fps} fps</span><span>待审 ${pending} 镜</span><span>已选 ${selected} 镜</span></p></div>
    <div class="overview-controls"><select id="overview-shot-jump" aria-label="按镜号定位">${jumpOptions}</select><div class="overview-zoom" aria-label="时间轴范围">
      <button type="button" class="button button-small" data-action="overview-zoom" data-expanded="false" aria-pressed="${!expanded}">全览</button>
      <button type="button" class="button button-small" data-action="overview-zoom" data-expanded="true" aria-pressed="${expanded}">展开</button></div></div></div>
    <div class="overview-viewport" aria-label="全片时间轴" role="region" tabindex="0"><div class="overview-board" style="--overview-width:${width};--overview-grid:${100 / divisions}%">
      ${overviewTrack('时间', ruler, 'ruler')}${overviewTrack('场次', sceneBands, 'scenes')}${overviewTrack('分镜', clips, 'clips')}${overviewTrack('参考图', references, 'references')}
      ${overviewTrack('视频审查', review, 'reviews')}${overviewAudio(item, timing, total, selectedShotId)}${cast}
    </div></div>${overviewDetail(item, shot ?? timing[0]!.shot)}</main>`;
}
