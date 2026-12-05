import { HOOK_TARGET_SHOTS, assetById, characterPrimaryImage, hookedEntriesForNode, mediaUrl } from './project.js';
import type { CharacterNote, CustomTrack, CustomTrackEntry, Project, TrackModule } from './project.js';
import { escapeHtml, renderMarkdown } from './view.js';

export const allTrackModules: { id: TrackModule; label: string; icon: string }[] = [
  { id: 'image', label: '图片', icon: '🖼' },
  { id: 'audio', label: '音频', icon: '🔊' },
  { id: 'video', label: '视频', icon: '🎬' },
  { id: 'text', label: 'Markdown', icon: '📝' },
  { id: 'character', label: '角色卡', icon: '👤' },
  { id: 'hook', label: 'Hook 挂载', icon: '🔗' },
];

export function notesToMarkdown(notes?: CharacterNote[]): string {
  if (!notes?.length) return '';
  if (notes.length === 1 && !notes[0]!.title?.trim()) return notes[0]!.content ?? '';
  return notes.map((n) => {
    const title = n.title?.trim();
    const body = (n.content ?? '').trim();
    return title ? `### ${title}\n${body}` : body;
  }).filter(Boolean).join('\n\n');
}

export function hookedCardsSection(
  project: Project,
  targetTrackId: string,
  startShotId: string,
  endShotId?: string | null,
): string {
  const groups = hookedEntriesForNode(project, targetTrackId, startShotId, endShotId);
  if (!groups.length) return '';
  const byCharacter = new Map(project.draft.characters.map((c) => [c.id, c]));
  const body = groups.map(({ track, entries }) => {
    const cards = entries.map((entry) => {
      const imgs = entryImages(entry);
      const thumbs = imgs.map((aid) => {
        const asset = assetById(project, aid);
        if (!asset) return '';
        return `<button type="button" class="hooked-card-thumb" data-action="timeline-preview-image" data-asset="${escapeHtml(asset.id)}" title="预览 ${escapeHtml(asset.name)}">
          <img src="${escapeHtml(mediaUrl(project, asset.id, 160))}" alt="${escapeHtml(asset.name)}" loading="lazy" decoding="async">
        </button>`;
      }).join('');
      const chars = (entry.character_ids ?? []).map((cid) => {
        const ch = byCharacter.get(cid);
        if (!ch) return '';
        const thumb = characterPrimaryImage(project, ch);
        return `<span class="marker-char-chip">${thumb ? `<img src="${escapeHtml(mediaUrl(project, thumb.id, 64))}" alt="" loading="lazy" decoding="async">` : ''}${escapeHtml(ch.name)}</span>`;
      }).join('');
      const mdHtml = renderMarkdown(notesToMarkdown(entry.notes));
      const audios = (entry.audio_asset_ids ?? []).map((aid) => {
        const asset = assetById(project, aid);
        return asset ? `<audio controls preload="metadata" class="hooked-card-audio" src="${escapeHtml(mediaUrl(project, asset.id))}"></audio>` : '';
      }).join('');
      const spanText = entry.end_shot_id ? `${entry.shot_id}–${entry.end_shot_id}` : entry.shot_id;
      return `<div class="hooked-card-item">
        <div class="hooked-card-head">
          <span class="hooked-card-title">${escapeHtml(entry.label || spanText)}</span>
          <span class="meta">${escapeHtml(spanText)}</span>
          <button type="button" class="button button-small button-quiet" data-action="timeline-open" data-kind="custom" data-id="${escapeHtml(track.id)}" data-item-id="${escapeHtml(entry.id)}" data-shot-id="${escapeHtml(entry.shot_id)}">查看</button>
        </div>
        ${thumbs ? `<div class="hooked-card-thumbs">${thumbs}</div>` : ''}
        ${chars ? `<div class="hooked-card-chars">${chars}</div>` : ''}
        ${mdHtml}
        ${audios}
      </div>`;
    }).join('');
    return `<div class="hooked-track-group">
      <div class="hooked-track-label">🔗 ${escapeHtml(track.title)}</div>
      <div class="hooked-card-list">${cards}</div>
    </div>`;
  }).join('');
  return `<section class="hooked-cards-section" aria-label="已挂载节点信息">${body}</section>`;
}

