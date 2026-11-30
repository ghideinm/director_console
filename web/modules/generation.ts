import { assetById, referenceImages } from './project.js';
import type { GenerationBatch, GenerationHandoff, GenerationMode, GenerationSegment, Project, Shot } from './project.js';
import { escapeHtml, statuses, takeCode } from './view.js';

type SegmentFields = Omit<GenerationSegment, 'from_frame' | 'to_frame'> & { from_frame: string; to_frame: string };
type HandoffFields = GenerationHandoff & { enabled: boolean };

const modes: Record<GenerationMode, { title: string; help: string }> = {
  shared_clip: { title: '共用生成视频', help: '从同一条源视频依次取各镜的区间，区间可以留空隙。结束帧不计入区间。' },
  frame_chain: { title: '分段生成与首尾帧接力', help: '各镜使用独立的源视频区间，可从第 0 帧开始。相邻的生成片段可以设置首尾帧接力。' },
};

const lastFrame = 4_294_967_295;

function edgeKey(before: string, after: string): string { return JSON.stringify([before, after]); }

function availableShots(project: Project, segments: SegmentFields[]): Shot[] {
  const used = new Set(segments.map((segment) => segment.shot_id));
  return project.draft.shots.filter((shot) => !used.has(shot.id));
}

function shotOptions(shots: Shot[]): string {
  return shots.map((shot) => `<option value="${escapeHtml(shot.id)}">${escapeHtml(`${shot.id} · ${shot.title}`)}</option>`).join('');
}

function segmentRows(project: Project, segments: SegmentFields[]): string {
  const titles = new Map(project.draft.shots.map((shot) => [shot.id, shot.title]));
  return segments.map((segment, index) => {
    const id = escapeHtml(segment.shot_id);
    return `<li class="generation-segment" data-shot-id="${id}">
      <div class="panel-heading generation-segment-heading"><div class="heading-detail"><span class="meta">${index + 1}.</span><span class="shot-code">${id}</span><strong>${escapeHtml(titles.get(segment.shot_id) ?? segment.shot_id)}</strong></div>
        <div class="actions"><button type="button" class="button button-small" data-generation-action="move-earlier" aria-label="前移 ${id}" ${index === 0 ? 'disabled' : ''}>前移</button>
          <button type="button" class="button button-small" data-generation-action="move-later" aria-label="后移 ${id}" ${index === segments.length - 1 ? 'disabled' : ''}>后移</button>
          <button type="button" class="button button-quiet button-small" data-generation-action="remove-shot" aria-label="移除 ${id}">移除</button></div></div>
      <div class="generation-window"><label class="field">源起始帧<input type="number" name="from_frame" value="${escapeHtml(segment.from_frame)}" min="0" max="${lastFrame}" step="1" required></label>
        <label class="field">源结束帧（不含）<input type="number" name="to_frame" value="${escapeHtml(segment.to_frame)}" min="1" max="${lastFrame}" step="1" required></label>
        <label class="field generation-window-label">片段说明<input name="label" value="${escapeHtml(segment.label)}"></label></div>
    </li>`;
  }).join('');
}

function anchorOptions(project: Project, shot: Shot | undefined, selected: string | null, placeholder: string): string {
  const images = shot ? referenceImages(project, shot) : [];
  const saved = selected ? assetById(project, selected) : undefined;
  if (saved?.kind === 'image' && !images.some((image) => image.id === saved.id)) images.push(saved);
  return `<option value="">${placeholder}</option>${images.map((image) => `<option value="${escapeHtml(image.id)}" ${image.id === selected ? 'selected' : ''}>${escapeHtml(image.name)}</option>`).join('')}`;
}

function handoffRows(project: Project, segments: SegmentFields[], remembered: Map<string, HandoffFields>): string {
  if (segments.length < 2) return '<p class="description">加入第二个镜头后可设置接力。</p>';
  const shots = new Map(project.draft.shots.map((shot) => [shot.id, shot]));
  return segments.slice(1).map(({ shot_id: after }, index) => {
    const before = segments[index].shot_id;
    const edge = remembered.get(edgeKey(before, after));
    const title = `${before} → ${after}`;
    return `<div class="generation-handoff" data-before="${escapeHtml(before)}" data-after="${escapeHtml(after)}">
      <label class="generation-check"><input type="checkbox" name="enabled" ${edge?.enabled ? 'checked' : ''}><span class="shot-code">${escapeHtml(title)}</span> 前镜尾帧接后镜首帧</label>
      <fieldset class="generation-anchor-fields" ${edge?.enabled ? '' : 'hidden disabled'}><div class="form-grid">
        <label class="field">前镜尾帧参考<select name="tail_asset_id">${anchorOptions(project, shots.get(before), edge?.tail_asset_id ?? null, '从前镜选用视频取尾帧')}</select></label>
        <label class="field">后镜首帧参考<select name="head_asset_id">${anchorOptions(project, shots.get(after), edge?.head_asset_id ?? null, '沿用前镜尾帧')}</select></label>
        <label class="field wide">接力说明<textarea name="handoff_note" rows="2">${escapeHtml(edge?.note ?? '')}</textarea></label>
      </div></fieldset>
    </div>`;
  }).join('');
}

