import {
  ANNOTATION_SCHEMA_VERSION,
  MAX_PAGE_TITLE_LENGTH,
  MIN_CROP_PX,
  MIN_REDACT_PX,
} from '@snapping-turtle/shared/constants';
import {
  annotationSizes,
  effectiveWidth,
  renderOrder,
  type AnnotationDocument,
  type AnnotationSizes,
  type CropRect,
  type Shape,
} from '@snapping-turtle/shared/annotations';
import { RETENTION_CHOICES_DAYS } from '@snapping-turtle/shared/api';
import { Canvas, FabricImage, IText, type FabricObject, type TPointerEventInfo } from 'fabric';
import {
  ApiError,
  annotations as annotationsApi,
  describeError,
  patchCapture,
  rotateLink,
} from '../api.js';
import { setLinkTargets } from '../copy.js';
import { copyText, el, flash } from '../dom.js';
import { CropFrame, CropShade } from './crop.js';
import { cropGeom, editorViewport, isWholeImage, newShapeId, normalizeCrop } from './model.js';
import {
  AnnoArrow,
  AnnoRect,
  AnnoRedact,
  makeText,
  normalizeScaling,
  objectFromShape,
  setShapeId,
  shapeOf,
} from './shapes.js';

export interface EditorOptions {
  viewId: string;
  width: number;
  height: number;
  /** Same-origin, owner-only path of the untouched original (§7, E4) — never the flat render. */
  originalUrl: string;
  csrfToken: string;
  doc: AnnotationDocument;
  createdAt: string;
  /** ISO timestamp or '' for indefinite. */
  retentionUntil: string;
  retentionMaxDays: number;
  /** The stored title ('' = none) and what the page shows in its place (E13). */
  title: string;
  titleFallback: string;
}

type Tool = 'select' | 'rect' | 'arrow' | 'text' | 'redact' | 'crop';
type SaveState = 'saved' | 'pending' | 'saving' | 'error' | 'gone';

const AUTOSAVE_DEBOUNCE_MS = 800;
const RETRY_MS = 5000;
const DAY_MS = 86_400_000;

/**
 * The owner's annotation editor (§9): Fabric canvas at native image pixels
 * scaled to fit, rect/arrow/text tools, in-memory undo/redo, debounced
 * autosave with revision-conflict reload, and the owner tooling (retention,
 * delete). All persistence goes through our own JSON — never Fabric's.
 *
 * Crop (E4, E6): the crop is a viewport stored in the document, and the
 * editor has two views of it (§9). In **crop mode** the canvas shows the
 * whole original with everything outside the crop dimmed (`CropShade`) and
 * an adjustable frame (`CropFrame`) — the "add back what I cropped out"
 * view, where every shape is visible and editable wherever it lies. In
 * **normal mode** with an accepted crop the canvas collapses to the crop:
 * the element is crop-sized and Fabric's viewport transform pans to the
 * crop rect (`editorViewport`), so the owner edits exactly what viewers get.
 * Both are pure view state — shapes keep original-image coordinates and the
 * document never changes at a transition; only Apply and Clear commit (one
 * undo step, one autosave, like a shape). Drawing sizes follow the effective
 * width (§9) in both views, so nothing but the viewport changes between them.
 *
 * Rotate link (E12, §6/§7): the owner's remedy for a link that travelled.
 * The server mints a new view_id; this editor then re-targets itself —
 * `viewId` is mutable for exactly this reason — swaps the header's link
 * fields, rewrites the address bar and shows the new link once with a copy
 * button. Pending saves are flushed first so no autosave lands on the dead id.
 * Any other tab still open on the old URL learns of it the honest way: its
 * next save is a 404, which the editor reports as "link rotated or capture
 * deleted" and stops retrying (`gone`) — there is nothing to retry against.
 *
 * Redaction (E9, §7/§9): the Redact tool draws like the rectangle tool and
 * the result is an `AnnoRedact` — an ordinary shape in the document, so
 * delete, undo/redo, autosave, the `rev` conflict reload and both crop views
 * come for free. Two rules are the editor's to keep: every block sits under
 * every other shape (new blocks are inserted at the redaction layer and a
 * reload goes through `renderOrder()`, the same order the server draws), and
 * a block is opaque at rest — WYSIWYG — going translucent only while being
 * drawn, dragged or resized, then snapping opaque and to whole pixels.
 */
