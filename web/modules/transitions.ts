import type { Project, Shot, ShotTransition, TransitionKind } from './project.js';
import { escapeHtml } from './view.js';

export interface TransitionSpec {
  kind: TransitionKind;
  name: string;
  en: string;
  badge: string;
  desc: string;
  tone: string;
}

export const transitionSpecs: TransitionSpec[] = [
  { kind: 'cut', name: '硬切', en: 'Hard Cut', badge: '切', desc: '直接硬切，无过渡画面', tone: 'neutral' },
  { kind: 'frame_chain', name: '首尾帧衔接', en: 'Frame Chain', badge: '帧', desc: '前镜尾帧接后镜首帧（AI 连续衔接）', tone: 'accent' },
  { kind: 'dissolve', name: '叠化', en: 'Cross Dissolve', badge: '叠', desc: '前后画面交叉淡入淡出叠化', tone: 'cool' },
  { kind: 'fade_black', name: '黑场淡入淡出', en: 'Dip to Black', badge: '黑', desc: '淡出至黑场再淡入下一镜', tone: 'dark' },
  { kind: 'fade_white', name: '闪白', en: 'Dip to White', badge: '白', desc: '闪白/白场淡入淡出转场', tone: 'light' },
  { kind: 'wipe', name: '划像', en: 'Wipe', badge: '划', desc: '方向划像推进切换画面', tone: 'warm' },
  { kind: 'whip_pan', name: '甩镜', en: 'Whip Pan', badge: '甩', desc: '高速摇镜动态模糊衔接', tone: 'warm' },
  { kind: 'match_cut', name: '匹配剪辑', en: 'Match Cut', badge: '匹', desc: '构图、形态或动作轨迹匹配衔接', tone: 'accent' },
  { kind: 'jump_cut', name: '跳切', en: 'Jump Cut', badge: '跳', desc: '同机位时间跳跃节奏剪辑', tone: 'warm' },
  { kind: 'j_cut', name: 'J-Cut', en: 'Audio Leads', badge: 'J', desc: '下镜声音先入，画面后切', tone: 'audio' },
  { kind: 'l_cut', name: 'L-Cut', en: 'Audio Trails', badge: 'L', desc: '画面先切，上镜声音延留', tone: 'audio' },
];

const byKind = new Map(transitionSpecs.map((spec) => [spec.kind, spec]));

export function transitionSpec(kind: TransitionKind | undefined | null): TransitionSpec {
  return byKind.get(kind ?? 'cut') ?? transitionSpecs[0]!;
}

/**
 * Shared transition summary + inline editor block reused in Review inspector,
 * reading and mutating the exact same `shot.transition_in` field as Overview.
 */
export function shotTransitionBlock(project: Project, shot: Shot): string {
  const index = project.draft.shots.findIndex((item) => item.id === shot.id);
  const previous = index > 0 ? project.draft.shots[index - 1] : undefined;
  const current: ShotTransition = shot.transition_in ?? { kind: 'cut', duration_frames: null, note: '' };
  const spec = transitionSpec(current.kind);
  const header = previous ? `${previous.id} → ${shot.id}` : `片头 → ${shot.id}`;
  const durText = current.duration_frames ? ` · ${current.duration_frames} 帧` : '';
  const options = transitionSpecs.map((s) =>
    `<option value="${s.kind}" ${s.kind === current.kind ? 'selected' : ''}>${escapeHtml(`${s.badge} · ${s.name} (${s.en})`)}</option>`,
  ).join('');

  return `<div class="info-block transition-info-block">
    <div class="info-label">入镜衔接 · ${escapeHtml(header)}</div>
    <div class="transition-summary-row">
      <span class="transition-glyph tone-${spec.tone}">${escapeHtml(spec.badge)}</span>
      <strong>${escapeHtml(spec.name)}</strong>
      <span class="meta">${escapeHtml(spec.en)}${escapeHtml(durText)}</span>
    </div>
    ${current.note?.trim() ? `<p class="description">${escapeHtml(current.note.trim())}</p>` : ''}
    <details class="transition-inline-editor">
      <summary class="meta">修改切镜手法（与总览同步）</summary>
      <form class="stack transition-compact-form" data-form="shot-transition" data-shot-id="${escapeHtml(shot.id)}">
        <label class="field">切镜手法
          <select name="kind">${options}</select>
        </label>
        <label class="field">过渡时长（帧，硬切留空）
          <input type="number" name="duration_frames" min="0" max="240" step="1" value="${current.duration_frames != null ? String(current.duration_frames) : ''}" placeholder="如 6">
        </label>
        <label class="field">衔接说明
          <textarea name="note" rows="2" placeholder="如：声音先入、尾帧动作承接等">${escapeHtml(current.note ?? '')}</textarea>
        </label>
        <div class="actions">
          <button type="submit" class="button button-small button-primary">保存</button>
          ${shot.transition_in ? `<button type="button" class="button button-small button-quiet" data-action="clear-shot-transition" data-shot-id="${escapeHtml(shot.id)}">恢复硬切</button>` : ''}
        </div>
      </form>
    </details>
  </div>`;
}

export function transitionPanel(project: Project, shot: Shot): string {
  const index = project.draft.shots.findIndex((item) => item.id === shot.id);
  const previous = index > 0 ? project.draft.shots[index - 1] : undefined;
  const current: ShotTransition = shot.transition_in ?? { kind: 'cut', duration_frames: null, note: '' };
  const header = previous ? `${previous.id} → ${shot.id}` : `片头 → ${shot.id}`;

  const options = transitionSpecs.map((spec) => {
    const selected = current.kind === spec.kind;
    return `<label class="transition-option tone-${spec.tone}${selected ? ' selected' : ''}">
      <input type="radio" name="kind" value="${spec.kind}" ${selected ? 'checked' : ''}>
      <span class="transition-glyph tone-${spec.tone}">${escapeHtml(spec.badge)}</span>
      <span class="transition-option-text">
        <strong>${escapeHtml(spec.name)} <span class="meta">${escapeHtml(spec.en)}</span></strong>
        <span class="meta">${escapeHtml(spec.desc)}</span>
      </span>
    </label>`;
  }).join('');

  return `<form class="card stack" data-form="shot-transition" data-shot-id="${escapeHtml(shot.id)}">
    <div class="panel-heading">
      <h3>${escapeHtml(header)} 转场设置</h3>
      ${shot.transition_in ? `<button type="button" class="button button-small button-quiet" data-action="clear-shot-transition" data-shot-id="${escapeHtml(shot.id)}">恢复默认硬切</button>` : ''}
    </div>
    ${previous ? `<p class="description">${escapeHtml(previous.id)}（${escapeHtml(previous.title)}）→ ${escapeHtml(shot.id)}（${escapeHtml(shot.title)}）</p>` : ''}
    <div class="transition-grid">${options}</div>
    <label class="field">过渡时长（帧，硬切可留空）
      <input type="number" name="duration_frames" min="0" max="240" step="1" value="${current.duration_frames != null ? String(current.duration_frames) : ''}" placeholder="如：6 或 12">
    </label>
    <label class="field">转场备注
      <textarea name="note" rows="2" placeholder="如：尾帧保持钱袋位置一致、配合音效淡入等">${escapeHtml(current.note ?? '')}</textarea>
    </label>
    <div class="actions">
      <button type="submit" class="button button-primary">保存转场</button>
    </div>
  </form>`;
}
