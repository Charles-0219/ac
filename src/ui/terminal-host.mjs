import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';

/**
 * Hardened xterm.js terminal host tailored for Antigravity iframes, macOS CJK IME,
 * Claude Code (Ink), and Codex (Ratatui).
 */
export class AcTerminalHost {
  constructor({ paneId, containerEl, onInput, onResize, onSelection, onPasteImage }) {
    this.paneId = paneId;
    this.containerEl = containerEl;
    this.onInput = onInput;
    this.onResize = onResize;
    this.onSelection = onSelection;
    this.onPasteImage = onPasteImage;
    this.lastCols = 0;
    this.lastRows = 0;
    this.resizeTimer = null;

    this.term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      cursorStyle: 'block',
      fontSize: 12.5,
      lineHeight: 1.24,
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, "Cascadia Mono", "PingFang SC", "Hiragino Sans GB", monospace',
      scrollback: 3000,
      macOptionIsMeta: true,
      theme: this._resolveTheme(),
    });

    this.fitAddon = new FitAddon();
    this.unicode11 = new Unicode11Addon();
    this.webLinks = new WebLinksAddon();

    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(this.unicode11);
    this.term.loadAddon(this.webLinks);
    this.term.unicode.activeVersion = '11';

    this.term.open(containerEl);
    this._installKeyAndImeGuards();
    this._installPasteHandler();

    this.term.onData((data) => {
      this.onInput?.(this.paneId, data);
    });

    this.term.onSelectionChange(() => {
      const sel = this.term.getSelection();
      this.onSelection?.(this.paneId, sel || '');
    });

    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(containerEl);
    this.scheduleFit(true);
  }

  _resolveTheme() {
    const isLight =
      document.documentElement.classList.contains('light') ||
      document.documentElement.getAttribute('data-theme') === 'light';
    if (isLight) {
      return {
        background: '#fafbfc',
        foreground: '#1b1f23',
        cursor: '#0969da',
        selectionBackground: 'rgba(9, 105, 218, 0.22)',
      };
    }
    return {
      background: '#111318',
      foreground: '#e6edf3',
      cursor: '#58a6ff',
      selectionBackground: 'rgba(88, 166, 255, 0.28)',
    };
  }

  refreshTheme() {
    this.term.options.theme = this._resolveTheme();
  }

  _installKeyAndImeGuards() {
    this.term.attachCustomKeyEventHandler((e) => {
      // 1. MANDATORY CJK / macOS Pinyin IME composition bypass!
      if (e.isComposing || e.keyCode === 229) {
        return true;
      }

      if (e.type !== 'keydown') return true;

      // 2. Keep Tab / Shift+Tab inside TUI (Claude Code mode cycle) — never escape iframe!
      if (e.key === 'Tab') {
        e.preventDefault();
        return true;
      }

      // 3. Keep Escape inside TUI (Claude Code double-Esc rewind/interrupt)
      if (e.key === 'Escape') {
        e.stopPropagation();
        return true;
      }

      // 4. Shift+Enter -> newline sequence for Claude & Codex composers
      if (e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        this.onInput?.(this.paneId, '\x1b[13;2u');
        return false;
      }

      // 5. macOS Cmd+C copies selection (never blocks Ctrl+C SIGINT!)
      if (e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'c') {
        const sel = this.term.getSelection();
        if (sel) {
          e.preventDefault();
          this._copyText(sel);
          return false;
        }
        return false;
      }

      // 6. Let global workbench shortcuts bubble (Alt+1..4, Cmd+Shift+U, Cmd+K, Ctrl+\)
      if (
        (e.altKey && /^[1-9]$/.test(e.key)) ||
        ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'u') ||
        ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k') ||
        (e.ctrlKey && e.key === '\\')
      ) {
        return false;
      }

      return true;
    });
  }

  _copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).catch(() => this._fallbackCopy(text));
    } else {
      this._fallbackCopy(text);
    }
  }

  _fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch {}
    document.body.removeChild(ta);
  }

  _installPasteHandler() {
    this.containerEl.addEventListener(
      'paste',
      (e) => {
        const items = e.clipboardData?.files;
        if (items && items.length > 0) {
          const img = Array.from(items).find((f) => f.type.startsWith('image/'));
          if (img && this.onPasteImage) {
            e.preventDefault();
            e.stopPropagation();
            const reader = new FileReader();
            reader.onload = () => {
              const res = String(reader.result || '');
              const idx = res.indexOf(',');
              if (idx !== -1) {
                const ext = (img.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
                this.onPasteImage(this.paneId, ext, res.slice(idx + 1));
              }
            };
            reader.readAsDataURL(img);
          }
        }
      },
      true,
    );
  }

  writeBytes(uint8Array) {
    if (uint8Array && uint8Array.length > 0) {
      this.term.write(uint8Array);
    }
  }

  restoreSnapshotBytes(uint8Array) {
    this.term.reset();
    if (uint8Array && uint8Array.length > 0) {
      this.term.write(uint8Array);
    }
  }

  getSelection() {
    return this.term.getSelection() || '';
  }

  focus() {
    try {
      this.term.focus();
    } catch {}
  }

  /**
   * 0x0 hidden-pane guard + 120ms debounce so collapsing Aux Pane NEVER sends
   * destructive 2x1 SIGWINCH resizes to Codex or Claude Code TUIs.
   */
  scheduleFit(immediate = false) {
    const run = () => {
      const rect = this.containerEl.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 80) return;
      try {
        this.fitAddon.fit();
      } catch {
        return;
      }
      const cols = this.term.cols;
      const rows = this.term.rows;
      if (cols < 20 || rows < 5) return;
      if (cols !== this.lastCols || rows !== this.lastRows) {
        this.lastCols = cols;
        this.lastRows = rows;
        this.onResize?.(this.paneId, cols, rows);
      }
    };

    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    if (immediate) {
      requestAnimationFrame(run);
    } else {
      this.resizeTimer = setTimeout(run, 120);
    }
  }

  dispose() {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    try {
      this.resizeObserver.disconnect();
    } catch {}
    try {
      this.term.dispose();
    } catch {}
  }
}