function sharedSourceSection(project: Project, batch: GenerationBatch): string {
  const results = batch.segments.flatMap(({ shot_id }) => {
    const shot = project.draft.shots.find((item) => item.id === shot_id);
    const take = shot && [...shot.takes].reverse().find((entry) => entry.source_range?.batch_id === batch.id);
    if (!take) return [];
    const shotId = escapeHtml(shot_id);
    return `<button type="button" class="button button-small" data-action="generation-review" data-id="${shotId}" data-take="${escapeHtml(take.id)}">${shotId} · ${takeCode(take)} · ${statuses[take.status]}</button>`;
  });
  return `<section class="generation-section generation-source"><div class="panel-heading"><h3>共用原片</h3>
    <button type="button" class="button button-small" data-action="upload-generation-source" data-id="${escapeHtml(batch.id)}">导入共用原片</button></div>
    <p class="description">按已保存的源区间为批次的 ${batch.segments.length} 镜各建立一版待审视频。</p>
    ${results.length ? `<div class="actions" aria-label="逐镜审查原片结果">${results.join('')}</div>` : ''}</section>`;
}

export function generationForm(project: Project, batch: GenerationBatch | undefined): string {
  const id = escapeHtml(batch?.id ?? '');
  const mode = batch?.mode ?? 'shared_clip';
  const segments = (batch?.segments ?? []).map((segment) => ({ ...segment, from_frame: String(segment.from_frame), to_frame: String(segment.to_frame) }));
  const edges = new Map((batch?.handoffs ?? []).map((edge) => [edgeKey(edge.before, edge.after), { ...edge, enabled: true }]));
  const candidates = availableShots(project, segments);
  const disabled = candidates.length ? '' : 'disabled';
  return `<form class="card generation-form" data-form="generation-batch" data-batch-id="${id}">
    <div class="panel-heading generation-form-heading"><div class="heading-detail">${batch ? `<span class="shot-code">${id}</span>` : ''}<h2>${batch ? '编辑批次' : '新建批次'}</h2></div>
      ${batch ? `<button type="button" class="button button-quiet button-small" data-action="generation-delete" data-id="${id}">删除批次</button>` : ''}</div>
    <div class="form-grid">
      <label class="field">批次名称<input name="title" value="${escapeHtml(batch?.title ?? '')}" required></label>
      <label class="field">生成方式<select name="mode">${Object.entries(modes).map(([value, details]) => `<option value="${value}" ${value === mode ? 'selected' : ''}>${details.title}</option>`).join('')}</select></label>
      <label class="field wide">批次说明<textarea name="note" rows="2">${escapeHtml(batch?.note ?? '')}</textarea></label>
      <label class="generation-check wide"><input type="checkbox" name="trial" ${batch?.trial ? 'checked' : ''}>试跑批次</label>
    </div>
    <section class="generation-section"><div class="panel-heading"><h3>生成顺序与源区间</h3></div><p class="description generation-mode-help">${modes[mode].help}</p>
      <div class="generation-add-shot"><label class="field">选择镜头<select name="add_shot" ${disabled}>${shotOptions(candidates)}</select></label>
        <button type="button" class="button" data-generation-action="add-shot" ${disabled}>加入批次</button></div>
      <ol class="generation-segments">${segmentRows(project, segments)}</ol>
    </section>
    <section class="generation-section generation-handoffs" ${mode === 'frame_chain' ? '' : 'hidden'}><h3>首尾帧接力</h3>
      <div class="generation-handoff-list">${handoffRows(project, segments, edges)}</div></section>
    ${batch?.mode === 'shared_clip' ? sharedSourceSection(project, batch) : ''}
    <p class="generation-form-error" role="alert" hidden></p>
    <div class="actions"><button type="submit" class="button button-primary">保存批次</button></div>
  </form>`;
}

