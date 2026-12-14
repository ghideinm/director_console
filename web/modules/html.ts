/** Auto-escaping HTML templates: every interpolated value is escaped unless it is already `Html`. */

export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

export type Part = Html | string | number | boolean | null | undefined | readonly Part[];

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (character) => entities[character]!);
}

function render(part: Part): string {
  if (part === null || part === undefined || typeof part === 'boolean') return '';
  if (part instanceof Html) return part.value;
  if (Array.isArray(part)) return part.map(render).join('');
  return escapeHtml(part as string | number);
}

export function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  let out = strings[0]!;
  values.forEach((value, index) => {
    out += render(value) + strings[index + 1]!;
  });
  return new Html(out);
}

/** Trusted markup that must not be escaped. */
export function raw(markup: string): Html {
  return new Html(markup);
}

function inline(escaped: string): string {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

/** A small Markdown subset (headings, lists, quotes, rules, inline code and emphasis) on escaped text. */
export function markdown(source: string): Html {
  const text = source.trim();
  if (!text) return raw('');
  const out: string[] = [];
  let inList = false;
  const closeList = () => {
    if (inList) out.push('</ul>');
    inList = false;
  };
  for (const line of escapeHtml(text)
    .split(/\r?\n/)
    .map((value) => value.trimEnd())) {
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    const quote = /^&gt;\s?(.*)$/.exec(line);
    if (!bullet) closeList();
    if (!line.trim()) continue;
    if (/^---+$/.test(line.trim())) out.push('<hr>');
    else if (heading) out.push(`<h${heading[1]!.length + 2}>${inline(heading[2]!)}</h${heading[1]!.length + 2}>`);
    else if (bullet) {
      if (!inList) out.push('<ul>');
      inList = true;
      out.push(`<li>${inline(bullet[1]!)}</li>`);
    } else if (quote) out.push(`<blockquote>${inline(quote[1]!)}</blockquote>`);
    else out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return raw(`<div class="md-body">${out.join('')}</div>`);
}

export function timecode(milliseconds: number, precise = false): string {
  const whole = Math.max(0, Math.floor(milliseconds));
  const minutes = String(Math.floor(whole / 60_000)).padStart(2, '0');
  const seconds = String(Math.floor((whole / 1000) % 60)).padStart(2, '0');
  return `${minutes}:${seconds}${precise ? `.${String(whole % 1000).padStart(3, '0')}` : ''}`;
}

export function frameSeconds(frames: number, fps: number): string {
  return (frames / fps).toFixed(2).replace(/\.?0+$/, '');
}

export function stagePlaceholder(title: string, help: string): Html {
  return html`<div class="stage-placeholder"><span class="stage-icon" aria-hidden="true"></span><strong>${title}</strong><span>${help}</span></div>`;
}

export function info(label: string, value: string): Html {
  return html`<div class="info-block"><div class="info-label">${label}</div><p class="description">${value || '待补'}</p></div>`;
}