export function trackModules(track?: CustomTrack): TrackModule[] {
  return track?.modules?.length ? track.modules : ['image', 'text'];
}

function entryImages(entry?: CustomTrackEntry): string[] {
  if (!entry) return [];
  const ids = [...(entry.image_asset_ids ?? [])];
  if (entry.image_asset_id && !ids.includes(entry.image_asset_id)) ids.unshift(entry.image_asset_id);
  return ids;
}

function noteBlockHtml(note: CharacterNote): string {
  return `<div class="card-note-item" data-note-item data-note-id="${escapeHtml(note.id)}">
    <div class="card-note-header">
      <input type="text" name="note_title" value="${escapeHtml(note.title)}" placeholder="文本块标题（如：构图说明、音效备注）" required>
      <button type="button" class="button button-small button-quiet" data-note-action="remove">删除</button>
    </div>
    <textarea name="note_content" rows="2" placeholder="输入说明内容...">${escapeHtml(note.content)}</textarea>
  </div>`;
}

function moduleBadges(modules: TrackModule[]): string {
  return modules.map((mod) => {
    const spec = allTrackModules.find((item) => item.id === mod);
    return spec ? `<span class="module-pill">${spec.icon} ${spec.label}</span>` : '';
  }).join('');
}

function entryEditor(project: Project, track: CustomTrack, entry?: CustomTrackEntry, activeShotId?: string): string {
  const trackId = escapeHtml(track.id);
  const entryId = escapeHtml(entry?.id ?? '');
  const selectedId = entry?.shot_id ?? activeShotId;
  const shot = project.draft.shots.find((item) => item.id === selectedId) ?? project.draft.shots[0];
  const modules = new Set(trackModules(track));

  const imgIds = entryImages(entry);
  const audioIds = entry?.audio_asset_ids ?? [];
  const videoIds = entry?.video_asset_ids ?? [];
  const charIds = entry?.character_ids ?? [];
  const notes = entry?.notes ?? [];

  const imageCard = modules.has('image') ? (() => {
    const existing = project.assets.filter((a) => a.kind === 'image' && !imgIds.includes(a.id));
    const grid = imgIds.map((aid, idx) => {
      const asset = assetById(project, aid);
      if (!asset) return '';
      return `<div class="card-media-tile">
        <button type="button" class="card-media-thumb" data-action="timeline-preview-image" data-asset="${escapeHtml(asset.id)}" title="预览 ${escapeHtml(asset.name)}">
          <img src="${escapeHtml(mediaUrl(project, asset.id))}" alt="${escapeHtml(asset.name)}">
        </button>
        <div class="card-media-meta">
          <span class="card-media-name">${idx === 0 ? '★ ' : ''}${escapeHtml(asset.name)}</span>
          ${entry ? `<button type="button" class="button button-small button-quiet" data-action="custom-entry-remove-asset" data-id="${trackId}" data-item-id="${entryId}" data-kind="image" data-asset="${escapeHtml(asset.id)}">移除</button>` : ''}
        </div>
      </div>`;
    }).join('');
    return `<section class="card stack modular-card">
      <div class="panel-heading">
        <h3>🖼 图片卡片 (${imgIds.length})</h3>
        ${entry ? `<button type="button" class="button button-small" data-action="custom-entry-upload" data-id="${trackId}" data-item-id="${entryId}" data-kind="image">＋ 上传图片</button>` : '<span class="meta">保存标注后可上传</span>'}
      </div>
      ${grid ? `<div class="card-media-grid">${grid}</div>` : '<p class="empty-text">暂无图片</p>'}
      ${entry && existing.length ? `<form class="inline-attach" data-form="custom-entry-attach" data-track-id="${trackId}" data-entry-id="${entryId}" data-kind="image">
        <select name="asset_id">${existing.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select>
        <button type="submit" class="button button-small">关联已有图</button>
      </form>` : ''}
    </section>`;
  })() : '';

  const audioCard = modules.has('audio') ? (() => {
    const existing = project.assets.filter((a) => a.kind === 'audio' && !audioIds.includes(a.id));
    const list = audioIds.map((aid) => {
      const asset = assetById(project, aid);
      if (!asset) return '';
      return `<div class="card-audio-item">
        <div class="panel-heading">
          <strong>${escapeHtml(asset.name)}</strong>
          ${entry ? `<button type="button" class="button button-small button-quiet" data-action="custom-entry-remove-asset" data-id="${trackId}" data-item-id="${entryId}" data-kind="audio" data-asset="${escapeHtml(asset.id)}">移除</button>` : ''}
        </div>
        <audio controls preload="metadata" src="${escapeHtml(mediaUrl(project, asset.id))}"></audio>
      </div>`;
    }).join('');
    return `<section class="card stack modular-card">
      <div class="panel-heading">
        <h3>🔊 音频卡片 (${audioIds.length})</h3>
        ${entry ? `<button type="button" class="button button-small" data-action="custom-entry-upload" data-id="${trackId}" data-item-id="${entryId}" data-kind="audio">＋ 上传音频</button>` : '<span class="meta">保存标注后可上传</span>'}
      </div>
      ${list ? `<div class="card-audio-list">${list}</div>` : '<p class="empty-text">暂无音频</p>'}
      ${entry && existing.length ? `<form class="inline-attach" data-form="custom-entry-attach" data-track-id="${trackId}" data-entry-id="${entryId}" data-kind="audio">
        <select name="asset_id">${existing.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select>
        <button type="submit" class="button button-small">关联已有音频</button>
      </form>` : ''}
    </section>`;
  })() : '';

  const videoCard = modules.has('video') ? (() => {
    const existing = project.assets.filter((a) => a.kind === 'video' && !videoIds.includes(a.id));
    const list = videoIds.map((aid) => {
      const asset = assetById(project, aid);
      if (!asset) return '';
      return `<div class="card-audio-item">
        <div class="panel-heading">
          <strong>${escapeHtml(asset.name)}</strong>
          ${entry ? `<button type="button" class="button button-small button-quiet" data-action="custom-entry-remove-asset" data-id="${trackId}" data-item-id="${entryId}" data-kind="video" data-asset="${escapeHtml(asset.id)}">移除</button>` : ''}
        </div>
        <video controls preload="metadata" src="${escapeHtml(mediaUrl(project, asset.id))}" style="width:100%;border-radius:4px"></video>
      </div>`;
    }).join('');
    return `<section class="card stack modular-card">
      <div class="panel-heading">
        <h3>🎬 视频卡片 (${videoIds.length})</h3>
        ${entry ? `<button type="button" class="button button-small" data-action="custom-entry-upload" data-id="${trackId}" data-item-id="${entryId}" data-kind="video">＋ 上传视频</button>` : '<span class="meta">保存标注后可上传</span>'}
      </div>
      ${list ? `<div class="card-audio-list">${list}</div>` : '<p class="empty-text">暂无视频</p>'}
      ${entry && existing.length ? `<form class="inline-attach" data-form="custom-entry-attach" data-track-id="${trackId}" data-entry-id="${entryId}" data-kind="video">
        <select name="asset_id">${existing.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select>
        <button type="submit" class="button button-small">关联已有视频</button>
      </form>` : ''}
    </section>`;
  })() : '';

  const characterSection = modules.has('character') ? `<section class="card-section">
    <div class="panel-heading">
      <h3>👤 角色卡引用</h3>
      <button type="button" class="button button-small" data-action="timeline-open" data-kind="characters">角色卡库</button>
    </div>
    <div class="shot-cast-list">${project.draft.characters.map((person) => {
      const thumb = characterPrimaryImage(project, person);
      const checked = charIds.includes(person.id);
      return `<label class="shot-cast-option">
        <input type="checkbox" name="character_ids" value="${escapeHtml(person.id)}" ${checked ? 'checked' : ''}>
        ${thumb ? `<img class="character-thumb small" src="${escapeHtml(mediaUrl(project, thumb.id))}" alt="">` : '<span class="character-thumb small placeholder">角</span>'}
        <span class="shot-cast-name"><strong>${escapeHtml(person.name)}</strong></span>
        <button type="button" class="button button-small button-quiet" data-action="timeline-open" data-kind="cast" data-id="${escapeHtml(person.id)}">查看</button>
      </label>`;
    }).join('') || '<p class="empty-text">暂无角色卡</p>'}</div>
  </section>` : '';

  const markdownText = notesToMarkdown(notes);
  const textSection = modules.has('text') ? `<section class="card-section md-editor-section">
    <div class="panel-heading">
      <h3>📝 Markdown 正文</h3>
      <span class="meta">支持 # 标题 / - 列表 / **加粗** / &gt; 引用</span>
    </div>
    <textarea class="md-textarea" name="markdown" rows="6" placeholder="直接用 Markdown 写说明、构图要点或台词笔记...">${escapeHtml(markdownText)}</textarea>
    <div class="md-preview" data-md-preview ${markdownText.trim() ? '' : 'hidden'}>${renderMarkdown(markdownText)}</div>
  </section>` : '';

  return `<form class="stack card modular-card" data-form="custom-entry" data-track-id="${trackId}" data-entry-id="${entryId}">
    <div class="panel-heading">
      <div><h3>${escapeHtml(track.title)} · ${entry ? '编辑卡片' : '新建卡片'}</h3><div class="module-pills">${moduleBadges(trackModules(track))}</div></div>
      <button type="button" class="button button-small" data-action="timeline-open" data-kind="custom" data-id="${trackId}">返回轨道</button>
    </div>
    <label class="field">起始镜头<select name="shot_id" required>${project.draft.shots.map((item) =>
      `<option value="${escapeHtml(item.id)}" ${item.id === shot?.id ? 'selected' : ''}>${escapeHtml(item.id)} · ${escapeHtml(item.title)}</option>`).join('')}</select></label>
    <label class="field">结束镜头（跨镜范围，留空 = 仅起始镜）<select name="end_shot_id"><option value="">仅当前镜头</option>${project.draft.shots.map((item) =>
      `<option value="${escapeHtml(item.id)}" ${item.id === entry?.end_shot_id ? 'selected' : ''}>${escapeHtml(item.id)} · ${escapeHtml(item.title)}</option>`).join('')}</select></label>
    <label class="field">镜内帧（留空 = 整镜）<input type="number" name="offset_frames" min="0" max="${(shot?.duration_frames ?? 1) - 1}" step="1"
      value="${entry?.offset_frames ?? ''}" placeholder="留空表示覆盖整镜"></label>
    <label class="field">卡片标题<input name="label" value="${escapeHtml(entry?.label ?? '')}" placeholder="时间轴上显示的简短标签"></label>
    ${characterSection}
    ${textSection}
    <div class="actions">
      ${entry ? `<button type="button" class="button button-quiet" data-action="timeline-entry-delete" data-id="${trackId}" data-item-id="${entryId}">移除卡片</button>` : ''}
      <button type="submit" class="button button-primary" ${shot ? '' : 'disabled'}>保存卡片</button>
    </div>
  </form>
  ${imageCard}
  ${audioCard}
  ${videoCard}
  ${entry ? hookedCardsSection(project, track.id, entry.shot_id, entry.end_shot_id) : ''}`;
}

export function customTrackEditor(project: Project, track?: CustomTrack, entryId?: string, activeShotId?: string): string {
  if (track && entryId !== undefined) {
    return entryEditor(project, track, track.entries.find((item) => item.id === entryId), activeShotId);
  }
  const id = escapeHtml(track?.id ?? '');
  const entries = track?.entries ?? [];
  const selected = new Set(trackModules(track));
  const moduleChecks = allTrackModules.map((mod) => `<label class="module-check">
    <input type="checkbox" name="modules" value="${mod.id}" ${selected.has(mod.id) ? 'checked' : ''}>
    <span>${mod.icon} ${mod.label}</span>
  </label>`).join('');

  const trackIndex = track ? project.custom_tracks.findIndex((t) => t.id === track.id) : -1;
  const actions = track ? `<div class="actions">
    <button type="button" class="button button-primary" data-action="timeline-custom-entry-add" data-id="${id}"
      ${project.draft.shots.length ? '' : 'disabled'}>＋ 添加轨道卡片</button>
    <button type="button" class="button button-small" data-action="timeline-custom-move" data-id="${id}" data-step="-1" ${trackIndex <= 0 ? 'disabled' : ''}>↑ 上移</button>
    <button type="button" class="button button-small" data-action="timeline-custom-move" data-id="${id}" data-step="1" ${trackIndex >= project.custom_tracks.length - 1 ? 'disabled' : ''}>↓ 下移</button>
    <button type="button" class="button button-quiet" data-action="timeline-custom-delete" data-id="${id}">删除轨道</button>
  </div>` : '';

  const hookTarget = track?.hook_target_track_id?.trim() || HOOK_TARGET_SHOTS;
  const hookTargetOptions = [
    `<option value="${HOOK_TARGET_SHOTS}" ${hookTarget === HOOK_TARGET_SHOTS ? 'selected' : ''}>分镜（点击分镜时默认展示）</option>`,
    ...project.custom_tracks
      .filter((t) => t.id !== track?.id)
      .map((t) => `<option value="${escapeHtml(t.id)}" ${hookTarget === t.id ? 'selected' : ''}>${escapeHtml(t.title)}（点击该轴节点时默认展示）</option>`),
  ].join('');

  return `<form class="card stack modular-card" data-form="custom-track" data-track-id="${id}">
    <h3>${track ? '轨道规范设置' : '新建模块化轨道'}</h3>
    <label class="field">轨道名称<input name="title" value="${escapeHtml(track?.title ?? '')}" placeholder="如：环境参考、音效参考、特效参考" required></label>
    <div class="field"><span>支持的内容卡片格式（多选）</span>
      <div class="module-check-grid">${moduleChecks}</div>
    </div>
    <label class="field">🔗 Hook 挂载目标轴（勾选「Hook 挂载」后生效）
      <select name="hook_target_track_id">${hookTargetOptions}</select>
    </label>
    <div class="actions"><button type="submit" class="button ${track ? '' : 'button-primary'}">保存轨道规范</button></div>
  </form>${actions}${track ? `<section class="card-section"><h3>轨道卡片 (${entries.length})</h3>${entries.length ? `<ul class="timeline-panel-list timeline-track-entries">${entries.map((item) => {
    const imgs = entryImages(item).length;
    const auds = item.audio_asset_ids?.length ?? 0;
    const vids = item.video_asset_ids?.length ?? 0;
    const chars = item.character_ids?.length ?? 0;
    const meta = [imgs ? `${imgs}图` : '', auds ? `${auds}音` : '', vids ? `${vids}视` : '', chars ? `${chars}角` : ''].filter(Boolean).join('·');
    return `<li><button class="button" type="button" data-action="timeline-open" data-kind="custom" data-id="${id}" data-item-id="${escapeHtml(item.id)}" data-shot-id="${escapeHtml(item.shot_id)}">
      ${escapeHtml(item.shot_id)} · ${item.offset_frames == null ? '整镜' : `第 ${item.offset_frames} 帧`}${item.label ? ` · ${escapeHtml(item.label)}` : ''}${meta ? ` [${meta}]` : ''}</button></li>`;
  }).join('')}</ul>`
    : '<p class="empty-text">暂无卡片</p>'}</section>` : ''}`;
}

export function bindCustomTrackEditor(root: HTMLElement, project: Project): (() => void) | undefined {
  const form = root.querySelector<HTMLFormElement>('form[data-form=custom-entry]');
  if (!form) return;
  const shots = form.querySelector<HTMLSelectElement>('[name=shot_id]');
  const point = form.querySelector<HTMLInputElement>('[name=offset_frames]');
  shots?.addEventListener('change', () => {
    const shot = project.draft.shots.find((item) => item.id === shots.value);
    if (shot && point) point.max = String(shot.duration_frames - 1);
  });
  const mdInput = form.querySelector<HTMLTextAreaElement>('textarea[name=markdown]');
  const mdPreview = form.querySelector<HTMLElement>('[data-md-preview]');
  mdInput?.addEventListener('input', () => {
    if (!mdPreview) return;
    const html = renderMarkdown(mdInput.value);
    mdPreview.innerHTML = html;
    mdPreview.hidden = !html;
  });
  return undefined;
}
