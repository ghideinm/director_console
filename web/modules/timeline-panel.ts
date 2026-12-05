import { characterCardPanel, charactersHubPanel, libraryCardEditorPanel, shotCastPanel } from './character-cards.js';
import { customTrackEditor } from './custom-tracks.js';
import { assetById, mediaUrl, referenceImage, referenceImages, reviewOwnerShot, reviewedTake } from './project.js';
import type { LibraryCard, Project, Scene, Shot, Entity } from './project.js';
import { referencesPanel } from './references.js';
import { reviewFrameStatus, reviewPanel, reviewVersionInfo, videoPlayer } from './review.js';
import { transitionPanel } from './transitions.js';
import { escapeHtml, takeCode } from './view.js';

export type TimelineKind = 'add' | 'story' | 'locations' | 'scenes' | 'characters' | 'shots' | 'references' | 'reviews' | 'sounds'
  | 'scene' | 'shot' | 'reference' | 'review' | 'audio' | 'cast' | 'shot-cast' | 'library-card' | 'transition' | 'custom' | 'location';

export interface TimelineTarget {
  kind: TimelineKind;
  id?: string;
  shotId?: string;
  entryId?: string;
  context?: TimelineTarget;
}

interface DraftEditors {
  story: () => string;
  scene: (scene?: Scene) => string;
  shot: (shot?: Shot) => string;
  entity: (type: 'characters' | 'locations', entity?: Entity) => string;
}

const labels: Record<TimelineKind, string> = {
  add: '添加', story: '剧情', locations: '场景', scenes: '场次', characters: '角色卡库', shots: '分镜', references: '参考图', reviews: '视频审查', sounds: '声音',
  scene: '场次', shot: '分镜', reference: '参考图', review: '视频审查',
  audio: '声音', cast: '角色卡', 'shot-cast': '本镜出场角色', 'library-card': '全局角色卡', transition: '转场效果', custom: '自定义轨道', location: '场景',
};

function audioPanel(project: Project, shot: Shot, cueId?: string): string {
  const cues = project.audio.filter((item) => item.shot_id === shot.id && (!cueId || item.id === cueId));
  return `<section class="inspector-section"><h3>音效参考</h3>
    ${cues.length ? `<div class="asset-list">${cues.map((cue) => {
      const asset = assetById(project, cue.asset_id);
      return `<form class="asset-row audio-cue" data-form="move-audio" data-id="${escapeHtml(cue.id)}"><span class="cue-name">${escapeHtml(asset?.name ?? '素材缺失')}</span><label class="field">起点（秒）<input type="number" name="offset" min="0" max="${(shot.duration_frames - 1) / project.fps}" step="any" value="${cue.offset_frames / project.fps}" required></label><button class="button button-small" type="submit">应用</button><button class="button button-small" data-action="remove-audio" data-id="${escapeHtml(cue.id)}" type="button">移除</button></form>`;
    }).join('')}</div>` : '<p class="empty-text">这一镜暂无音效参考</p>'}
    <div class="actions audio-upload"><label class="field">镜内起点（秒）<input id="audio-offset" type="number" min="0" max="${(shot.duration_frames - 1) / project.fps}" step="any" value="0"></label><button type="button" class="button button-small" data-action="upload" data-kind="audio">添加音频</button></div>
  </section>`;
}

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

