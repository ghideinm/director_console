import { latestTake, projectUrl, reviewOwnerShot, selectedTake, takeDurationMs } from './project.js';
import type { Project, ProjectSummary, Shot } from './project.js';
import { escapeHtml, statuses, takeCode, videoTiming } from './view.js';

interface ExportIssue { shot: Shot; kind: 'gap' | 'timing'; label: string }

export function planExport(project: Project) {
  const assets = new Map(project.assets.map((asset) => [asset.id, asset]));
  const issues: ExportIssue[] = [];
  let selected = 0;
  let timingDifferences = 0;
  for (const shot of project.draft.shots) {
    const take = selectedTake(shot);
    if (!take) {
      const owner = reviewOwnerShot(project, shot);
      if (owner.id !== shot.id && selectedTake(owner)) {
        selected++;
        continue;
      }
      const latest = latestTake(owner);
      const label = owner.takes.some((entry) => entry.status === 'approved') ? (owner.id !== shot.id ? `共用 ${owner.id} · 已通过未选用` : '已通过 · 未选用')
        : latest ? (owner.id !== shot.id ? `共用 ${owner.id} · ${statuses[latest.status]}` : statuses[latest.status])
          : (owner.id !== shot.id ? `共用 ${owner.id} · 未导入视频` : '未导入视频');
      issues.push({ shot, kind: 'gap', label });
      continue;
    }
    selected++;
    const asset = assets.get(take.asset_id);
    if (!asset) continue;
    const { text, difference } = videoTiming(shot, project.fps, takeDurationMs(take, asset));
    if (difference) {
      timingDifferences++;
      issues.push({ shot, kind: 'timing', label: `选用 ${takeCode(take)} · ${difference} · ${text}` });
    }
  }
  return { total: project.draft.shots.length, selected, timingDifferences, issues };
}

export function exportChecklist(plan: ReturnType<typeof planExport>): string {
  if (!plan.total) return '';
  const missing = plan.total - plan.selected;
  const title = '交剪清单';
  const count = `已选用 ${plan.selected} / ${plan.total} 镜`;
  if (!plan.issues.length) return `<div class="edit-checklist"><strong>${title}</strong> <span>${count}</span></div>`;
  const flags = [missing ? `${missing} 镜未选用` : '', plan.timingDifferences ? `${plan.timingDifferences} 镜时长有差异` : ''].filter(Boolean);
  const rows = plan.issues.map(({ shot, kind, label }) => `<li><button type="button" class="edit-checklist-shot" data-action="shot" data-id="${escapeHtml(shot.id)}" data-export-shot="${escapeHtml(shot.id)}" data-export-issue="${kind}"><span class="shot-code">${escapeHtml(shot.id)}</span><strong>${escapeHtml(shot.title)}</strong><span class="edit-checklist-issue">${label}</span></button></li>`).join('');
  const help = plan.selected === 0 ? '通过并选用至少一镜后可下载。'
    : missing ? '未选镜头会在镜序清单中保留位置。' : '';
  return `<details class="edit-checklist" data-group="export-checklist"><summary><strong>${title}</strong> <span>${count}</span> <span class="edit-checklist-flags">${flags.join(' · ')}</span></summary>
    ${help ? `<p class="meta">${help}</p>` : ''}<ul class="edit-checklist-list">${rows}</ul></details>`;
}

export type ExportCheck =
  | { url: string }
  | { currentRevision: string | null };

export async function checkSelectedExport(project: ProjectSummary): Promise<ExportCheck> {
  const endpoint = `${projectUrl(project.id)}/export`;
  const query = `expected_revision=${project.revision}`;
  const response = await fetch(`${endpoint}/check?${query}`, { cache: 'no-store' });
  const currentRevision = response.headers.get('X-Current-Revision');
  if (response.status === 409) return { currentRevision };
  if (response.status !== 204) {
    const detail = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new Error(typeof detail?.error === 'string' ? detail.error : `无法导出选用素材（${response.status}）。`);
  }
  if (currentRevision !== String(project.revision)) throw new Error('服务未能确认交剪修订，请重新打开导演台再试。');
  return { url: `${endpoint}?${query}` };
}

export function downloadSelectedExport(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
}
