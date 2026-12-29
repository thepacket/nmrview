import type { NiiVue } from "@niivue/niivue";
import type { PaneView } from "./collection-session";

export type ViewMode = "fit" | "manual";
export function inferViewMode(view: Pick<PaneView, "pan" | "mode">): ViewMode {
  return (
    view.mode ??
    (view.pan.some((v, i) => Math.abs(v - (i === 3 ? 1 : 0)) > 1e-6)
      ? "manual"
      : "fit")
  );
}
export function zoomForScale(
  zoom: number,
  actual: number,
  desired: number,
): number {
  if (![zoom, actual, desired].every((v) => Number.isFinite(v) && v > 0))
    return zoom;
  return Math.max(0.01, Math.min(100, (zoom * desired) / actual));
}

type Point = [number, number, number];
/** Cursor as a fraction of the base volume's voxel grid. NiiVue's own fraction
 * spans the bounding box of every layer, so it is not a slice position. */
export function getCursor(n: NiiVue): Point {
  const vox = n.mm2vox(n.getCrosshairPos()),
    dims = n.volumes[0]?.dimsRAS;
  return vox && dims
    ? (vox.map((v, i) => (v + 0.5) / dims[i + 1]) as Point)
    : [0.5, 0.5, 0.5];
}
/** Move the cursor without emitting locationChange. */
export function setCursor(n: NiiVue, frac: number[]) {
  const dims = n.volumes[0]?.dimsRAS;
  n.model.scene.crosshairPos = dims
    ? n.vox2frac(frac.map((v, i) => v * dims[i + 1] - 0.5) as Point)
    : [0.5, 0.5, 0.5];
  n.drawScene();
}

/** Shared adapter for main and comparison views. No image bytes live in this state.
 * NiiVue owns physical pan coordinates; this adapter preserves CSS pixels/mm on resize.
 * Fit is explicit: cursor navigation and contrast changes never switch it to Manual.
 */
export class ScanViewController {
  mode: ViewMode = "fit";
  private scale: number | undefined;
  private lastPan: number[] = [0, 0, 0, 1];
  private applying = false;
  private disposed = false;
  private raf = 0;
  private tool: { mode: number; pen: boolean } | undefined;
  private pointers = new Set<number>();
  private canvas: HTMLCanvasElement;
  private n: NiiVue;
  private changed: (view: PaneView) => void;

