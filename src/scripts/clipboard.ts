/**
 * Shared clipboard & transient toast utilities.
 * Used by code blocks, Mermaid blocks, KaTeX LaTeX copy, and LicenseNotice.
 */

let toastEl: HTMLDivElement | null = null;
let toastTimer: number | undefined;

/** Copy plain text to clipboard using the modern Clipboard API with a safe textarea fallback. */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy selection fallback in restricted / non-HTTPS contexts
    }
  }

  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    const legacyCopy = (document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand;
    ok = typeof legacyCopy === 'function' ? legacyCopy.call(document, 'copy') : false;
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/** Briefly flash a button's label and `.copied` state after a copy action. */
export function flashButtonLabel(
  btn: HTMLElement,
  ok: boolean,
  successLabel = '已复制',
  failLabel = '失败',
  durationMs = 1600
): void {
  const orig = btn.dataset.origLabel || btn.textContent || '复制';
  btn.dataset.origLabel = orig;

  if (ok) {
    btn.textContent = successLabel;
    btn.classList.add('copied');
    window.setTimeout(() => {
      btn.textContent = orig;
      btn.classList.remove('copied');
    }, durationMs);
  } else {
    btn.textContent = failLabel;
    window.setTimeout(() => {
      btn.textContent = orig;
    }, 1400);
  }
}

/** Show a lightweight monochrome toast near bottom-center. */
export function showToast(message: string, durationMs = 1600): void {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'copy-toast';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = message;
  toastEl.classList.add('is-visible');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl?.classList.remove('is-visible');
  }, durationMs);
}
