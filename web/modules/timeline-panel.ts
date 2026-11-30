import { customTrackEditor } from './custom-tracks.js';
import { generationForm } from './generation.js';
import { audioPanel } from './preview.js';
import { assetById, mediaUrl, referenceImage, referenceImages, reviewedTake } from './project.js';
import type { Project, Scene, Shot, Entity } from './project.js';
import { referencesPanel } from './references.js';
import { reviewFrameStatus, reviewPanel, reviewVersionInfo, videoPlayer } from './review.js';
import { escapeHtml, takeCode } from './view.js';

export type TimelineKind = 'add' | 'locations' | 'scenes' | 'characters' | 'shots' | 'references' | 'reviews' | 'sounds'
  | 'scene' | 'shot' | 'batch' | 'reference' | 'review' | 'audio' | 'cast' | 'custom' | 'location';

export interface TimelineTarget {
  kind: TimelineKind;
  id?: string;
  shotId?: string;
  entryId?: string;
  context?: TimelineTarget;
}

interface DraftEditors {
  scene: (scene?: Scene) => string;
  shot: (shot?: Shot) => string;
  entity: (type: 'characters' | 'locations', entity?: Entity) => string;
}

const labels: Record<TimelineKind, string> = {
  add: '添加', locations: '场景', scenes: '场次', characters: '人物', shots: '分镜', references: '参考图', reviews: '视频审查', sounds: '声音',
  scene: '场次', shot: '分镜', batch: '生成批次', reference: '参考图', review: '视频审查',
  audio: '声音', cast: '人物', custom: '自定义轨道', location: '场景',
};

export function timelineAttributes(target: TimelineTarget, action = 'timeline-open'): string {
  return `data-action="${action}" data-kind="${target.kind}"
    ${target.id !== undefined ? `data-id="${escapeHtml(target.id)}"` : ''}
    ${target.shotId !== undefined ? `data-shot-id="${escapeHtml(target.shotId)}"` : ''}
    ${target.entryId !== undefined ? `data-item-id="${escapeHtml(target.entryId)}"` : ''}`;
}

function timelineButton(action: string, kind: TimelineKind, label: string, data: Omit<TimelineTarget, 'kind' | 'context'> = {}): string {
  return `<button type="button" class="button" ${timelineAttributes({ kind, ...data }, action)}>${escapeHtml(label)}</button>`;
}

function list(items: string[]): string {
  return items.length ? `<ul class="timeline-panel-list">${items.map((item) => `<li>${item}</li>`).join('')}</ul>`
    : '<p class="empty-text">暂无条目</p>';
}

function group(project: Project, kind: TimelineKind, shot: Shot | undefined): string | undefined {
  if (kind === 'locations') {
    return timelineButton('timeline-create', 'location', '添加场景') +
      list(project.draft.locations.map((location) => timelineButton('timeline-open', 'location', location.name, { id: location.id })));
  }
  if (kind === 'scenes') {
    const scheduled = new Set(project.draft.shots.map((item) => item.scene_id));
    return timelineButton('timeline-create', 'scene', '添加场次') +
      list(project.draft.scenes.map((scene) => timelineButton('timeline-open', 'scene',
        scheduled.has(scene.id) ? scene.title : `${scene.title} · 未排分镜`, { id: scene.id })));
  }
  if (kind === 'characters') {
    return timelineButton('timeline-create', 'cast', '添加人物') +
      list(project.draft.characters.map((person) => timelineButton('timeline-open', 'cast', person.name, { id: person.id })));
  }
  if (kind === 'sounds') {
    return (shot ? timelineButton('timeline-create', 'audio', `给 ${shot.id} 添加声音`, { shotId: shot.id }) : '') +
      list(project.audio.map((cue) => {
        const name = assetById(project, cue.asset_id)?.name ?? '素材缺失';
        return timelineButton('timeline-open', 'audio', `${cue.shot_id} · ${name}`, { id: cue.id, shotId: cue.shot_id });
      }));
  }
  if (kind !== 'shots' && kind !== 'references' && kind !== 'reviews') return;
  const object = kind === 'shots' ? 'shot' : kind === 'references' ? 'reference' : 'review';
  const add = object === 'shot' || shot
    ? timelineButton('timeline-create', object, object === 'shot' ? '添加分镜' : `给 ${shot!.id} 添加${object === 'reference' ? '参考图' : '视频版本'}`, { shotId: shot?.id }) : '';
  return add + list(project.draft.shots.map((item) =>
    timelineButton('timeline-open', object, `${item.id} · ${item.title}`, { id: item.id })));
}

