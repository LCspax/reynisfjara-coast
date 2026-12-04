/**
 * InspectorPanel — a dockable parameter panel in the spirit of Unity's
 * Inspector for the coast scene.
 *
 * The panel never owns the scene state. It is handed a list of groups (each a
 * list of typed rows) plus a `read`/`write` pair that serialises and restores
 * whatever the page considers "the tuning state". Everything else — the
 * two-column row grid, collapsible sections, the modified-property markers,
 * the snapshot history and the four footer commands — is generic.
 *
 * Why a snapshot model: a parameter set here is not a flat object (the massif
 * page also stores sky/fog colours outside its `guiState`), and undo has to be
 * one action for a whole preset, not one action per slider. So the page hands
 * over a plain snapshot, and the panel keeps a linear history of them.
 *
 *   const panel = new InspectorPanel({ groups, read, write, storageKey });
 *   panel.capture("氛围预设 · 北欧阴天");   // push a labelled history entry
 *   panel.sync();                            // re-read the state into the UI
 */

export type ParamValue = number | boolean | string;
export type Snapshot = Record<string, unknown>;
export type MessageKind = "idle" | "ok" | "warn" | "info";

export interface InspectorOption {
  label: string;
  value: ParamValue;
}

export interface InspectorParam {
  /** Snapshot key. Also the identity used for the modified markers. */
  key: string;
  label: string;
  kind: "slider" | "toggle" | "select" | "color" | "action";
  min?: number;
  max?: number;
  step?: number;
  options?: InspectorOption[];
  get?: () => ParamValue;
  set?: (value: ParamValue) => void;
  /** Called after `set`, for pages that apply uniforms on every input tick. */
  onChange?: (value: ParamValue) => void;
  /** Called once per gesture (slider release / field commit), for work too
   *  expensive to do on every drag tick — a geometry rebuild, a resize. */
  onCommit?: () => void;
  /** Rows can hide themselves, e.g. sliders that only apply in a sub-mode. */
  visible?: () => boolean;
  /**
   * Whether a value counts as a user edit. Clock-driven and ephemeris-derived
   * rows pass `false` (or a predicate) so the simulation advancing is not
   * reported as "you changed this".
   */
  track?: boolean | (() => boolean);
  /** For `action` rows. */
  action?: () => void;
  /** Feedback line shown after an action row fires. */
  done?: string;
  hint?: string;
}

export interface InspectorGroup {
  id: string;
  title: string;
  note?: string;
  collapsed?: boolean;
  /** Columns for action rows (default 1 = full width). */
  columns?: number;
  params: InspectorParam[];
}

export interface InspectorOptions {
  title: string;
  kicker?: string;
  subtitle?: string;
  /** localStorage namespace for the saved defaults. */
  storageKey: string;
  groups: InspectorGroup[];
  read: () => Snapshot;
  write: (state: Snapshot) => void;
  /** Shipped defaults, when they differ from whatever the page boots with. */
  factory?: Snapshot;
  /**
   * Persist a new default set. When supplied, the page owns the write (and the
   * panel stops touching localStorage) — the coast writes a source file through
   * the dev server, so the saved look survives a refresh and a fresh checkout.
   */
  saveDefaults?: (state: Snapshot) => Promise<{ ok: boolean; message: string }>;
  /** Tooltip for the save button, so it can name where the default lands. */
  saveHint?: string;
}

interface RowHandle {
  param: InspectorParam;
  row: HTMLElement;
  refresh: () => void;
}

interface HistoryEntry {
  state: Snapshot;
  label: string;
}

const MAX_HISTORY = 120;
const FEEDBACK_HOLD_MS = 4200;