  constructor(n: NiiVue, changed: (view: PaneView) => void) {
    this.n = n;
    this.changed = changed;
    this.canvas = n.canvas!;
    n.addEventListener("canvasResize", this.resize);
    this.canvas.addEventListener("pointerdown", this.applyModifier, true);
    this.canvas.addEventListener("pointerdown", this.pointerDown);
    window.addEventListener("pointerup", this.pointerUp);
    window.addEventListener("pointercancel", this.pointerUp);
    this.canvas.addEventListener("wheel", this.queueCapture, { passive: true });
    this.canvas.addEventListener("keyup", this.queueCapture);
  }
  get interacting() {
    return this.pointers.size > 0;
  }
  private resize = () => this.preserveScale(() => {});
  /** NiiVue maps neither modifiers nor the middle button: Shift and middle pan,
   * Ctrl measures. Runs before NiiVue reads the press; pointerDown runs after
   * and puts the tool back. */
  private applyModifier = (e: PointerEvent) => {
    const pan = e.button === 1 || (e.button === 0 && e.shiftKey);
    if (!pan && !(e.button === 0 && e.ctrlKey)) return;
    const { draw } = this.n.model;
    this.tool = { mode: this.n.primaryDragMode, pen: draw.isEnabled };
    this.n.primaryDragMode = pan ? 3 : 2;
    draw.isEnabled = false;
    // NiiVue ignores presses with Shift held.
    Object.defineProperty(e, "shiftKey", { value: false });
    Object.defineProperty(e, "button", { value: 0 });
  };
  private pointerDown = (e: PointerEvent) => {
    if (this.tool) {
      this.n.primaryDragMode = this.tool.mode;
      this.n.model.draw.isEnabled = this.tool.pen;
    }
    this.tool = undefined;
    this.pointers.add(e.pointerId);
    // Keep a drag in its originating canvas even when it crosses another pane.
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* detached canvas */
    }
  };
  private pointerUp = (e: PointerEvent) => {
    if (!this.pointers.delete(e.pointerId)) return;
    this.queueCapture();
  };
  private queueCapture = () => {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => {
      if (!this.disposed) this.capture();
    });
  };
  private pixelsPerMM(): number | undefined {
    // Tiles are laid out when a frame is drawn; draw a pending one now.
    if (this.n.framePending && !this.n.view?.render()) return undefined;
    const tile = this.n.getScreenTiles().find((s) => s.axCorSag < 3);
    if (!tile?.leftTopWidthHeight || !tile.screen) return undefined;
    const { mnMM, mxMM } = tile.screen;
    const dpr = this.canvas.width / this.canvas.getBoundingClientRect().width;
    const value =
      (tile.leftTopWidthHeight[2] * this.n.pan2Dxyzmm[3]) /
      (mxMM[0] - mnMM[0]) /
      dpr;
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  private preserveScale(action: () => void) {
    if (this.disposed || this.applying) {
      action();
      return;
    }
    // Ignore hidden/zero-sized workspaces; their last valid physical scale survives.
    const bounds = this.canvas.parentElement?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return;
    this.applying = true;
    try {
      const target = this.scale;
      if (this.mode === "fit") this.n.pan2Dxyzmm = [0, 0, 0, 1];
      action();
      const actual = this.pixelsPerMM();
      if (this.mode === "manual" && target && actual) {
        const pan = [...this.n.pan2Dxyzmm] as PaneView["pan"];
        pan[3] = zoomForScale(pan[3], actual, target);
        this.n.pan2Dxyzmm = pan;
      }
      this.capture(false);
    } finally {
      this.applying = false;
    }
  }
  setLayout(layout: number) {
    this.preserveScale(() => {
      this.n.sliceType = layout;
    });
  }
  fit() {
    this.mode = "fit";
    this.n.pan2Dxyzmm = [0, 0, 0, 1];
    this.n.scaleMultiplier = 1;
    this.capture(false);
  }
  setZoom(zoom: number) {
    if (!Number.isFinite(zoom) || zoom <= 0) return;
    this.mode = "manual";
    const pan = [...this.n.pan2Dxyzmm] as PaneView["pan"];
    pan[3] = zoom;
    this.n.pan2Dxyzmm = pan;
    this.n.scaleMultiplier = zoom;
    this.capture(false);
  }
  capture(detectGesture = true): PaneView | undefined {
    if (this.disposed) return;
    const image = this.n.volumes[0];
    if (!image) return;
    const pan = [...this.n.pan2Dxyzmm] as PaneView["pan"];
    if (
      detectGesture &&
      !this.applying &&
      pan.some((v, i) => Math.abs(v - this.lastPan[i]) > 1e-6)
    )
      this.mode = "manual";
    this.lastPan = [...pan];
    this.scale = this.pixelsPerMM() ?? this.scale;
    const view: PaneView = {
      mode: this.mode,
      pixelsPerMM: this.scale,
      contrast: [image.calMin, image.calMax],
      cursor: getCursor(this.n).map((v) =>
        Math.max(0, Math.min(1, v)),
      ) as PaneView["cursor"],
      pan,
      frame: image.frame4D || 0,
    };
    this.changed(view);
    return view;
  }
  async restore(view: PaneView) {
    const image = this.n.volumes[0];
    if (!image) return;
    this.applying = true;
    try {
      this.mode = inferViewMode(view);
      setCursor(this.n, view.cursor);
      this.n.pan2Dxyzmm = this.mode === "fit" ? [0, 0, 0, 1] : [...view.pan];
      await this.n.setVolume(0, {
        calMin: view.contrast[0],
        calMax: view.contrast[1],
      });
      await this.n.setFrame4D(image.id, view.frame);
      if (this.disposed) return;
      const actual = this.pixelsPerMM();
      if (this.mode === "manual" && view.pixelsPerMM && actual) {
        const pan = [...this.n.pan2Dxyzmm] as PaneView["pan"];
        pan[3] = zoomForScale(pan[3], actual, view.pixelsPerMM);
        this.n.pan2Dxyzmm = pan;
      }
      this.capture(false);
    } finally {
      this.applying = false;
    }
  }
  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.n.removeEventListener("canvasResize", this.resize);
    this.canvas.removeEventListener("pointerdown", this.applyModifier, true);
    this.canvas.removeEventListener("pointerdown", this.pointerDown);
    window.removeEventListener("pointerup", this.pointerUp);
    window.removeEventListener("pointercancel", this.pointerUp);
    this.canvas.removeEventListener("wheel", this.queueCapture);
    this.canvas.removeEventListener("keyup", this.queueCapture);
  }
}
