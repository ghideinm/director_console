import { projectUrl } from './project.js';
import type { ProjectSummary } from './project.js';

export type ExportCheck =
  | { url: string }
  | { currentRevision: string | null };

export async function checkSelectedExport(project: ProjectSummary): Promise<ExportCheck> {
  const url = `${projectUrl(project.id)}/export?expected_revision=${project.revision}`;
  const response = await fetch(url, { method: 'HEAD', cache: 'no-store' });
  const currentRevision = response.headers.get('X-Current-Revision');
  if (response.status === 409) return { currentRevision };
  if (response.status === 400) throw new Error('没有可导出的选用版本，或选用素材文件无法读取。');
  if (!response.ok) throw new Error(`无法导出选用素材（${response.status}）。`);
  if (currentRevision !== String(project.revision)) throw new Error('服务未能确认交剪修订，请重新打开导演台再试。');
  return { url };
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
