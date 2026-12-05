import { assetById, characterPrimaryImage, libraryMediaUrl, mediaUrl } from './project.js';
import type { Character, CharacterNote, LibraryCard, Project, Shot } from './project.js';
import { escapeHtml } from './view.js';

function noteBlockHtml(note: { id?: string; title: string; content: string }): string {
  return `<div class="card-note-item" data-note-item data-note-id="${escapeHtml(note.id ?? '')}">
    <div class="card-note-header">
      <input type="text" name="note_title" value="${escapeHtml(note.title)}" placeholder="文本块标题（如：角色故事、外观设定、声线说明）" required>
      <button type="button" class="button button-small button-quiet" data-note-action="remove" aria-label="删除文本块">删除</button>
    </div>
    <textarea name="note_content" rows="3" placeholder="输入详细内容...">${escapeHtml(note.content)}</textarea>
  </div>`;
}

function notesSection(notes: CharacterNote[]): string {
  return `<section class="card-section">
    <div class="panel-heading">
      <h3>自由文本块</h3>
      <div class="actions">
        <button type="button" class="button button-small" data-note-action="add" data-preset="角色故事">＋故事</button>
        <button type="button" class="button button-small" data-note-action="add" data-preset="声线说明">＋声线</button>
        <button type="button" class="button button-small" data-note-action="add">＋文本块</button>
      </div>
    </div>
    <div class="card-notes-list" data-notes-list>
      ${notes.length ? notes.map((note) => noteBlockHtml(note)).join('') : '<p class="empty-text" data-notes-empty>暂无文本块，可点击上方按钮自由添加。</p>'}
    </div>
  </section>`;
}

export function readNotesFromForm(form: HTMLFormElement): CharacterNote[] {
  const items = [...form.querySelectorAll<HTMLElement>('[data-note-item]')];
  return items.map((item) => {
    const title = (item.querySelector<HTMLInputElement>('input[name="note_title"]')?.value ?? '').trim();
    const content = item.querySelector<HTMLTextAreaElement>('textarea[name="note_content"]')?.value ?? '';
    return {
      id: item.dataset.noteId || crypto.randomUUID(),
      title,
      content,
    };
  }).filter((note) => note.title.length > 0);
}

export function bindCharacterCardEditor(root: HTMLElement): void {
  root.addEventListener('click', (event) => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-note-action]');
    if (!button) return;
    const form = button.closest('form');
    const list = form?.querySelector<HTMLElement>('[data-notes-list]');
    if (!list) return;
    if (button.dataset.noteAction === 'add') {
      list.querySelector('[data-notes-empty]')?.remove();
      const preset = button.dataset.preset ?? '';
      list.insertAdjacentHTML('beforeend', noteBlockHtml({ id: crypto.randomUUID(), title: preset, content: '' }));
      const added = list.lastElementChild?.querySelector<HTMLInputElement>('input[name="note_title"]');
      if (added) {
        if (preset) list.lastElementChild?.querySelector<HTMLTextAreaElement>('textarea')?.focus();
        else added.focus();
      }
      form?.dispatchEvent(new Event('editor-change', { bubbles: true }));
    } else if (button.dataset.noteAction === 'remove') {
      button.closest('[data-note-item]')?.remove();
      if (!list.querySelector('[data-note-item]')) {
        list.innerHTML = '<p class="empty-text" data-notes-empty>暂无文本块，可点击上方按钮自由添加。</p>';
      }
      form?.dispatchEvent(new Event('editor-change', { bubbles: true }));
    }
  });
}

function cardSummaryMeta(imageCount: number, audioCount: number, noteCount: number, linked?: boolean): string {
  const parts = [`${imageCount} 图`, `${audioCount} 音`, `${noteCount} 文本块`];
  if (linked) parts.push('已关联全局库');
  return `<span class="meta">${parts.join(' · ')}</span>`;
}

