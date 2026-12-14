/** The read-only detail panel opened from the overview. */

import { type Html, html, info, markdown } from './html.js';
import type { Batch, Character, LibraryCard, Project } from './model.js';
import {
  approvedTake,
  assetById,
  assets,
  batchById,
  batchReady,
  batchTone,
  entrySpan,
  libraryMediaUrl,
  mediaUrl,
  segmentRanges,
  statusClass,
  statuses,
  takeCode,
} from './model.js';
import type { Target } from './overview.js';
import { entryCard, gallery, openAttributes, thumb } from './overview.js';

const roles: Record<string, string> = {
  free: '自定义轨道',
  story: '剧情轨',
  scenes: '场次轨',
  cast: '角色轨',
  reference: '参考图轨',
};

function list(items: Html[]): Html {
  return items.length
    ? html`<ul class="timeline-panel-list">${items.map((item) => html`<li>${item}</li>`)}</ul>`
    : html`<p class="empty-text">暂无条目</p>`;
}

function shotButton(project: Project, shotId: string, label?: string): Html {
  const shot = project.draft.shots.find((item) => item.id === shotId);
  return html`<button type="button" class="button" data-action="select-shot" data-id="${shotId}">${label ?? `${shotId} · ${shot?.title ?? '已删除'}`}</button>`;
}

function batchPanel(project: Project, batch: Batch): Html {
  const ranges = segmentRanges(project, batch);
  const upstream = batchById(project, batch.after);
  const head = batch.head_asset_id ? assetById(project, batch.head_asset_id) : undefined;
  const approved = approvedTake(batch);
  return html`<p class="meta"><span class="shot-batch-pill batch-tone-${batchTone(batch.id)}">${batch.id}</span> ${batch.title !== batch.id && batch.title}</p>
    ${batch.note && html`<p class="description">${batch.note}</p>`}
    ${upstream && html`<div class="info-block"><div class="info-label">首尾帧接力</div><p class="description">接 ${upstream.id} 的尾帧 · ${batchReady(project, batch) ? '上游已通过，可以生成' : '等待上游通过审查'}</p></div>`}
    ${head && html`<div class="info-block"><div class="info-label">首帧</div>${gallery(project, [head], false, { batchId: batch.id })}</div>`}
    <section class="inspector-section"><h3>生成顺序</h3>${list(
      batch.segments.map((segment, index) => {
        const [from, to] = ranges[index]!;
        const explicit = segment.from_frame !== null;
        return html`${shotButton(project, segment.shot_id)}<span class="meta">原片 ${from}–${to - 1} 帧${explicit ? '' : '（按计划时长推算）'}</span>${segment.note && html`<p class="description">${segment.note}</p>`}`;
      }),
    )}</section>
    <section class="inspector-section"><h3>视频版本</h3>${list(
      batch.takes.map((take) => {
        const asset = assetById(project, take.asset_id);
        return html`<button type="button" class="take-button" data-action="review-batch" data-id="${batch.id}" data-take="${take.id}">
        <span class="take-id">${takeCode(take)}</span><span class="take-name">${asset?.name ?? '素材缺失'}</span>
        <span class="status-${statusClass(take.status)}">${statuses[take.status]}${batch.selected_take_id === take.id ? ' · 选用' : ''}${approved?.id === take.id && batch.selected_take_id !== take.id ? ' · 已通过' : ''}</span></button>`;
      }),
    )}
    ${batch.takes.length > 0 && html`<div class="actions"><button type="button" class="button button-primary" data-action="review-batch" data-id="${batch.id}">打开审查</button></div>`}</section>`;
}

function characterPanel(project: Project, character: Character): Html {
  const positions = new Map(project.draft.shots.map((shot, index) => [shot.id, index]));
  const appearances = project.tracks
    .filter((track) => track.role === 'cast')
    .flatMap((track) => track.entries.filter((entry) => entry.character_ids.includes(character.id)))
    .flatMap((entry) => {
      const span = entrySpan(positions, entry);
      return span ? project.draft.shots.slice(span[0], span[1] + 1).map((shot) => shot.id) : [];
    });
  const notes = character.notes
    .map((note) => (note.title.trim() ? `### ${note.title.trim()}\n${note.content}` : note.content))
    .join('\n\n');
  return html`${gallery(
    project,
    assets(project, character.image_asset_ids).filter((asset) => asset.kind === 'image'),
    true,
  )}
    ${info('人物设定', character.description)}${markdown(notes)}
    ${character.audio_refs.map((audio) => {
      const asset = assetById(project, audio.asset_id);
      return (
        asset &&
        html`<div class="info-block"><div class="info-label">${audio.label || asset.name}</div><audio controls preload="metadata" src="${mediaUrl(project, asset.id)}"></audio></div>`
      );
    })}
    ${character.library_card_id && html`<p class="meta">已关联全局角色卡</p>`}
    <section class="inspector-section"><h3>出场镜头</h3>${list([...new Set(appearances)].map((id) => shotButton(project, id)))}</section>`;
}

