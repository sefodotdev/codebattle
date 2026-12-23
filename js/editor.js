/**
 * The code editor: Monaco, loaded lazily.
 *
 * Monaco is what LeetCode runs, so the feel is the one people expect: line
 * numbers, bracket matching, Python and C++ highlighting, the same dark palette
 * as the rest of the page.
 *
 * None of it is on the first paint. The home screen and the lobby load without
 * it; the editor is fetched the first time a lobby has a bot to edit. If the
 * CDN is unreachable the plain textarea underneath stays, and the game works
 * exactly the same without colours.
 */
import { cursorInBody } from '../shared/templates.js';

const MONACO_VERSION = '0.52.2';
const CDN = `https://cdn.jsdelivr.net/npm/monaco-editor@${MONACO_VERSION}/min`;
const LOAD_TIMEOUT_MS = 20000;

let monacoPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('the editor script failed to load')));
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('the editor script failed to load'));
    document.head.appendChild(script);
  });
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('the editor took too long to load')), ms)),
  ]);
}

/** Load the AMD build from the CDN, once per page. */
export function loadMonaco() {
  if (monacoPromise) return monacoPromise;
  monacoPromise = withTimeout((async () => {
    await loadScript(`${CDN}/vs/loader.js`);
    const amdRequire = globalThis.require;
    if (typeof amdRequire !== 'function') throw new Error('the editor loader did not install require');

    // Monaco runs its language service in a worker. Across origins that worker
    // has to be bootstrapped from a data URL, or the browser refuses it.
    globalThis.MonacoEnvironment = {
      getWorkerUrl() {
        const proxy = `importScripts('${CDN}/vs/base/worker/workerMain.js');`;
        return `data:text/javascript;charset=utf-8,${encodeURIComponent(proxy)}`;
      },
    };

    amdRequire.config({ paths: { vs: `${CDN}/vs` } });
    await new Promise((resolve, reject) => {
      amdRequire(['vs/editor/editor.main'], resolve, reject);
    });
    const monaco = globalThis.monaco;
    if (!monaco || !monaco.editor) throw new Error('monaco did not load');

    monaco.editor.defineTheme('codebattle-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '6b7a8c', fontStyle: 'italic' },
        { token: 'keyword', foreground: '5eead4' },
        { token: 'string', foreground: 'fbbf24' },
        { token: 'number', foreground: 'f472b6' },
        { token: 'type', foreground: 'a78bfa' },
      ],
      colors: {
        'editor.background': '#080c11',
        'editor.foreground': '#e6edf3',
        'editorLineNumber.foreground': '#3d4b5a',
        'editorLineNumber.activeForeground': '#8b98a9',
        'editor.lineHighlightBackground': '#0d141c',
        'editor.selectionBackground': '#1d4a45',
        'editorCursor.foreground': '#5eead4',
        'editorIndentGuide.background1': '#17212c',
        'editorWidget.background': '#0d1117',
        'editorSuggestWidget.background': '#0d1117',
        'scrollbarSlider.background': '#1f2b3880',
      },
    });
    return monaco;
  })(), LOAD_TIMEOUT_MS);
  return monacoPromise;
}

export class CodeEditor {
  /**
   * @param {object} opts
   * @param {HTMLElement} opts.host      where the editor mounts
   * @param {HTMLTextAreaElement} opts.fallback  the plain textarea underneath
   * @param {(text:string)=>void} opts.onChange
   */
  constructor({ host, fallback, onChange }) {
    this.host = host;
    this.fallback = fallback;
    this.onChange = onChange || (() => {});
    this.monaco = null;
    this.view = null;
    this.mounting = false;
    this.failed = false;
    this.lang = 'python';
    this.listener = null;
  }

  get ready() {
    return !!this.view;
  }

  /** True once the editor is up, or once we know it will never be. */
  get settled() {
    return !!this.view || this.failed;
  }

  /**
   * On a phone, Monaco's tap-to-focus and touch scrolling are not reliable
   * enough to ship: the plain textarea is a native control, opens instantly,
   * brings up the right keyboard and scrolls the way the platform expects. So
   * small screens and touch devices keep the textarea, and the same interface
   * hides the difference from the rest of the app.
   */
  static prefersPlainEditor() {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(max-width: 700px)').matches
      || window.matchMedia('(pointer: coarse)').matches;
  }

  async mount() {
    if (this.mounting || this.settled) return this.view;
    if (CodeEditor.prefersPlainEditor()) {
      this.plain = true;
      this.failed = true;
      return null;
    }
    this.mounting = true;
    try {
      const monaco = await loadMonaco();
      this.monaco = monaco;
      this.view = monaco.editor.create(this.host, {
        value: this.fallback.value || '',
        language: this.lang === 'cpp' ? 'cpp' : 'python',
        theme: 'codebattle-dark',
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        lineNumbers: 'on',
        matchBrackets: 'always',
        bracketPairColorization: { enabled: true },
        renderLineHighlight: 'line',
        scrollBeyondLastLine: false,
        smoothScrolling: false,
        tabSize: 4,
        insertSpaces: true,
        padding: { top: 10, bottom: 10 },
        overviewRulerLanes: 0,
        scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
      });
      this.listener = this.view.onDidChangeModelContent(() => {
        this.onChange(this.value);
      });
      this.host.classList.remove('hidden');
      this.fallback.classList.add('hidden');
      this.fallback.setAttribute('aria-hidden', 'true');
      return this.view;
    } catch (error) {
      // No editor: the textarea is still a perfectly good way to write a bot.
      this.failed = true;
      this.host.classList.add('hidden');
      console.warn(`code editor unavailable, using the plain textarea: ${error.message}`);
      return null;
    } finally {
      this.mounting = false;
    }
  }

  get value() {
    return this.view ? this.view.getValue() : this.fallback.value;
  }

  isFocused() {
    return this.view ? this.view.hasTextFocus() : document.activeElement === this.fallback;
  }

  /**
   * Replace the whole document.
   * @param {string} text
   * @param {{cursor?: 'body'|number, focus?: boolean}} [opts]
   */
  setValue(text, opts = {}) {
    const doc = String(text ?? '');
    if (!this.view) {
      this.fallback.value = doc;
      if (opts.focus) this.fallback.focus();
      return;
    }
    // setValue would clear undo history; a full-range edit keeps it
    const model = this.view.getModel();
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: doc }], () => null);
    const offset = opts.cursor === 'body' ? cursorInBody(doc, this.lang) : opts.cursor;
    if (typeof offset === 'number') {
      const position = model.getPositionAt(Math.max(0, Math.min(offset, doc.length)));
      this.view.setPosition(position);
    }
    if (opts.focus) this.view.focus();
  }

  setLanguage(lang) {
    const next = lang === 'cpp' ? 'cpp' : 'python';
    if (next === this.lang) return;
    this.lang = next;
    if (!this.view || !this.monaco) return;
    this.monaco.editor.setModelLanguage(this.view.getModel(), next);
  }

  focus() {
    if (this.view) this.view.focus();
    else this.fallback.focus();
  }

  /** Put the cursor in the body of a fresh bot and focus the editor. */
  focusBody() {
    if (this.view) {
      const doc = this.value;
      const position = this.view.getModel().getPositionAt(cursorInBody(doc, this.lang));
      this.view.setPosition(position);
      this.view.focus();
    } else {
      const doc = this.fallback.value;
      const at = cursorInBody(doc, this.lang);
      this.fallback.focus();
      this.fallback.setSelectionRange(at, at);
    }
  }
}