function tag<K extends keyof HTMLElementTagNameMap>(name: K, cls?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(name);
  if (cls) node.className = cls;
  return node;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function decimalsOf(step: number | undefined): number {
  if (!step || !Number.isFinite(step)) return 2;
  const text = String(step);
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : Math.min(6, text.length - dot - 1);
}

function formatValue(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return "0";
  const fixed = value.toFixed(decimals);
  if (decimals === 0) return fixed;
  return fixed.replace(/\.?0+$/, "") || "0";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class InspectorPanel {
  readonly root: HTMLElement;

  private readonly opts: InspectorOptions;
  private readonly rows: RowHandle[] = [];
  private readonly bodyEl: HTMLElement;
  private readonly msgEl: HTMLElement;
  private readonly msgTextEl: HTMLElement;
  private readonly btnSave: HTMLButtonElement;
  private readonly btnRestore: HTMLButtonElement;
  private readonly btnUndo: HTMLButtonElement;
  private readonly btnRedo: HTMLButtonElement;
  private readonly collapseBtn: HTMLButtonElement;
  private readonly tabEl: HTMLButtonElement;
  private readonly collapsedGroups = new Set<string>();
  private readonly storeKey: string;

  private readonly factory: Snapshot;
  private saved: Snapshot | null;
  private history: HistoryEntry[];
  private cursor = 0;
  private dirtyCount = 0;
  private holdUntil = 0;
  private idleTimer = 0;

  constructor(options: InspectorOptions) {
    this.opts = options;
    this.storeKey = `${options.storageKey}:defaults`;
    this.factory = clone(options.read());
    if (options.factory) Object.assign(this.factory, options.factory);
    this.saved = options.saveDefaults ? null : this.loadSaved();

    for (const group of options.groups) {
      if (group.collapsed) this.collapsedGroups.add(group.id);
    }

    this.root = tag("aside", "insp");
    this.root.id = "inspector";
    this.root.setAttribute("aria-label", "参数面板");

    const head = tag("header", "insp-head");
    const titles = tag("div", "insp-titles");
    if (options.kicker) {
      const kicker = tag("p", "insp-kicker");
      kicker.textContent = options.kicker;
      titles.append(kicker);
    }
    const title = tag("h2", "insp-title");
    title.textContent = options.title;
    titles.append(title);
    const count = options.groups.reduce((sum, group) => sum + group.params.length, 0);
    const subtitle = tag("p", "insp-sub");
    subtitle.textContent = options.subtitle ?? `${options.groups.length} 组 · ${count} 项参数`;
    titles.append(subtitle);
    head.append(titles);

    this.collapseBtn = tag("button", "insp-collapse");
    this.collapseBtn.type = "button";
    this.collapseBtn.title = "收起面板（H）";
    this.collapseBtn.setAttribute("aria-label", "收起参数面板");
    this.collapseBtn.textContent = "›";
    this.collapseBtn.addEventListener("click", () => this.setCollapsed(true));
    head.append(this.collapseBtn);
    this.root.append(head);

    this.bodyEl = tag("div", "insp-body");
    this.bodyEl.tabIndex = 0;
    for (const group of options.groups) this.bodyEl.append(this.buildGroup(group));
    this.root.append(this.bodyEl);

    const foot = tag("footer", "insp-foot");
    this.msgEl = tag("p", "insp-msg");
    this.msgEl.setAttribute("role", "status");
    this.msgEl.setAttribute("aria-live", "polite");
    const dot = tag("span", "insp-msg-dot");
    this.msgTextEl = tag("span", "insp-msg-text");
    this.msgEl.append(dot, this.msgTextEl);
    foot.append(this.msgEl);

    const actions = tag("div", "insp-actions");
    this.btnSave = this.buildAction(
      "insp-act insp-act--primary",
      "保存当前参数为默认",
      this.opts.saveHint ?? "把当前参数写为新的默认值",
    );
    this.btnSave.addEventListener("click", () => void this.saveDefault());
    actions.append(this.btnSave);

    const tri = tag("div", "insp-actions-tri");
    this.btnRestore = this.buildAction("insp-act", "还原为默认", "回到默认参数（已保存的默认，否则为工程默认）");
    this.btnRestore.addEventListener("click", () => this.restoreDefault());
    this.btnUndo = this.buildAction("insp-act", "↶ 撤回", "撤回上一步参数改动（Ctrl+Z）");
    this.btnUndo.addEventListener("click", () => this.undo());
    this.btnRedo = this.buildAction("insp-act", "↷ 还原", "重做被撤回的一步（Ctrl+Shift+Z）");
    this.btnRedo.addEventListener("click", () => this.redo());
    tri.append(this.btnRestore, this.btnUndo, this.btnRedo);
    actions.append(tri);
    foot.append(actions);
    this.root.append(foot);

    this.history = [{ state: clone(this.factory), label: "初始状态" }];
    this.cursor = 0;

    this.tabEl = tag("button", "insp-tab");
    this.tabEl.type = "button";
    this.tabEl.textContent = "参数面板";
    this.tabEl.title = "展开参数面板（H）";
    this.tabEl.setAttribute("aria-label", "展开参数面板");
    this.tabEl.addEventListener("click", () => this.setCollapsed(false));

    document.body.append(this.root, this.tabEl);

    window.addEventListener("keydown", this.onKeydown);
    this.sync();

    // A narrow viewport is dominated by the render; start with the dock closed
    // so the scene gets the whole frame, and leave the tab as the way in. The
    // same happens when a window is dragged across the breakpoint, because at
    // that width the dock would otherwise cover half the picture.
    const narrow = window.matchMedia("(max-width: 860px)");
    if (narrow.matches) this.setCollapsed(true);
    narrow.addEventListener("change", (event) => {
      if (event.matches) this.setCollapsed(true);
    });
  }

  // ------------------------------------------------------------------ public

  /** Re-read the page state into every control and button. */
  sync(): void {
    for (const handle of this.rows) handle.refresh();
    this.refreshStatus();
  }

  /** Push the current state as a labelled undo step (no-op when unchanged). */
  capture(label: string): void {
    const state = clone(this.opts.read());
    if (equal(state, this.history[this.cursor].state)) return;
    this.history = this.history.slice(0, this.cursor + 1);
    this.history.push({ state, label });
    if (this.history.length > MAX_HISTORY) this.history.shift();
    this.cursor = this.history.length - 1;
    this.refreshStatus();
  }

  notify(text: string, kind: MessageKind = "ok"): void {
    this.flash(text, kind);
  }

  /** Re-read only the named rows, for values the page keeps animating itself. */
  refresh(keys: string[]): void {
    const wanted = new Set(keys);
    for (const handle of this.rows) {
      if (wanted.has(handle.param.key)) handle.refresh();
    }
    this.refreshStatus();
  }

  // ------------------------------------------------------------------- build

  private buildGroup(group: InspectorGroup): HTMLElement {
    const section = tag("section", "insp-group");
    section.dataset.group = group.id;

    const header = tag("button", "insp-gh");
    header.type = "button";
    const caret = tag("span", "insp-caret");
    const name = tag("span", "insp-gname");
    name.textContent = group.title;
    header.append(caret, name);
    if (group.note) {
      const note = tag("span", "insp-gnote");
      note.textContent = group.note;
      header.append(note);
    }
    header.setAttribute("aria-expanded", String(!this.collapsedGroups.has(group.id)));
    header.addEventListener("click", () => {
      const collapsed = !this.collapsedGroups.has(group.id);
      if (collapsed) this.collapsedGroups.add(group.id);
      else this.collapsedGroups.delete(group.id);
      this.applyGroupCollapsed(section, header, group.id);
    });
    section.append(header);

    const list = tag("div", "insp-list");
    if (group.columns && group.columns > 1) {
      list.classList.add("insp-list--grid");
      list.style.setProperty("--insp-cols", String(group.columns));
    }
    for (const param of group.params) list.append(this.buildRow(param));
    section.append(list);
    this.applyGroupCollapsed(section, header, group.id);
    return section;
  }

  private applyGroupCollapsed(section: HTMLElement, header: HTMLElement, id: string): void {
    const collapsed = this.collapsedGroups.has(id);
    section.classList.toggle("is-collapsed", collapsed);
    header.setAttribute("aria-expanded", String(!collapsed));
  }

  private buildRow(param: InspectorParam): HTMLElement {
    const row = tag("div", "insp-row");
    row.dataset.kind = param.kind;
    row.dataset.key = param.key;

    if (param.kind === "action") {
      row.classList.add("insp-row--action");
      const button = tag("button", "insp-btn");
      button.type = "button";
      button.textContent = param.label;
      if (param.hint) button.title = param.hint;
      button.addEventListener("click", () => {
        param.action?.();
        if (param.done) this.flash(param.done, "ok");
        this.capture(param.label);
        this.sync();
      });
      row.append(button);
      this.rows.push({ param, row, refresh: () => undefined });
      return row;
    }

    const label = tag("span", "insp-label");
    label.textContent = param.label;
    label.title = param.hint ?? `${param.label}（双击重置为默认）`;
    label.addEventListener("dblclick", () => this.resetParam(param));
    row.append(label);

    const field = tag("div", "insp-field");
    if (param.kind === "slider") {
      const decimals = decimalsOf(param.step);
      const range = tag("input", "insp-range");
      range.type = "range";
      const min = param.min ?? 0;
      const max = param.max ?? 1;
      range.min = String(min);
      range.max = String(max);
      range.step = String(param.step ?? 0.01);
      range.setAttribute("aria-label", param.label);

      const number = tag("input", "insp-num");
      number.type = "text";
      number.inputMode = "decimal";
      number.spellcheck = false;
      number.setAttribute("aria-label", `${param.label} 数值`);

      const paint = () => {
        const value = Number(range.value);
        const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
        range.style.setProperty("--fill", `${pct.toFixed(2)}%`);
      };

      const commitNumber = () => {
        const parsed = Number.parseFloat(number.value.replace(/[^0-9.eE+-]/g, ""));
        const fallback = Number(param.get?.() ?? min);
        const value = clamp(Number.isFinite(parsed) ? parsed : fallback, min, max);
        const stepped = param.step ? Math.round(value / param.step) * param.step : value;
        const final = clamp(Number(stepped.toFixed(decimals)), min, max);
        param.set?.(final);
        param.onChange?.(final);
        number.value = formatValue(final, decimals);
        range.value = String(final);
        paint();
        this.capture(`调整 ${param.label}`);
        this.sync();
      };

      range.addEventListener("input", () => {
        const value = Number(range.value);
        number.value = formatValue(value, decimals);
        paint();
        param.set?.(value);
        param.onChange?.(value);
        this.refreshStatus();
      });
      range.addEventListener("change", () => {
        param.set?.(Number(range.value));
        param.onChange?.(Number(range.value));
        param.onCommit?.();
        this.capture(`调整 ${param.label}`);
        this.sync();
      });
      number.addEventListener("change", commitNumber);
      number.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          number.blur();
          return;
        }
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const base = Number.parseFloat(number.value) || 0;
        const step = (param.step ?? 1) * (event.shiftKey ? 10 : 1);
        const next = clamp(base + (event.key === "ArrowUp" ? step : -step), min, max);
        number.value = formatValue(Number(next.toFixed(decimals)), decimals);
        commitNumber();
      });

      field.append(range, number);
      row.append(field);

      const refresh = () => {
        const value = Number(param.get?.() ?? min);
        range.value = String(value);
        number.value = formatValue(value, decimals);
        paint();
      };
      this.rows.push({ param, row, refresh });
      return row;
    }

    if (param.kind === "toggle") {
      field.classList.add("insp-field--toggle");
      const check = tag("input", "insp-check");
      check.type = "checkbox";
      check.setAttribute("aria-label", param.label);
      check.addEventListener("change", () => {
        const value = check.checked;
        param.set?.(value);
        param.onChange?.(value);
        this.capture(`${param.label} ${value ? "开启" : "关闭"}`);
        this.sync();
      });
      field.append(check);
      row.append(field);
      this.rows.push({
        param,
        row,
        refresh: () => {
          check.checked = Boolean(param.get?.());
        },
      });
      return row;
    }

    if (param.kind === "color") {
      field.classList.add("insp-field--color");
      const swatch = tag("input", "insp-swatch");
      swatch.type = "color";
      swatch.setAttribute("aria-label", param.label);
      const hex = tag("input", "insp-hex");
      hex.type = "text";
      hex.spellcheck = false;
      hex.maxLength = 7;
      hex.setAttribute("aria-label", `${param.label} 色值`);

      swatch.addEventListener("input", () => {
        param.set?.(swatch.value);
        param.onChange?.(swatch.value);
        hex.value = swatch.value.toUpperCase();
        this.refreshStatus();
      });
      swatch.addEventListener("change", () => {
        param.set?.(swatch.value);
        this.capture(`调整 ${param.label}`);
        this.sync();
      });
      hex.addEventListener("change", () => {
        const value = hex.value.trim();
        if (!/^#?[0-9a-f]{6}$/i.test(value)) {
          this.sync();
          this.flash(`${param.label}：色值需为 #RRGGBB`, "warn");
          return;
        }
        const next = (value.startsWith("#") ? value : `#${value}`).toLowerCase();
        param.set?.(next);
        param.onChange?.(next);
        this.capture(`调整 ${param.label}`);
        this.sync();
      });
      hex.addEventListener("keydown", (event) => {
        if (event.key === "Enter") hex.blur();
      });

      field.append(swatch, hex);
      row.append(field);
      this.rows.push({
        param,
        row,
        refresh: () => {
          const current = String(param.get?.() ?? "#000000").toLowerCase();
          swatch.value = /^#[0-9a-f]{6}$/.test(current) ? current : "#000000";
          hex.value = current.toUpperCase();
        },
      });
      return row;
    }

    // select
    const select = tag("select", "insp-select");
    select.setAttribute("aria-label", param.label);
    for (const option of param.options ?? []) {
      const node = document.createElement("option");
      node.value = String(option.value);
      node.textContent = option.label;
      select.append(node);
    }
    select.addEventListener("change", () => {
      const chosen = (param.options ?? [])[select.selectedIndex];
      if (!chosen) return;
      param.set?.(chosen.value);
      param.onChange?.(chosen.value);
      this.capture(`${param.label} → ${chosen.label}`);
      this.sync();
    });
    field.append(select);
    row.append(field);
    this.rows.push({
      param,
      row,
      refresh: () => {
        const current = String(param.get?.() ?? "");
        const options = param.options ?? [];
        const index = options.findIndex((option) => String(option.value) === current);
        select.selectedIndex = index < 0 ? 0 : index;
      },
    });
    return row;
  }

  private buildAction(cls: string, label: string, hint: string): HTMLButtonElement {
    const button = tag("button", cls);
    button.type = "button";
    button.textContent = label;
    button.title = hint;
    return button;
  }

  // ------------------------------------------------------------------ status

  private get defaults(): Snapshot {
    return this.saved ?? this.factory;
  }

  /** What the footer calls the baseline, so the wording matches where it lives. */
  private get defaultsLabel(): string {
    // A page that writes the defaults itself keeps them in the project, so a
    // saved set and the shipped set are the same thing: the project default.
    if (this.opts.saveDefaults) return "工程默认";
    if (this.saved) return "自定义默认";
    return this.opts.factory ? "工程默认" : "出厂默认";
  }

  private refreshStatus(): void {
    const defaults = this.defaults;
    let dirty = 0;
    for (const handle of this.rows) {
      const { param, row } = handle;
      if (param.kind === "action") continue;
      row.style.display = param.visible && !param.visible() ? "none" : "";
      const tracked =
        param.track === undefined
          ? true
          : typeof param.track === "function"
            ? param.track()
            : param.track;
      if (!tracked) {
        row.classList.remove("is-dirty");
        continue;
      }
      const base = defaults[param.key];
      const value = param.get?.();
      const isDirty = base !== undefined && !equal(value, base);
      row.classList.toggle("is-dirty", isDirty);
      if (isDirty) dirty++;
    }
    this.dirtyCount = dirty;

    // Buttons mirror the state: "save"/"restore" only exist while the state
    // differs from the defaults, undo/redo only while there is a step to take.
    this.btnSave.disabled = dirty === 0;
    this.btnRestore.disabled = dirty === 0;
    this.btnUndo.disabled = this.cursor <= 0;
    this.btnRedo.disabled = this.cursor >= this.history.length - 1;

    this.updateIdleMessage();
  }

  private updateIdleMessage(): void {
    if (performance.now() < this.holdUntil) return;
    const base = this.defaultsLabel;
    const text =
      this.dirtyCount > 0
        ? `默认：${base} · 已修改 ${this.dirtyCount} 项`
        : `默认：${base} · 参数与默认一致`;
    this.setMessage(text, "idle");
  }

  private setMessage(text: string, kind: MessageKind): void {
    // Called from the 10 Hz clock refresh, so avoid touching the DOM when the
    // line has not changed.
    if (this.msgTextEl.textContent !== text) this.msgTextEl.textContent = text;
    this.msgEl.classList.remove("is-ok", "is-warn", "is-info");
    if (kind !== "idle") this.msgEl.classList.add(`is-${kind}`);
  }

  private flash(text: string, kind: MessageKind): void {
    this.setMessage(text, kind);
    this.holdUntil = performance.now() + FEEDBACK_HOLD_MS;
    this.msgEl.classList.remove("is-flash");
    void this.msgEl.offsetWidth; // restart the keyframes
    this.msgEl.classList.add("is-flash");
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.holdUntil = 0;
      this.updateIdleMessage();
    }, FEEDBACK_HOLD_MS);
  }

  // ----------------------------------------------------------------- history

  private apply(state: Snapshot): void {
    this.opts.write(clone(state));
    this.sync();
  }

  private undo(): void {
    if (this.cursor <= 0) return;
    const label = this.history[this.cursor].label;
    this.cursor--;
    this.apply(this.history[this.cursor].state);
    this.flash(`已撤回 · ${label}`, "warn");
  }

  private redo(): void {
    if (this.cursor >= this.history.length - 1) return;
    this.cursor++;
    this.apply(this.history[this.cursor].state);
    this.flash(`已还原 · ${this.history[this.cursor].label}`, "warn");
  }

  private resetParam(param: InspectorParam): void {
    const base = this.defaults[param.key];
    if (base === undefined || !param.set) return;
    param.set(clone(base) as ParamValue);
    param.onChange?.(base as ParamValue);
    this.capture(`重置 ${param.label}`);
    this.sync();
    this.flash(`${param.label} 已重置为默认`, "info");
  }

  // ---------------------------------------------------------------- defaults

  private loadSaved(): Snapshot | null {
    try {
      const raw = window.localStorage.getItem(this.storeKey);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      return this.merge(this.factory, parsed as Snapshot);
    } catch {
      return null;
    }
  }

  /** Keep the current schema: unknown/removed keys fall back to the factory. */
  private merge(base: Snapshot, incoming: Snapshot): Snapshot {
    const out: Snapshot = {};
    for (const key of Object.keys(base)) {
      out[key] = key in incoming ? incoming[key] : base[key];
    }
    return out;
  }

  private async saveDefault(): Promise<void> {
    const state = clone(this.opts.read());

    // A page that persists defaults itself (a source file via the dev server,
    // say) owns the write; otherwise the panel keeps a browser copy.
    if (this.opts.saveDefaults) {
      const result = await this.opts.saveDefaults(state);
      if (!result.ok) {
        this.flash(result.message, "warn");
        return;
      }
      this.saved = state;
      this.sync();
      this.flash(result.message, "ok");
      return;
    }

    try {
      window.localStorage.setItem(this.storeKey, JSON.stringify(state));
    } catch {
      this.flash("无法写入本地存储，默认值仅在本次会话生效", "warn");
      return;
    }
    this.saved = state;
    this.sync();
    const time = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    this.flash(`已保存当前参数为默认 · ${time}`, "ok");
  }

  private restoreDefault(): void {
    const target = clone(this.defaults);
    this.apply(target);
    this.capture("还原为默认");
    this.flash(`已还原为 ${this.defaultsLabel}`, "ok");
  }

  // ------------------------------------------------------------------ layout

  private setCollapsed(collapsed: boolean): void {
    document.body.classList.toggle("insp-collapsed", collapsed);
    this.collapseBtn.setAttribute("aria-expanded", String(!collapsed));
  }

  private onKeydown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement | null;
    const typing =
      !!target &&
      (target.tagName === "INPUT" ||
        target.tagName === "SELECT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);

    const accel = event.ctrlKey || event.metaKey;
    if (accel && (event.key === "z" || event.key === "Z")) {
      if (typing) return;
      event.preventDefault();
      if (event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (accel && (event.key === "y" || event.key === "Y")) {
      if (typing) return;
      event.preventDefault();
      this.redo();
      return;
    }
    if (!accel && !typing && (event.key === "h" || event.key === "H")) {
      this.setCollapsed(!document.body.classList.contains("insp-collapsed"));
    }
  };
}