function libraryCards(cards: LibraryCard[]): Html {
  if (!cards.length) return html``;
  return html`<section class="inspector-section"><h3>全局角色卡库</h3>${cards.map(
    (card) => html`<div class="hooked-card-item">
    <div class="hooked-card-head"><span class="hooked-card-title">${card.name}</span><span class="meta">${card.images.length} 图 · ${card.audios.length} 声音</span></div>
    ${
      card.images.length > 0 &&
      html`<div class="reference-gallery" data-gallery>${card.images.map(
        (asset) => html`<figure class="reference-card">
      <button type="button" class="reference-thumb" data-action="preview" data-url="${libraryMediaUrl(card.id, asset.id)}" data-name="${asset.name}" aria-label="预览 ${asset.name}">
        <img src="${libraryMediaUrl(card.id, asset.id)}" alt="" loading="lazy" decoding="async"></button></figure>`,
      )}</div>`
    }
    ${card.description && html`<p class="description">${card.description}</p>`}</div>`,
  )}</section>`;
}

function content(project: Project, target: Target, cards: LibraryCard[]): { title: string; body: Html } {
  switch (target.kind) {
    case 'entry': {
      const track = project.tracks.find((item) => item.id === target.track);
      const entry = track?.entries.find((item) => item.id === target.id);
      if (!track || !entry) return { title: '轨道条目', body: html`<p class="empty-text">这个条目已被删除。</p>` };
      return {
        title: track.title,
        body: html`${entryCard(project, track, entry)}<div class="actions">${shotButton(project, entry.shot_id, `定位到 ${entry.shot_id}`)}</div>`,
      };
    }
    case 'track': {
      const track = project.tracks.find((item) => item.id === target.id);
      if (!track) return { title: '轨道', body: html`<p class="empty-text">这条轨道已被删除。</p>` };
      return {
        title: track.title,
        body: html`<p class="meta">${roles[track.role]}${track.show_in_shot_detail ? ' · 显示在镜头详情' : ''} · ${track.entries.length} 条</p>${list(
          track.entries.map(
            (entry) =>
              html`<button type="button" class="button" ${openAttributes({ kind: 'entry', track: track.id, id: entry.id })}>${entry.end_shot_id ? `${entry.shot_id}–${entry.end_shot_id}` : entry.shot_id}${entry.label ? ` · ${entry.label}` : ''}</button>`,
          ),
        )}`,
      };
    }
    case 'batch': {
      const batch = batchById(project, target.id);
      return {
        title: '生成批次',
        body: batch ? batchPanel(project, batch) : html`<p class="empty-text">这个批次已被删除。</p>`,
      };
    }
    case 'character': {
      const character = project.draft.characters.find((item) => item.id === target.id);
      return {
        title: character?.name ?? '角色',
        body: character ? characterPanel(project, character) : html`<p class="empty-text">这个角色已被删除。</p>`,
      };
    }
    case 'characters':
      return {
        title: '角色',
        body: html`${list(
          project.draft.characters.map((character) => {
            const portrait = assets(project, character.image_asset_ids).find((asset) => asset.kind === 'image');
            return html`<button type="button" class="button" ${openAttributes({ kind: 'character', id: character.id })}>${portrait && thumb(project, portrait, 64)}${character.name}</button>`;
          }),
        )}${libraryCards(cards)}`,
      };
    case 'locations':
      return {
        title: '场景',
        body: list(
          project.draft.locations.map(
            (location) => html`<strong>${location.name}</strong><p class="description">${location.description}</p>`,
          ),
        ),
      };
    case 'scenes':
      return {
        title: '场次',
        body: list(
          project.draft.scenes.map((scene) => {
            const location = project.draft.locations.find((item) => item.id === scene.location_id);
            const shots = project.draft.shots.filter((shot) => shot.scene_id === scene.id);
            return html`<strong>${scene.title}</strong> <span class="meta">${location?.name ?? ''} · ${shots.length ? `${shots.length} 镜` : '未排分镜'}</span><p class="description">${scene.description}</p>`;
          }),
        ),
      };
    case 'story':
      return {
        title: '剧情',
        body: html`${markdown(project.draft.outline)}${project.premise && html`<details><summary class="meta">原始梗概</summary><p class="description">${project.premise}</p></details>`}`,
      };
  }
}

export function detailPanel(project: Project, target: Target, cards: LibraryCard[]): Html {
  const { title, body } = content(project, target, cards);
  return html`<aside class="timeline-panel" data-kind="${target.kind}" aria-labelledby="timeline-panel-title">
    <header class="timeline-panel-header"><h2 id="timeline-panel-title" tabindex="-1">${title}</h2>
      <div class="actions"><button class="button button-icon" type="button" data-action="close-panel" aria-label="关闭详情">×</button></div></header>
    <div class="timeline-panel-body stack">${body}</div></aside>`;
}