export class CaptureEditor {
  private canvas!: Canvas;
  private tool: Tool = 'select';
  private rev: number;
  private dirty = false;
  private saving = false;
  private saveTimer: number | undefined;
  private retryTimer: number | undefined;
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private drawing: { origin: { x: number; y: number }; obj: FabricObject } | null = null;
  /** The persisted crop viewport (E4), or null for the whole image. */
  private crop: CropRect | null;
  /** The adjustable frame while the crop tool is active; null otherwise. */
  private cropFrame: CropFrame | null = null;
  private readonly shade: CropShade;
  private readonly cropActions: HTMLElement;
  private readonly status = el('span', {
    className: 'save-state saved',
    text: 'Saved',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });
  private readonly toolButtons = new Map<Tool, HTMLButtonElement>();
  /** The capture's current view_id: replaced by a rotation (E12). */
  private viewId: string;
  /** Shown once after a rotation with the new page link and a copy button (E12). */
  private readonly rotated = el('div', {
    className: 'rotated-link',
    attrs: { hidden: '', role: 'status', 'aria-live': 'polite' },
  });
  /**
   * Drawing sizes for the *effective* width (§9 adaptive sizing, E4): the
   * crop's width when there is one, else the capture's. Recomputed when the
   * crop changes and shared by every object built since.
   */
  private sizes!: AnnotationSizes;

  constructor(
    private readonly root: HTMLElement,
    private readonly opts: EditorOptions,
  ) {
    this.rev = opts.doc.rev;
    this.viewId = opts.viewId;
    this.title = opts.title;
    this.crop = opts.doc.crop ?? null;
    this.refreshSizes();
    this.shade = new CropShade(opts, () => this.shownCrop());
    this.cropActions = el('span', { className: 'crop-actions' }, [
      el('button', {
        text: 'Apply crop',
        className: 'primary',
        attrs: { type: 'button' },
        on: { click: () => this.applyCrop() },
      }),
      el('button', {
        text: 'Clear crop',
        attrs: { type: 'button' },
        on: { click: () => this.clearCrop() },
      }),
      el('button', {
        text: 'Cancel crop',
        attrs: { type: 'button' },
        on: { click: () => this.setTool('select') },
      }),
    ]);
    this.cropActions.hidden = true;
  }

  private refreshSizes(): void {
    this.sizes = annotationSizes(effectiveWidth(this.opts, this.crop));
  }

  /** What the shade dims outside of: the frame being adjusted, else the persisted crop. */
  private shownCrop(): CropRect | null {
    if (this.cropFrame) return normalizeCrop(this.cropFrame.geom(), this.opts);
    return this.crop;
  }

  async mount(): Promise<void> {
    const canvasEl = el('canvas');
    const wrap = el('div', { className: 'canvas-wrap' }, [canvasEl]);
    this.root.replaceChildren(this.buildToolbar(), this.rename, this.rotated, wrap);

    this.canvas = new Canvas(canvasEl, {
      selection: false,
      preserveObjectStacking: true,
      uniformScaling: false,
    });
    this.fit();

    const img = await FabricImage.fromURL(this.opts.originalUrl);
    img.set({ selectable: false, evented: false });
    this.canvas.backgroundImage = img;

    this.loadDoc(this.opts.doc);
    this.undoStack = [this.snapshot()];

    this.canvas.on('mouse:down', (o) => this.onMouseDown(o));
    this.canvas.on('mouse:move', (o) => this.onMouseMove(o));
    this.canvas.on('mouse:up', () => this.onMouseUp());
    this.canvas.on('object:modified', (o) => {
      if (o.target instanceof CropFrame) {
        this.settleFrame(o.target);
        return; // the crop lands on Apply, not per gesture
      }
      if (o.target) normalizeScaling(o.target);
      this.commit();
    });
    this.canvas.on('object:moving', (o) => {
      if (o.target instanceof CropFrame) this.keepFrameInside(o.target);
      if (o.target instanceof AnnoRedact) o.target.setEditing(true);
    });
    this.canvas.on('object:scaling', (o) => {
      if (o.target instanceof AnnoRedact) o.target.setEditing(true);
    });
    document.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('resize', () => this.fit());
    window.addEventListener('pagehide', () => this.beacon());
    this.canvas.requestRenderAll();
  }