function imagePreview(project: Project, shot: Shot, entryId?: string): string {
  const images = referenceImages(project, shot);
  const active = images.find((image) => image.id === entryId) ?? images[0];
  const options = project.assets.filter((asset) => asset.kind === 'image' && !shot.reference_asset_ids.includes(asset.id));
  return `${active ? `<button class="timeline-image-preview" type="button" data-action="preview-reference"
    data-id="${escapeHtml(shot.id)}" data-asset="${escapeHtml(active.id)}" aria-label="预览 ${escapeHtml(active.name)}">
    <img src="${escapeHtml(mediaUrl(project, active.id))}" alt="${escapeHtml(active.name)}"></button>` : ''}
    ${referencesPanel(project, shot)}
    ${options.length ? `<form class="stack" data-form="timeline-reference" data-id="${escapeHtml(shot.id)}">
      <label class="field">选用已有图片<select name="asset_id">${options.map((asset) => `<option value="${escapeHtml(asset.id)}">${escapeHtml(asset.name)}</option>`).join('')}</select></label>
      <div class="actions"><button class="button" type="submit">关联参考图</button></div></form>` : ''}`;
}

function actor(project: Project, target: TimelineTarget, editors: DraftEditors): string {
  const person = project.draft.characters.find((item) => item.id === target.id);
  if (!person || !project.draft.shots.length) return editors.entity('characters', person);
  const shot = project.draft.shots.find((item) => item.id === target.shotId);
  const appearances = project.draft.shots.filter((item) => item.character_ids.includes(person.id));
  return `${shot ? `<form class="card stack" data-form="timeline-cast" data-id="${escapeHtml(person.id)}" data-shot-id="${escapeHtml(shot.id)}">
    <label><input type="checkbox" name="appears" ${shot.character_ids.includes(person.id) ? 'checked' : ''}> 在 ${escapeHtml(shot.id)} · ${escapeHtml(shot.title)} 出场</label>
    <div class="actions"><button class="button" type="submit">保存出场</button></div></form>` : ''}
    ${editors.entity('characters', person)}<h3>出场镜头</h3>${list(appearances.map((item) =>
      timelineButton('timeline-open', 'cast', `${item.id} · ${item.title}`, { id: person.id, shotId: item.id })))}
    <form class="stack" data-form="timeline-cast-jump" data-navigation data-id="${escapeHtml(person.id)}">
      <label class="field">选择镜头<select name="shot_id" required>${project.draft.shots.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.id)} · ${escapeHtml(item.title)}</option>`).join('')}</select></label>
      <div class="actions"><button class="button" type="submit">编辑出场</button></div>
    </form>`;
}

function contextualAdd(target: TimelineTarget | undefined, shot: Shot | undefined): string {
  if (target?.kind === 'custom' && target.id) {
    return timelineButton('timeline-custom-entry-add', 'custom', '在当前轨道添加标注', { id: target.id, shotId: shot?.id });
  }
  if (target?.kind === 'batch' && target.id) {
    return timelineButton('timeline-open', 'batch', '在当前批次加入镜头', { id: target.id });
  }
  if (target?.kind === 'scene' && target.id) {
    return timelineButton('timeline-create', 'shot', '在当前场次添加分镜', { id: target.id });
  }
  if (target?.kind === 'cast' && target.id && shot) {
    return timelineButton('timeline-open', 'cast', `编辑人物在 ${shot.id} 的出场`, { id: target.id, shotId: shot.id });
  }
  if (!target) return '';
  const kinds: Partial<Record<TimelineKind, TimelineKind>> = {
    locations: 'location', location: 'location', characters: 'cast',
    scenes: 'scene', shots: 'shot', references: 'reference', reference: 'reference',
    reviews: 'review', review: 'review', sounds: 'audio', audio: 'audio',
  };
  const kind = kinds[target.kind];
  if (!kind || (!shot && ['reference', 'review', 'audio'].includes(kind))) return '';
  const label = kind === 'review' ? '视频版本' : labels[kind];
  const scoped = shot && ['reference', 'review', 'audio'].includes(kind);
  return timelineButton('timeline-create', kind, scoped ? `给 ${shot.id} 添加${label}` : `添加${label}`, { shotId: shot?.id });
}

function content(project: Project, target: TimelineTarget, active: Shot | undefined, editors: DraftEditors): string {
  const { kind, id, entryId } = target;
  const found = group(project, kind, active);
  if (found !== undefined) return found;
  const shot = project.draft.shots.find((item) => item.id === (kind === 'audio' ? target.shotId : id)) ?? active;
  switch (kind) {
    case 'add': {
      const kinds: TimelineKind[] = ['custom', 'batch', 'scene', 'shot', 'cast', 'location'];
      if (active) kinds.push('reference', 'audio', 'review');
      return contextualAdd(target.context, active) + list(kinds.map((entry) => timelineButton('timeline-create', entry,
        entry === 'review' ? '添加视频版本' : `添加${labels[entry]}`, { shotId: active?.id })));
    }
    case 'custom': return customTrackEditor(project, project.custom_tracks.find((track) => track.id === id), entryId, active?.id);
    case 'batch': return generationForm(project, project.generation_batches.find((batch) => batch.id === id));
    case 'scene': return project.draft.locations.length
      ? editors.scene(project.draft.scenes.find((scene) => scene.id === id))
      : '<p class="empty-text">建立场景后即可添加场次。</p>' + timelineButton('timeline-create', 'location', '添加场景');
    case 'shot': return editors.shot(project.draft.shots.find((item) => item.id === id));
    case 'cast': return actor(project, target, editors);
    case 'location': return editors.entity('locations', project.draft.locations.find((location) => location.id === id));
    case 'reference': return shot ? imagePreview(project, shot, entryId) : '<p class="empty-text">先添加分镜。</p>';
    case 'review': {
      if (!shot) return '<p class="empty-text">先添加分镜。</p>';
      const take = reviewedTake(shot, entryId);
      const asset = take && assetById(project, take.asset_id);
      return `${reviewVersionInfo(shot, take)}${take && asset ? `<div class="stage timeline-media">${videoPlayer(project, shot, take, asset, referenceImage(project, shot), 'timeline-review-video')}</div>${reviewFrameStatus}` : ''}
        <div class="actions"><button type="button" class="button" data-action="upload" data-kind="video">导入视频版本</button>
        <button type="button" class="button" data-action="timeline-full-review">打开完整审查${take ? ` · ${takeCode(take)}` : ''}</button></div>${reviewPanel(project, shot, take)}`;
    }
    case 'audio': {
      if (!shot) return '<p class="empty-text">先添加分镜。</p>';
      const cue = project.audio.find((item) => item.id === id);
      const asset = cue && assetById(project, cue.asset_id);
      return `${asset ? `<audio controls preload="metadata" src="${escapeHtml(mediaUrl(project, asset.id))}" aria-label="${escapeHtml(asset.name)}"></audio>` : ''}
        ${audioPanel(project, shot, cue?.id)}
        <button class="button" type="button" data-action="timeline-full-preview">打开有声预演</button>`;
    }
    default: return '';
  }
}

export function timelinePanel(project: Project, target: TimelineTarget, active: Shot | undefined, editors: DraftEditors): string {
  return `<aside class="timeline-panel" data-kind="${target.kind}" aria-labelledby="timeline-panel-title">
    <header class="timeline-panel-header"><h2 id="timeline-panel-title" tabindex="-1">${labels[target.kind]}</h2>
      <div class="actions">${target.kind === 'add' ? '' : '<button class="button button-small" type="button" data-action="timeline-add">添加</button>'}
      <button class="button button-small" type="button" data-action="timeline-cancel" hidden>取消修改</button>
      <button class="button button-icon" type="button" data-action="timeline-close" aria-label="关闭详情">×</button></div></header>
    <p class="timeline-panel-error" data-timeline-error role="alert" hidden></p>
    <div class="timeline-panel-body stack">${content(project, target, active, editors)}</div>
  </aside>`;
}