export function charactersHubPanel(project: Project, libraryCards: LibraryCard[]): string {
  const projectCards = project.draft.characters.map((person) => {
    const thumb = characterPrimaryImage(project, person);
    const imgCount = person.image_asset_ids?.length ?? 0;
    const audioCount = person.audio_refs?.length ?? 0;
    const noteCount = person.notes?.length ?? 0;
    return `<li class="character-hub-item">
      <button type="button" class="button character-hub-btn" data-action="timeline-open" data-kind="cast" data-id="${escapeHtml(person.id)}">
        ${thumb ? `<img class="character-thumb" src="${escapeHtml(mediaUrl(project, thumb.id))}" alt="">` : '<span class="character-thumb placeholder">角</span>'}
        <span class="character-hub-info">
          <strong>${escapeHtml(person.name)}</strong>
          ${cardSummaryMeta(imgCount, audioCount, noteCount, !!person.library_card_id)}
        </span>
      </button>
    </li>`;
  }).join('');

  const globalCards = libraryCards.map((card) => {
    const thumb = card.images[0];
    const alreadyInProject = project.draft.characters.find((c) => c.library_card_id === card.id);
    return `<li class="character-hub-item library-card-row">
      <div class="character-hub-main">
        ${thumb ? `<img class="character-thumb" src="${escapeHtml(libraryMediaUrl(card.id, thumb.id))}" alt="">` : '<span class="character-thumb placeholder">库</span>'}
        <div class="character-hub-info">
          <strong>${escapeHtml(card.name)}</strong>
          ${cardSummaryMeta(card.images.length, card.audios.length, card.notes.length)}
        </div>
      </div>
      <div class="actions">
        <button type="button" class="button button-small" data-action="timeline-open" data-kind="library-card" data-id="${escapeHtml(card.id)}">编辑</button>
        <button type="button" class="button button-small button-primary" data-action="library-card-import" data-id="${escapeHtml(card.id)}">${alreadyInProject ? '同步更新' : '引用到本项目'}</button>
      </div>
    </li>`;
  }).join('');

  return `<section class="card-section">
    <div class="panel-heading">
      <h3>本项目角色卡 (${project.draft.characters.length})</h3>
      <button type="button" class="button button-small" data-action="timeline-create" data-kind="cast">＋ 新建</button>
    </div>
    ${projectCards ? `<ul class="character-hub-list">${projectCards}</ul>` : '<p class="empty-text">暂无本项目角色卡</p>'}
  </section>
  <section class="card-section">
    <div class="panel-heading">
      <h3>全局角色卡库（跨项目复用 · ${libraryCards.length}）</h3>
      <button type="button" class="button button-small" data-action="timeline-create" data-kind="library-card">＋ 新建全局卡</button>
    </div>
    ${globalCards ? `<ul class="character-hub-list">${globalCards}</ul>` : '<p class="empty-text">全局库暂无角色卡，可新建或从本项目角色卡一键发布到全局库。</p>'}
  </section>`;
}

export function shotCastPanel(project: Project, shot: Shot, libraryCards: LibraryCard[]): string {
  const rows = project.draft.characters.map((person) => {
    const thumb = characterPrimaryImage(project, person);
    const checked = shot.character_ids.includes(person.id);
    return `<label class="shot-cast-option">
      <input type="checkbox" name="character_ids" value="${escapeHtml(person.id)}" ${checked ? 'checked' : ''}>
      ${thumb ? `<img class="character-thumb small" src="${escapeHtml(mediaUrl(project, thumb.id))}" alt="">` : '<span class="character-thumb small placeholder">角</span>'}
      <span class="shot-cast-name"><strong>${escapeHtml(person.name)}</strong><span class="meta">${person.image_asset_ids?.length ?? 0} 图 · ${person.audio_refs?.length ?? 0} 音</span></span>
      <button type="button" class="button button-small button-quiet" data-action="timeline-open" data-kind="cast" data-id="${escapeHtml(person.id)}" data-shot-id="${escapeHtml(shot.id)}">详情</button>
    </label>`;
  }).join('');

  return `<form class="card stack" data-form="shot-cast" data-shot-id="${escapeHtml(shot.id)}">
    <div class="panel-heading">
      <h3>${escapeHtml(shot.id)} · ${escapeHtml(shot.title)} 出场角色</h3>
    </div>
    <p class="description">勾选本镜头引用的角色卡：</p>
    <div class="shot-cast-list">${rows || '<p class="empty-text">请先创建角色卡或从全局角色卡库引用。</p>'}</div>
    <div class="actions">
      <button type="submit" class="button button-primary">保存本镜角色</button>
      <button type="button" class="button" data-action="timeline-open" data-kind="characters">管理角色卡库 (${libraryCards.length})</button>
    </div>
  </form>`;
}