  // ---- layout ---------------------------------------------------------------

  /**
   * Size the canvas to what the current view shows and pan to it (E6): the
   * crop in normal mode, the whole original in crop mode or without a crop.
   * Fit-to-width at most 1:1; tall captures scroll vertically (§9). The
   * shade only has work in crop mode — collapsed, the canvas edge is the
   * crop edge — so it is hidden otherwise, which also spares tall captures
   * its full-canvas fill on every frame.
   */
  private fit(): void {
    const avail = this.root.clientWidth || this.root.parentElement?.clientWidth || 1024;
    const shown = this.tool === 'crop' ? null : this.crop;
    const view = editorViewport(shown, this.opts, avail);
    this.canvas.setDimensions({ width: view.width, height: view.height });
    this.canvas.setViewportTransform(view.vpt);
    this.shade.visible = this.tool === 'crop';
    this.canvas.requestRenderAll();
  }

  // ---- toolbar --------------------------------------------------------------

  private buildToolbar(): HTMLElement {
    const toolButton = (tool: Tool, label: string): HTMLButtonElement => {
      const b = el('button', {
        text: label,
        className: 'tool',
        attrs: { type: 'button', 'aria-pressed': String(tool === this.tool) },
        on: { click: () => this.setTool(tool) },
      });
      this.toolButtons.set(tool, b);
      return b;
    };
    return el('div', { className: 'editor-toolbar' }, [
      toolButton('select', 'Select'),
      toolButton('rect', 'Rectangle'),
      toolButton('arrow', 'Arrow'),
      toolButton('text', 'Text'),
      toolButton('redact', 'Redact'),
      toolButton('crop', 'Crop'),
      this.cropActions,
      el('span', { className: 'sep' }),
      el('button', {
        text: 'Delete shape',
        attrs: { type: 'button' },
        on: { click: () => this.deleteSelection() },
      }),
      el('button', { text: 'Undo', attrs: { type: 'button' }, on: { click: () => this.undo() } }),
      el('button', { text: 'Redo', attrs: { type: 'button' }, on: { click: () => this.redo() } }),
      this.status,
      el('span', { className: 'spacer' }),
      this.buildRetention(),
      el('button', {
        text: 'Rename',
        attrs: { type: 'button', title: "Change this capture's title" },
        on: { click: () => this.openRename() },
      }),
      el('button', {
        text: 'Rotate link',
        attrs: { type: 'button', title: "Replace this capture's link; the current one stops working" },
        on: { click: () => void this.rotateLink() },
      }),
      el('button', {
        text: 'Delete capture',
        className: 'danger',
        attrs: { type: 'button' },
        on: { click: () => void this.deleteCapture() },
      }),
    ]);
  }

  private setTool(tool: Tool): void {
    if (this.tool === 'crop' && tool !== 'crop') this.leaveCropMode();
    this.tool = tool;
    for (const [t, b] of this.toolButtons) b.setAttribute('aria-pressed', String(t === tool));
    const drawing = tool !== 'select';
    this.canvas.skipTargetFind = drawing;
    this.canvas.defaultCursor = drawing ? 'crosshair' : 'default';
    if (drawing) {
      this.canvas.discardActiveObject();
      this.canvas.requestRenderAll();
    }
    if (tool === 'crop') this.enterCropMode();
    // Entering crop mode expands to the whole original; leaving it collapses
    // back to the crop (if any). Pure viewport state, nothing committed.
    this.fit();
  }

  // ---- crop mode (E4) --------------------------------------------------------

  /**
   * Shapes stop answering the pointer, the crop actions appear, and — when a
   * crop exists — its frame is placed for adjustment; otherwise the next drag
   * draws one. Nothing is committed until Apply or Clear.
   */
  private enterCropMode(): void {
    for (const obj of this.canvas.getObjects()) if (obj !== this.shade) obj.evented = false;
    this.cropActions.hidden = false;
    if (this.crop) this.placeFrame(cropGeom(this.crop));
  }

