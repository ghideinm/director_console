import { generationDraftState } from './generation.js';

interface DraftSnapshot {
  fields: string;
  files: File[];
}

const editorSelector = 'form[data-form]:not([data-navigation])';

function snapshot(form: HTMLFormElement): DraftSnapshot {
  const fields = form.dataset.form === 'generation-batch'
    ? generationDraftState(form)
    : [...new FormData(form)].filter((entry) => typeof entry[1] === 'string');
  const files = Array.from(form.querySelectorAll<HTMLInputElement>('input[type=file]'))
    .flatMap((input) => Array.from(input.files ?? []));
  return { fields: JSON.stringify(fields), files };
}

export class EditorDrafts {
  private readonly saved = new WeakMap<HTMLFormElement, DraftSnapshot>();

  capture(root: ParentNode): void {
    for (const form of root.querySelectorAll<HTMLFormElement>(editorSelector)) {
      if (!this.saved.has(form)) this.saved.set(form, snapshot(form));
    }
  }

  hasChanges(root: ParentNode, except?: HTMLFormElement): boolean {
    for (const form of root.querySelectorAll<HTMLFormElement>(editorSelector)) {
      if (form === except) continue;
      const previous = this.saved.get(form);
      if (!previous) continue;
      const current = snapshot(form);
      if (previous.fields !== current.fields || previous.files.length !== current.files.length
        || previous.files.some((file, index) => file !== current.files[index])) return true;
    }
    return false;
  }
}