export function generationView(project: Project, selectedBatchId: string | null): string {
  if (!project.draft.shots.length) {
    return '<main class="empty-state"><h2>还没有分镜</h2><p>先建立镜头，再安排生成批次。</p><button type="button" class="button" data-action="tab" data-tab="draft">返回剧情与分镜</button></main>';
  }
  const batches = project.generation_batches;
  const selected = selectedBatchId === '' ? undefined : batches.find((batch) => batch.id === selectedBatchId) ?? batches[0];
  const items = batches.map((batch) => `<button type="button" class="generation-batch-button" data-action="generation-select" data-id="${escapeHtml(batch.id)}" aria-current="${batch.id === selected?.id}">
    <span class="shot-code">${escapeHtml(batch.id)}</span><strong>${escapeHtml(batch.title)}</strong><span class="generation-batch-meta">${batch.segments.length} 镜 · ${batch.trial ? '试跑批次 · ' : ''}${modes[batch.mode].title}</span></button>`).join('');
  return `<main class="generation"><div class="panel-heading generation-heading"><div><h1>生成批次</h1><p class="description">在同一批次中安排生成顺序和取用区间。镜头仍按各自的成片位置排列。</p></div>
      <button type="button" class="button" data-action="generation-new">新建批次</button></div>
    <div class="generation-workspace"><aside class="generation-list" aria-label="批次列表"><h2>批次列表</h2>
      ${items || '<p class="description">暂无批次</p>'}</aside>${generationForm(project, selected)}</div></main>`;
}

function formMode(form: HTMLFormElement): GenerationMode {
  return form.querySelector<HTMLSelectElement>('select[name=mode]')!.value === 'frame_chain' ? 'frame_chain' : 'shared_clip';
}

function segmentFields(row: HTMLElement): SegmentFields {
  return { shot_id: row.dataset.shotId!, from_frame: row.querySelector<HTMLInputElement>('[name=from_frame]')!.value,
    to_frame: row.querySelector<HTMLInputElement>('[name=to_frame]')!.value, label: row.querySelector<HTMLInputElement>('[name=label]')!.value };
}

function handoffFields(row: HTMLElement): HandoffFields {
  return { before: row.dataset.before!, after: row.dataset.after!, enabled: row.querySelector<HTMLInputElement>('[name=enabled]')!.checked,
    tail_asset_id: row.querySelector<HTMLSelectElement>('[name=tail_asset_id]')!.value || null,
    head_asset_id: row.querySelector<HTMLSelectElement>('[name=head_asset_id]')!.value || null,
    note: row.querySelector<HTMLTextAreaElement>('[name=handoff_note]')!.value };
}

function activeHandoffs(form: HTMLFormElement, mode: GenerationMode): GenerationHandoff[] {
  return mode === 'frame_chain'
    ? Array.from(form.querySelectorAll<HTMLElement>('.generation-handoff'), handoffFields).flatMap(({ enabled, ...edge }) =>
      enabled ? [edge] : [])
    : [];
}

export function generationDraftState(form: HTMLFormElement): object {
  const fields = new FormData(form);
  const mode = formMode(form);
  return {
    mode, title: fields.get('title'), note: fields.get('note'), trial: fields.has('trial'),
    segments: Array.from(form.querySelectorAll<HTMLElement>('.generation-segment'), segmentFields),
    handoffs: activeHandoffs(form, mode),
  };
}