function group(project: Project, kind: TimelineKind, shot: Shot | undefined, libraryCards: LibraryCard[]): string | undefined {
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
    return charactersHubPanel(project, libraryCards);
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

function contextualAdd(target: TimelineTarget | undefined, shot: Shot | undefined): string {
  if (target?.kind === 'custom' && target.id) {
    return timelineButton('timeline-custom-entry-add', 'custom', '在当前轨道添加卡片', { id: target.id, shotId: shot?.id });
  }
  return '';
}

function content(project: Project, target: TimelineTarget, active: Shot | undefined, editors: DraftEditors, libraryCards: LibraryCard[]): string {
  const { kind, id, entryId } = target;
  const found = group(project, kind, active, libraryCards);
  if (found !== undefined) return found;
  const shot = project.draft.shots.find((item) => item.id === (kind === 'audio' || kind === 'shot-cast' || kind === 'transition' ? target.shotId : id)) ?? active;
  switch (kind) {
    case 'add': {
      const items: { kind: TimelineKind; label: string }[] = [
        { kind: 'custom', label: '新建轨道' },
        { kind: 'shot', label: '添加分镜' },
        { kind: 'cast', label: '新建角色卡' },
        { kind: 'library-card', label: '新建全局角色卡（跨项目）' },
      ];
      return contextualAdd(target.context, active) + list(items.map((entry) =>
        timelineButton('timeline-create', entry.kind, entry.label, { shotId: active?.id })));
    }
    case 'story': return editors.story();
    case 'custom': return customTrackEditor(project, project.custom_tracks.find((track) => track.id === id), entryId, active?.id);
    case 'scene': return project.draft.locations.length
      ? editors.scene(project.draft.scenes.find((scene) => scene.id === id))
      : '<p class="empty-text">建立场景后即可添加场次。</p>' + timelineButton('timeline-create', 'location', '添加场景');
    case 'shot': return editors.shot(project.draft.shots.find((item) => item.id === id));
    case 'cast': return characterCardPanel(project, project.draft.characters.find((item) => item.id === id), libraryCards, target.shotId);
    case 'shot-cast': return shot ? shotCastPanel(project, shot, libraryCards) : '<p class="empty-text">先选择分镜。</p>';
    case 'library-card': return libraryCardEditorPanel(libraryCards.find((card) => card.id === id), project);
    case 'transition': return shot ? transitionPanel(project, shot) : '<p class="empty-text">先选择分镜。</p>';
    case 'location': return editors.entity('locations', project.draft.locations.find((location) => location.id === id));
    case 'reference': return shot ? imagePreview(project, shot, entryId) : '<p class="empty-text">先添加分镜。</p>';
    case 'review': {
      if (!shot) return '<p class="empty-text">先添加分镜。</p>';
      const owner = reviewOwnerShot(project, shot);
      const inherited = owner.id !== shot.id;
      const take = reviewedTake(owner, entryId);
      const asset = take && assetById(project, take.asset_id);
      const art = referenceImage(project, shot) ?? (inherited ? referenceImage(project, owner) : undefined);
      const notice = inherited
        ? `<p class="meta">二级子镜 · 审查视频与意见继承自 <strong>${escapeHtml(owner.id)}</strong></p>`
        : '';
      return `${notice}${reviewVersionInfo(owner, take)}${take && asset ? `<div class="stage timeline-media">${videoPlayer(project, owner, take, asset, art, 'timeline-review-video')}</div>${reviewFrameStatus}` : ''}
        <div class="actions"><button type="button" class="button" data-action="upload" data-kind="video">${inherited ? `给父镜 ${escapeHtml(owner.id)} 导入视频` : '导入视频版本'}</button>
        <button type="button" class="button" data-action="timeline-full-review">打开完整审查${take ? ` · ${takeCode(take)}` : ''}</button>
        ${take ? `<button type="button" class="button button-quiet" data-action="remove-take" data-id="${escapeHtml(take.id)}" data-shot-id="${escapeHtml(owner.id)}">删除此版本</button>` : ''}</div>${reviewPanel(project, shot, take)}`;
    }
    case 'audio': {
      if (!shot) return '<p class="empty-text">先添加分镜。</p>';
      const cue = project.audio.find((item) => item.id === id);
      const asset = cue && assetById(project, cue.asset_id);
      return `${asset ? `<audio controls preload="metadata" src="${escapeHtml(mediaUrl(project, asset.id))}" aria-label="${escapeHtml(asset.name)}"></audio>` : ''}
        ${audioPanel(project, shot, cue?.id)}`;
    }
    default: return '';
  }
}

export function timelinePanel(project: Project, target: TimelineTarget, active: Shot | undefined, editors: DraftEditors, libraryCards: LibraryCard[] = []): string {
  return `<aside class="timeline-panel" data-kind="${target.kind}" aria-labelledby="timeline-panel-title">
    <header class="timeline-panel-header"><h2 id="timeline-panel-title" tabindex="-1">${labels[target.kind]}</h2>
      <div class="actions">${target.kind === 'add' ? '' : '<button class="button button-small" type="button" data-action="timeline-add">添加</button>'}
      <button class="button button-small" type="button" data-action="timeline-cancel" hidden>取消修改</button>
      <button class="button button-icon" type="button" data-action="timeline-close" aria-label="关闭详情">×</button></div></header>
    <p class="timeline-panel-error" data-timeline-error role="alert" hidden></p>
    <div class="timeline-panel-body stack">${content(project, target, active, editors, libraryCards)}</div>
  </aside>`;
}