  private leaveCropMode(): void {
    if (this.cropFrame) this.canvas.remove(this.cropFrame);
    this.cropFrame = null;
    for (const obj of this.canvas.getObjects()) if (obj !== this.shade) obj.evented = true;
    this.cropActions.hidden = true;
    this.canvas.requestRenderAll();
  }

  private placeFrame(geom: { left: number; top: number; width: number; height: number }): CropFrame {
    const frame = new CropFrame(geom);
    frame.on('scaling', () => this.canvas.requestRenderAll());
    this.cropFrame = frame;
    this.canvas.add(frame);
    this.canvas.skipTargetFind = false;
    this.canvas.defaultCursor = 'default';
    this.canvas.setActiveObject(frame);
    this.canvas.requestRenderAll();
    return frame;
  }

  /** Bake a finished gesture's scale into whole-pixel geometry inside the image. */
  private settleFrame(frame: CropFrame): void {
    const c = normalizeCrop(frame.geom(), this.opts);
    if (c) frame.set({ ...cropGeom(c), scaleX: 1, scaleY: 1 });
    frame.setCoords();
    this.canvas.requestRenderAll();
  }

  private keepFrameInside(frame: CropFrame): void {
    const g = frame.geom();
    frame.set({
      left: Math.min(Math.max(0, g.left), Math.max(0, this.opts.width - g.width)),
      top: Math.min(Math.max(0, g.top), Math.max(0, this.opts.height - g.height)),
    });
  }

  private applyCrop(): void {
    const next = this.cropFrame ? normalizeCrop(this.cropFrame.geom(), this.opts) : this.crop;
    this.setCrop(next && !isWholeImage(next, this.opts) ? next : null);
  }

  private clearCrop(): void {
    this.setCrop(null);
  }

  /** Commit a crop change: one undo step, one autosave, shapes rebuilt for the new effective width. */
  private setCrop(crop: CropRect | null): void {
    this.setTool('select');
    const shapes = this.shapes();
    this.loadDoc({ version: ANNOTATION_SCHEMA_VERSION, rev: this.rev, shapes, ...(crop ? { crop } : {}) });
    this.commit();
  }

  // ---- drawing --------------------------------------------------------------

  private onMouseDown(o: TPointerEventInfo): void {
    if (this.tool === 'select') return;
    const p = this.canvas.getScenePoint(o.e);
    if (this.tool === 'crop') {
      if (this.cropFrame) return; // Fabric drives the frame's own drag and handles
      const frame = this.placeFrame({ left: p.x, top: p.y, width: 1, height: 1 });
      this.canvas.skipTargetFind = true; // drawing it out: the frame must not catch the pointer yet
      this.drawing = { origin: { x: p.x, y: p.y }, obj: frame };
      return;
    }
    if (this.tool === 'text') {
      // New text starts at the width-derived default; from here on the shape's
      // fontSize is absolute and user resizes store absolute pixels (schema v1).
      const t = makeText('', { left: p.x, top: p.y, fontSize: this.sizes.defaultFontSize }, this.sizes);
      setShapeId(t, newShapeId());
      this.wireText(t);
      this.canvas.add(t);
      this.setTool('select');
      this.canvas.setActiveObject(t);
      t.enterEditing();
      return; // committed on editing:exited
    }
    let obj: FabricObject;
    if (this.tool === 'redact') {
      // Translucent while being drawn out, so the owner can see what the
      // block is landing on; opaque the moment the gesture ends (E9, §7).
      const block = new AnnoRedact({ left: p.x, top: p.y, width: 1, height: 1 });
      block.setEditing(true);
      obj = block;
    } else {
      obj =
        this.tool === 'rect'
          ? new AnnoRect({ left: p.x, top: p.y, width: 1, height: 1 }, this.sizes)
          : new AnnoArrow(p.x, p.y, p.x + 1, p.y + 1, this.sizes);
    }
    setShapeId(obj, newShapeId());
    this.addShape(obj);
    this.drawing = { origin: { x: p.x, y: p.y }, obj };
  }