export function bindGenerationEditor(root: HTMLElement, project: Project): void {
  const form = root.querySelector<HTMLFormElement>('.generation-form');
  if (!form) return;
  const list = form.querySelector<HTMLOListElement>('.generation-segments')!;
  const handoffs = form.querySelector<HTMLElement>('.generation-handoffs')!;
  const handoffList = handoffs.querySelector<HTMLElement>('.generation-handoff-list')!;
  const addSelect = form.querySelector<HTMLSelectElement>('[name=add_shot]')!;
  const addButton = form.querySelector<HTMLButtonElement>('[data-generation-action=add-shot]')!;
  const remembered = new Map<string, HandoffFields>();
  const clearError = () => { form.querySelector<HTMLElement>('.generation-form-error')!.hidden = true; };

  form.addEventListener('input', clearError);
  form.addEventListener('change', ({ target }) => {
    if (target instanceof HTMLSelectElement && target.name === 'mode') {
      const mode = formMode(form);
      handoffs.hidden = mode !== 'frame_chain';
      form.querySelector<HTMLElement>('.generation-mode-help')!.textContent = modes[mode].help;
    } else if (target instanceof HTMLInputElement && target.name === 'enabled') {
      const fieldset = target.closest('.generation-handoff')?.querySelector('fieldset');
      if (fieldset) fieldset.hidden = fieldset.disabled = !target.checked;
    }
  });

  form.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('button[data-generation-action]');
    if (!button || button.disabled) return;
    const action = button.dataset.generationAction;
    const segments = Array.from(list.querySelectorAll<HTMLElement>('.generation-segment'), segmentFields);
    const row = button.closest<HTMLElement>('.generation-segment');
    const index = segments.findIndex((segment) => segment.shot_id === row?.dataset.shotId);
    let focusId = row?.dataset.shotId;
    if (action === 'add-shot') {
      const shot = availableShots(project, segments).find((item) => item.id === addSelect.value);
      if (!shot) return;
      const start = formMode(form) === 'shared_clip' ? Number(segments.at(-1)?.to_frame || '0') : 0;
      const end = Math.min(lastFrame, start + shot.duration_frames);
      focusId = shot.id;
      segments.push({ shot_id: shot.id, from_frame: String(start), to_frame: String(end), label: '' });
    } else if (index < 0) return;
    else if (action === 'remove-shot') {
      segments.splice(index, 1);
      focusId = segments[Math.min(index, segments.length - 1)]?.shot_id;
    } else if (action === 'move-earlier' || action === 'move-later') {
      const destination = index + (action === 'move-earlier' ? -1 : 1);
      if (!segments[destination]) return;
      [segments[index], segments[destination]] = [segments[destination], segments[index]];
    } else return;

    for (const edge of Array.from(handoffList.querySelectorAll<HTMLElement>('.generation-handoff'), handoffFields)) {
      remembered.set(edgeKey(edge.before, edge.after), edge);
    }
    const candidates = availableShots(project, segments);
    const formerChoice = addSelect.value;
    list.innerHTML = segmentRows(project, segments);
    handoffList.innerHTML = handoffRows(project, segments, remembered);
    addSelect.innerHTML = shotOptions(candidates);
    if (candidates.some((shot) => shot.id === formerChoice)) addSelect.value = formerChoice;
    addSelect.disabled = addButton.disabled = !candidates.length;
    clearError();

    const focusedRow = [...list.querySelectorAll<HTMLElement>('.generation-segment')].find((item) => item.dataset.shotId === focusId);
    const focusControl = focusedRow?.querySelector<HTMLButtonElement>(`[data-generation-action=${action}]:not(:disabled)`)
      ?? focusedRow?.querySelector<HTMLInputElement>('[name=from_frame]') ?? addSelect;
    focusControl.focus();
    form.dispatchEvent(new Event('editor-change', { bubbles: true }));
  });
}

export function readGenerationBatch(form: HTMLFormElement, project: Project): GenerationBatch | undefined {
  if (!form.reportValidity()) return;
  const error = form.querySelector<HTMLElement>('.generation-form-error')!;
  const invalid = (message: string, control: HTMLElement | null = null) => {
    error.textContent = message;
    error.hidden = false;
    control?.focus();
    return undefined;
  };
  const titleField = form.querySelector<HTMLInputElement>('[name=title]')!;
  const title = titleField.value.trim();
  if (!title) return invalid('请输入批次名称。', titleField);
  const rows = [...form.querySelectorAll<HTMLElement>('.generation-segment')];
  if (!rows.length) return invalid('批次至少需要一个镜头。', form.querySelector<HTMLSelectElement>('[name=add_shot]'));
  const mode = formMode(form);
  const segments: GenerationSegment[] = [];
  for (const row of rows) {
    const entry = segmentFields(row);
    const from = Number(entry.from_frame);
    const to = Number(entry.to_frame);
    if (from >= to) return invalid(`${entry.shot_id} 的结束帧需要晚于起始帧。`, row.querySelector<HTMLInputElement>('[name=to_frame]'));
    if (mode === 'shared_clip' && from < (segments.at(-1)?.to_frame ?? 0)) {
      return invalid(`${entry.shot_id} 的源起始帧需要在上一段结束帧或之后。`, row.querySelector<HTMLInputElement>('[name=from_frame]'));
    }
    segments.push({ shot_id: entry.shot_id, from_frame: from, to_frame: to, label: entry.label.trim() });
  }
  const handoffs = activeHandoffs(form, mode).map((edge) => ({ ...edge, note: edge.note.trim() }));
  const used = new Set(project.generation_batches.map((batch) => batch.id));
  for (const shot of project.draft.shots) {
    for (const take of shot.takes) if (take.source_range) used.add(take.source_range.batch_id);
  }
  let number = 1;
  const batchId = () => `M${String(number).padStart(2, '0')}`;
  while (used.has(batchId())) number++;
  return { id: form.dataset.batchId || batchId(), title, mode, segments, handoffs,
    note: form.querySelector<HTMLTextAreaElement>('[name=note]')!.value.trim(), trial: form.querySelector<HTMLInputElement>('[name=trial]')!.checked };
}