export function characterCardPanel(
  project: Project,
  person: Character | undefined,
  libraryCards: LibraryCard[],
  shotId?: string,
): string {
  const isNew = !person;
  const notes = person?.notes ?? (isNew ? [
    { id: crypto.randomUUID(), title: '角色故事', content: '' },
    { id: crypto.randomUUID(), title: '外观设定', content: '' },
    { id: crypto.randomUUID(), title: '声线说明', content: '' },
  ] : []);
  const shot = shotId ? project.draft.shots.find((item) => item.id === shotId) : undefined;
  const linkedCard = person?.library_card_id ? libraryCards.find((c) => c.id === person.library_card_id) : undefined;

  const imagesHtml = person ? (() => {
    const ids = person.image_asset_ids ?? [];
    const existingImages = project.assets.filter((a) => a.kind === 'image' && !ids.includes(a.id));
    const cards = ids.map((assetId, idx) => {
      const asset = assetById(project, assetId);
      if (!asset) return '';
      return `<div class="card-media-tile">
        <button type="button" class="card-media-thumb" data-action="timeline-preview-image" data-asset="${escapeHtml(asset.id)}" title="预览 ${escapeHtml(asset.name)}">
          <img src="${escapeHtml(mediaUrl(project, asset.id))}" alt="${escapeHtml(asset.name)}">
        </button>
        <div class="card-media-meta">
          <span class="card-media-name" title="${escapeHtml(asset.name)}">${idx === 0 ? '★ ' : ''}${escapeHtml(asset.name)}</span>
          <div class="actions">
            ${idx > 0 ? `<button type="button" class="button button-small" data-action="character-primary-image" data-id="${escapeHtml(person.id)}" data-asset="${escapeHtml(asset.id)}">设为主图</button>` : ''}
            <button type="button" class="button button-small button-quiet" data-action="character-remove-image" data-id="${escapeHtml(person.id)}" data-asset="${escapeHtml(asset.id)}">移除</button>
          </div>
        </div>
      </div>`;
    }).join('');
    return `<section class="card-section">
      <div class="panel-heading">
        <h3>视觉参考图 (${ids.length})</h3>
        <button type="button" class="button button-small" data-action="character-upload-image" data-id="${escapeHtml(person.id)}">＋ 上传图片</button>
      </div>
      ${cards ? `<div class="card-media-grid">${cards}</div>` : '<p class="empty-text">暂无视觉参考图</p>'}
      ${existingImages.length ? `<form class="inline-attach" data-form="character-attach-image" data-id="${escapeHtml(person.id)}">
        <select name="asset_id">${existingImages.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select>
        <button type="submit" class="button button-small">关联已有图</button>
      </form>` : ''}
    </section>`;
  })() : '';

  const audiosHtml = person ? (() => {
    const refs = person.audio_refs ?? [];
    const existingAudios = project.assets.filter((a) => a.kind === 'audio' && !refs.some((r) => r.asset_id === a.id));
    const list = refs.map((ref) => {
      const asset = assetById(project, ref.asset_id);
      if (!asset) return '';
      return `<div class="card-audio-item">
        <div class="panel-heading">
          <strong>${escapeHtml(ref.label || asset.name)}</strong>
          <button type="button" class="button button-small button-quiet" data-action="character-remove-audio" data-id="${escapeHtml(person.id)}" data-asset="${escapeHtml(asset.id)}">移除</button>
        </div>
        <audio controls preload="metadata" src="${escapeHtml(mediaUrl(project, asset.id))}"></audio>
      </div>`;
    }).join('');
    return `<section class="card-section">
      <div class="panel-heading">
        <h3>声线音频参考 (${refs.length})</h3>
        <button type="button" class="button button-small" data-action="character-upload-audio" data-id="${escapeHtml(person.id)}">＋ 上传声线</button>
      </div>
      ${list ? `<div class="card-audio-list">${list}</div>` : '<p class="empty-text">暂无声线音频</p>'}
      ${existingAudios.length ? `<form class="inline-attach" data-form="character-attach-audio" data-id="${escapeHtml(person.id)}">
        <select name="asset_id">${existingAudios.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select>
        <input type="text" name="label" placeholder="标签（如：主声线）">
        <button type="submit" class="button button-small">关联已有音</button>
      </form>` : ''}
    </section>`;
  })() : '';

  const librarySync = person ? `<div class="card-library-bar">
    <span class="meta">${linkedCard ? `已关联全局库「${escapeHtml(linkedCard.name)}」` : '仅在当前项目内'}</span>
    <div class="actions">
      <button type="button" class="button button-small" data-action="character-publish" data-id="${escapeHtml(person.id)}">${linkedCard ? '同步更新到全局库' : '发布到全局库'}</button>
      ${linkedCard ? `<button type="button" class="button button-small" data-action="library-card-import" data-id="${escapeHtml(linkedCard.id)}" data-character-id="${escapeHtml(person.id)}">从全局库拉取</button>` : ''}
    </div>
  </div>` : '';

  const appearances = person ? project.draft.shots.filter((item) => item.character_ids.includes(person.id)) : [];

  return `${shot && person ? `<form class="card stack" data-form="timeline-cast" data-id="${escapeHtml(person.id)}" data-shot-id="${escapeHtml(shot.id)}">
    <label><input type="checkbox" name="appears" ${shot.character_ids.includes(person.id) ? 'checked' : ''}> 在 ${escapeHtml(shot.id)} · ${escapeHtml(shot.title)} 出场</label>
    <div class="actions"><button class="button button-small" type="submit">保存出场</button></div>
  </form>` : ''}
  ${librarySync}
  <form class="card stack" data-form="${isNew ? 'new-character-card' : 'character-card'}" data-id="${escapeHtml(person?.id ?? '')}">
    <label class="field">角色名称<input name="name" value="${escapeHtml(person?.name ?? '')}" required></label>
    <label class="field">角色简介<textarea name="description" rows="2" placeholder="一句话定位或核心特征">${escapeHtml(person?.description ?? '')}</textarea></label>
    ${notesSection(notes)}
    <div class="actions">
      <button type="submit" class="button button-primary">${isNew ? '创建角色卡' : '保存文字设定'}</button>
      <button type="button" class="button" data-action="timeline-open" data-kind="characters">返回角色卡库</button>
    </div>
  </form>
  ${imagesHtml}
  ${audiosHtml}
  ${person ? `<section class="card-section">
    <h3>出场镜头 (${appearances.length})</h3>
    ${appearances.length ? `<div class="actions">${appearances.map((item) =>
      `<button type="button" class="button button-small" data-action="timeline-open" data-kind="shot-cast" data-shot-id="${escapeHtml(item.id)}">${escapeHtml(item.id)}</button>`
    ).join('')}</div>` : '<p class="empty-text">尚未安排出场镜头</p>'}
  </section>` : ''}`;
}

export function libraryCardEditorPanel(card: LibraryCard | undefined, project: Project | null): string {
  const isNew = !card;
  const notes = card?.notes ?? [
    { id: crypto.randomUUID(), title: '角色故事', content: '' },
    { id: crypto.randomUUID(), title: '外观设定', content: '' },
    { id: crypto.randomUUID(), title: '声线说明', content: '' },
  ];

  const imagesHtml = card ? `<section class="card-section">
    <div class="panel-heading">
      <h3>视觉参考图 (${card.images.length})</h3>
      <button type="button" class="button button-small" data-action="library-card-upload-image" data-id="${escapeHtml(card.id)}">＋ 上传图片</button>
    </div>
    ${card.images.length ? `<div class="card-media-grid">${card.images.map((asset, idx) => `<div class="card-media-tile">
      <a class="card-media-thumb" href="${escapeHtml(libraryMediaUrl(card.id, asset.id))}" target="_blank" rel="noopener">
        <img src="${escapeHtml(libraryMediaUrl(card.id, asset.id))}" alt="${escapeHtml(asset.name)}">
      </a>
      <div class="card-media-meta">
        <span class="card-media-name">${idx === 0 ? '★ ' : ''}${escapeHtml(asset.name)}</span>
        <button type="button" class="button button-small button-quiet" data-action="library-card-remove-media" data-id="${escapeHtml(card.id)}" data-asset="${escapeHtml(asset.id)}">移除</button>
      </div>
    </div>`).join('')}</div>` : '<p class="empty-text">暂无视觉参考图</p>'}
  </section>` : '';

  const audiosHtml = card ? `<section class="card-section">
    <div class="panel-heading">
      <h3>声线音频参考 (${card.audios.length})</h3>
      <button type="button" class="button button-small" data-action="library-card-upload-audio" data-id="${escapeHtml(card.id)}">＋ 上传声线</button>
    </div>
    ${card.audios.length ? `<div class="card-audio-list">${card.audios.map((entry) => `<div class="card-audio-item">
      <div class="panel-heading">
        <strong>${escapeHtml(entry.label || entry.asset.name)}</strong>
        <button type="button" class="button button-small button-quiet" data-action="library-card-remove-media" data-id="${escapeHtml(card.id)}" data-asset="${escapeHtml(entry.asset.id)}">移除</button>
      </div>
      <audio controls preload="metadata" src="${escapeHtml(libraryMediaUrl(card.id, entry.asset.id))}"></audio>
    </div>`).join('')}</div>` : '<p class="empty-text">暂无声线音频</p>'}
  </section>` : '';

  return `<form class="card stack" data-form="${isNew ? 'new-library-card' : 'library-card'}" data-id="${escapeHtml(card?.id ?? '')}">
    <div class="panel-heading">
      <h3>${isNew ? '新建全局角色卡' : '编辑全局角色卡（跨项目复用）'}</h3>
      ${card ? `<button type="button" class="button button-small button-quiet" data-action="library-card-delete" data-id="${escapeHtml(card.id)}">删除</button>` : ''}
    </div>
    <label class="field">角色名称<input name="name" value="${escapeHtml(card?.name ?? '')}" required></label>
    <label class="field">角色简介<textarea name="description" rows="2">${escapeHtml(card?.description ?? '')}</textarea></label>
    ${notesSection(notes)}
    <div class="actions">
      <button type="submit" class="button button-primary">${isNew ? '创建全局角色卡' : '保存全局角色卡'}</button>
      ${card && project ? `<button type="button" class="button" data-action="library-card-import" data-id="${escapeHtml(card.id)}">引用到当前项目</button>` : ''}
      <button type="button" class="button" data-action="timeline-open" data-kind="characters">返回角色卡库</button>
    </div>
  </form>
  ${imagesHtml}
  ${audiosHtml}`;
}