  /**
   * Add a shape under the crop shade, which always stays on top (E4). A
   * redaction block goes in at the redaction layer — above the other blocks,
   * below every other shape — so the canvas stacking is the render order
   * (E9, §9): nothing is ever drawn under a block, a block never covers a shape.
   */
  private addShape(obj: FabricObject): void {
    if (obj instanceof AnnoRedact) {
      const layer = this.canvas.getObjects().filter((o) => o instanceof AnnoRedact).length;
      this.canvas.insertAt(layer, obj);
    } else {
      this.canvas.add(obj);
    }
    this.canvas.bringObjectToFront(this.shade);
    if (this.cropFrame) this.canvas.bringObjectToFront(this.cropFrame);
  }

  /** Every block is opaque and on whole pixels once no gesture is in progress (E9). */
  private settleRedactions(): void {
    for (const obj of this.canvas.getObjects()) {
      if (obj instanceof AnnoRedact && obj.opacity !== 1) obj.settle();
    }
  }

  private onMouseMove(o: TPointerEventInfo): void {
    if (!this.drawing) return;
    const p = this.canvas.getScenePoint(o.e);
    const { origin, obj } = this.drawing;
    if (obj instanceof AnnoArrow) {
      obj.setEndpoints(origin.x, origin.y, p.x, p.y);
    } else {
      obj.set({
        left: Math.min(origin.x, p.x),
        top: Math.min(origin.y, p.y),
        width: Math.max(1, Math.abs(p.x - origin.x)),
        height: Math.max(1, Math.abs(p.y - origin.y)),
      });
      obj.setCoords();
      obj.dirty = true;
    }
    this.canvas.requestRenderAll();
  }

  private onMouseUp(): void {
    // A dragged or resized block snaps opaque on release whether or not the
    // gesture changed anything (object:modified only fires when it did).
    this.settleRedactions();
    if (!this.drawing) return;
    const { obj } = this.drawing;
    this.drawing = null;
    if (obj instanceof CropFrame) {
      // A drag below the minimum crop is discarded; otherwise the frame settles
      // to whole pixels and its handles take over. Still crop mode either way.
      if (obj.width < MIN_CROP_PX || obj.height < MIN_CROP_PX) {
        this.canvas.remove(obj);
        this.cropFrame = null;
        this.canvas.requestRenderAll();
        return;
      }
      this.settleFrame(obj);
      this.canvas.skipTargetFind = false;
      this.canvas.defaultCursor = 'default';
      this.canvas.setActiveObject(obj);
      this.canvas.requestRenderAll();
      return;
    }
    if (obj instanceof AnnoRedact) obj.settle(); // whole pixels, then the minimum applies to those
    const tooSmall =
      obj instanceof AnnoArrow
        ? Math.hypot(obj.rx2 - obj.rx1, obj.ry2 - obj.ry1) < 4
        : obj instanceof AnnoRedact
          ? obj.width < MIN_REDACT_PX || obj.height < MIN_REDACT_PX
          : obj.width < 4 && obj.height < 4;
    this.setTool('select');
    if (tooSmall) {
      this.canvas.remove(obj);
      this.canvas.requestRenderAll();
      return;
    }
    this.canvas.setActiveObject(obj);
    this.commit();
  }

  private wireText(t: IText): void {
    t.on('changed', () => this.markDirty());
    t.on('editing:exited', () => {
      if ((t.text ?? '').trim() === '') this.canvas.remove(t);
      this.commit();
    });
  }

  private deleteSelection(): void {
    const active = this.canvas.getActiveObject();
    if (!active || active instanceof CropFrame) return;
    if (active instanceof IText && active.isEditing) return;
    this.canvas.remove(active);
    this.canvas.discardActiveObject();
    this.commit();
  }

  private onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    const active = this.canvas.getActiveObject();
    if (active instanceof IText && active.isEditing) return;
    if (this.tool === 'crop' && e.key === 'Escape') {
      e.preventDefault();
      this.setTool('select');
    } else if (this.tool === 'crop' && e.key === 'Enter') {
      e.preventDefault();
      this.applyCrop();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      this.deleteSelection();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
    }
  }

  // ---- document + undo ------------------------------------------------------

  private shapes(): Shape[] {
    const out: Shape[] = [];
    for (const obj of this.canvas.getObjects()) {
      const s = shapeOf(obj);
      if (s) out.push(s);
    }
    return out;
  }

  private document(): AnnotationDocument {
    const doc: AnnotationDocument = {
      version: ANNOTATION_SCHEMA_VERSION,
      rev: this.rev,
      shapes: this.shapes(),
    };
    if (this.crop) doc.crop = this.crop;
    return doc;
  }

  /** Undo/redo state: the shapes and the crop together (a crop change is one step). */
  private snapshot(): string {
    return JSON.stringify({ shapes: this.shapes(), crop: this.crop });
  }

  /**
   * Rebuild the canvas from a document: crop first (it sets the effective
   * width), then every shape with those sizes, then the shade on top, then
   * the viewport for the new crop (undo/redo cross the collapse the same way).
   */
  private loadDoc(doc: AnnotationDocument): void {
    this.canvas.remove(...this.canvas.getObjects());
    this.cropFrame = null;
    this.crop = doc.crop ?? null;
    this.refreshSizes();
    // Blocks first, then everything else (E9): the canvas stacking is the
    // render order, the same `renderOrder()` the flat renderer applies.
    for (const s of renderOrder(doc.shapes)) {
      const obj = objectFromShape(s, this.sizes);
      if (obj instanceof IText) this.wireText(obj);
      this.canvas.add(obj);
    }
    this.canvas.add(this.shade);
    this.canvas.discardActiveObject();
    this.fit(); // the view follows the crop: collapse, expand, or the whole image
  }

  private loadSnapshot(json: string): void {
    const { shapes, crop } = JSON.parse(json) as { shapes: Shape[]; crop: CropRect | null };
    this.loadDoc({ version: ANNOTATION_SCHEMA_VERSION, rev: this.rev, shapes, ...(crop ? { crop } : {}) });
  }

  /** One user-visible change is complete: record it and schedule a save. */
  private commit(): void {
    const snap = this.snapshot();
    if (snap !== this.undoStack[this.undoStack.length - 1]) {
      this.undoStack.push(snap);
      this.redoStack = [];
    }
    this.markDirty();
  }

  private undo(): void {
    if (this.undoStack.length < 2) return;
    if (this.tool === 'crop') this.setTool('select');
    this.redoStack.push(this.undoStack.pop()!);
    this.loadSnapshot(this.undoStack[this.undoStack.length - 1]!);
    this.markDirty();
  }

  private redo(): void {
    const snap = this.redoStack.pop();
    if (snap === undefined) return;
    if (this.tool === 'crop') this.setTool('select');
    this.undoStack.push(snap);
    this.loadSnapshot(snap);
    this.markDirty();
  }

  // ---- autosave (§9) --------------------------------------------------------

  private setStatus(state: SaveState, text: string): void {
    this.status.className = `save-state ${state}`;
    this.status.textContent = text;
  }

  private markDirty(): void {
    this.dirty = true;
    this.setStatus('pending', 'Unsaved changes');
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.save(), AUTOSAVE_DEBOUNCE_MS);
  }

  private async save(): Promise<void> {
    if (this.saving || this.gone) return; // the running save reschedules if still dirty
    window.clearTimeout(this.retryTimer);
    this.saving = true;
    this.dirty = false;
    this.setStatus('saving', 'Saving…');
    try {
      const res = await annotationsApi.put(this.viewId, this.document(), this.opts.csrfToken);
      this.rev = res.rev;
      if (!this.dirty) this.setStatus('saved', 'Saved');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Another of the owner's tabs saved first: last writer wins, so this
        // tab reloads the server document and the local edits are dropped (§9).
        await this.reloadFromServer();
      } else if (err instanceof ApiError && err.status === 404) {
        // The id this tab holds no longer names a live capture: the link was
        // rotated from another tab, or the capture was deleted (E12). Nothing
        // to retry against — say so, keep the canvas, stop saving.
        this.markGone();
      } else {
        this.dirty = true;
        this.setStatus('error', 'Save failed — retrying');
        this.retryTimer = window.setTimeout(() => void this.save(), RETRY_MS);
      }
    } finally {
      this.saving = false;
      if (this.dirty) {
        window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => void this.save(), AUTOSAVE_DEBOUNCE_MS);
      }
    }
  }

  /** No live capture behind this tab's id any more (E12): saves stop, the canvas stays. */
  private gone = false;
  private markGone(): void {
    this.gone = true;
    this.dirty = false;
    window.clearTimeout(this.saveTimer);
    window.clearTimeout(this.retryTimer);
    this.setStatus(
      'gone',
      'Not saved — this link was rotated or the capture was deleted. Reopen the current link.',
    );
  }

  /** Wait for autosave to settle (used before a rotation so no save lands on the old id). */
  private async flushSaves(): Promise<void> {
    window.clearTimeout(this.saveTimer);
    window.clearTimeout(this.retryTimer);
    for (let i = 0; i < 50 && this.saving; i++) await new Promise((r) => window.setTimeout(r, 100));
    if (this.dirty && !this.gone) await this.save();
  }

  private async reloadFromServer(): Promise<void> {
    if (this.tool === 'crop') this.setTool('select'); // an in-progress crop is a local edit: dropped too
    try {
      const doc = await annotationsApi.get(this.viewId);
      this.rev = doc.rev;
      this.loadDoc(doc);
      this.undoStack = [this.snapshot()];
      this.redoStack = [];
      this.dirty = false;
      this.setStatus('saved', 'Updated elsewhere — reloaded');
    } catch {
      this.setStatus('error', 'Save conflict — reload the page');
    }
  }

  /** Best-effort save on unload; the CSRF token rides in the body (§9). */
  private beacon(): void {
    if (!this.dirty) return;
    navigator.sendBeacon(
      `/api/v1/captures/${this.viewId}/annotations`,
      JSON.stringify({ csrfToken: this.opts.csrfToken, document: this.document() }),
    );
  }

  // ---- owner tooling (§7, §13) ----------------------------------------------

  private buildRetention(): HTMLElement {
    const created = Date.parse(this.opts.createdAt);
    const currentDays = this.opts.retentionUntil
      ? Math.round((Date.parse(this.opts.retentionUntil) - created) / DAY_MS)
      : null;
    const select = el('select', { attrs: { 'aria-label': 'Keep capture for' } });
    if (currentDays === null) {
      select.append(el('option', { text: 'Indefinite', attrs: { value: '', disabled: '' } }));
    } else if (!(RETENTION_CHOICES_DAYS as readonly number[]).includes(currentDays)) {
      select.append(el('option', { text: `${currentDays} days`, attrs: { value: '' } }));
    }
    for (const d of RETENTION_CHOICES_DAYS) {
      if (d > this.opts.retentionMaxDays) continue;
      select.append(el('option', { text: `${d} days`, attrs: { value: String(d) } }));
    }
    const want = currentDays === null ? '' : String(currentDays);
    select.value = [...select.options].some((o) => o.value === want) ? want : '';
    if (select.value === '' && select.options[0]) select.selectedIndex = 0;
    select.addEventListener('change', () => {
      const days = Number(select.value);
      if (Number.isInteger(days) && days > 0) void this.changeRetention(days);
    });
    return el('label', { className: 'retention' }, ['Keep for ', select]);
  }

  private async changeRetention(days: number): Promise<void> {
    try {
      const res = await patchCapture(this.viewId, { retentionDays: days }, this.opts.csrfToken);
      const until = res?.retentionUntil ? new Date(res.retentionUntil).toLocaleDateString() : '';
      this.setStatus('saved', until ? `Expires ${until}` : 'Retention updated');
    } catch (err) {
      this.setStatus('error', describeError(err));
    }
  }

  // ---- rename (E13) -----------------------------------------------------------

  /** The stored title; '' means the page shows `titleFallback` instead. */
  private title = '';
  private readonly renameInput = el('input', {
    attrs: {
      type: 'text',
      name: 'title',
      'aria-label': 'Capture title',
      autocomplete: 'off',
      // UTF-16 units, so never looser than the server's code-point cap.
      maxlength: String(MAX_PAGE_TITLE_LENGTH),
    },
  });
  private readonly renameSave = el('button', { text: 'Save title', attrs: { type: 'submit' } });
  private readonly rename = this.buildRename();

  private buildRename(): HTMLFormElement {
    const form = el(
      'form',
      {
        className: 'rename-title',
        on: {
          submit: (e) => {
            e.preventDefault();
            void this.saveTitle();
          },
          keydown: (e) => {
            if (e.key === 'Escape') this.closeRename();
          },
        },
      },
      [
        this.renameInput,
        this.renameSave,
        el('button', {
          text: 'Cancel',
          attrs: { type: 'button' },
          on: { click: () => this.closeRename() },
        }),
      ],
    );
    form.hidden = true;
    return form;
  }

  private openRename(): void {
    this.renameInput.value = this.title;
    this.renameInput.placeholder = this.opts.titleFallback;
    this.rename.hidden = false;
    this.renameInput.focus();
    this.renameInput.select();
  }

  private closeRename(): void {
    this.rename.hidden = true;
  }

  /**
   * Rename the capture (E13): the server cleans and stores the title and
   * answers with what it kept, which is what the page then shows — in the
   * header, the tab and the image's alt text, all through textContent or
   * plain properties (rule 5). Link previews already fetched elsewhere keep
   * the old title; that cache is not ours to expire.
   */
  private async saveTitle(): Promise<void> {
    if (this.renameSave.disabled) return;
    this.renameSave.disabled = true;
    try {
      const res = await patchCapture(
        this.viewId,
        { title: this.renameInput.value },
        this.opts.csrfToken,
      );
      this.title = res?.title ?? '';
      showTitle(this.title || this.opts.titleFallback);
      this.closeRename();
      this.setStatus('saved', 'Title updated');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) this.markGone();
      else this.setStatus('error', describeError(err));
    } finally {
      this.renameSave.disabled = false;
    }
  }

  /**
   * Rotate the link (E12): confirm in plain words, flush pending saves so
   * nothing lands on the id about to die, then re-target this editor at the
   * new id and surface the new page link once with a copy button.
   */
  private async rotateLink(): Promise<void> {
    const sure = window.confirm(
      "Rotate this capture's link?\n\n" +
        'Everyone with the current link loses access — including anywhere you have already posted it. ' +
        'The capture itself, its annotations, crop and retention are kept, and you get a new link.',
    );
    if (!sure) return;
    try {
      await this.flushSaves();
      if (this.gone) return;
      const res = await rotateLink(this.viewId, this.opts.csrfToken);
      this.viewId = res.pageUrl.slice(res.pageUrl.lastIndexOf('/') + 1);
      setLinkTargets(res);
      window.history.replaceState(null, '', res.pageUrl);
      this.showRotated(res.pageUrl);
      this.setStatus('saved', 'Link rotated — the old link no longer works');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) this.markGone();
      else this.setStatus('error', describeError(err));
    }
  }

  private showRotated(pageUrl: string): void {
    const input = el('input', {
      attrs: { type: 'text', readonly: '', value: pageUrl, 'aria-label': 'New page link' },
    });
    const copy = el('button', {
      text: 'Copy new link',
      attrs: { type: 'button' },
      on: {
        click: () => {
          void copyText(pageUrl, input).then((ok) => flash(copy, ok ? 'Copied' : 'Select & copy'));
        },
      },
    });
    this.rotated.replaceChildren(
      el('strong', { text: 'New link. ' }),
      el('span', {
        text: 'The previous link now shows "Not found" to everyone who had it. ',
      }),
      input,
      copy,
    );
    this.rotated.hidden = false;
  }

  private async deleteCapture(): Promise<void> {
    const sure = window.confirm(
      'Delete this capture? The image is removed immediately and the link stops working.',
    );
    if (!sure) return;
    try {
      await patchCapture(this.viewId, { delete: true }, this.opts.csrfToken);
      window.location.replace('/');
    } catch (err) {
      this.setStatus('error', describeError(err));
    }
  }
}

/** Put a new title everywhere the server-rendered page carries the old one (E13). */
function showTitle(shown: string): void {
  const heading = document.querySelector('h1.title');
  if (heading) heading.textContent = shown;
  document.title = `${shown} · snapping-turtle`;
  for (const img of document.querySelectorAll<HTMLImageElement>('img.shot')) {
    img.alt = `Screenshot of ${shown}`;
  }
}
