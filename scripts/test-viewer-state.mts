import assert from "node:assert/strict";
import {
  ScanViewController,
  inferViewMode,
  setCursor,
  zoomForScale,
} from "../lib/viewer-state.ts";

const listeners = new Map<string, Function>();
Object.assign(globalThis, {
  window: { addEventListener() {}, removeEventListener() {} },
  cancelAnimationFrame() {},
  requestAnimationFrame: (f: Function) => {
    f();
    return 1;
  },
});
let width = 600,
  height = 400;
const canvas = {
  width,
  getBoundingClientRect: () => ({ width, height }),
  parentElement: { getBoundingClientRect: () => ({ width, height }) },
  addEventListener: (name: string, fn: Function, capture?: unknown) =>
    listeners.set(capture === true ? `${name}:capture` : name, fn),
  removeEventListener: (name: string, _: unknown, capture?: unknown) =>
    listeners.delete(capture === true ? `${name}:capture` : name),
  setPointerCapture() {},
};
const model = {
  draw: { isEnabled: true },
  scene: { crosshairPos: [0.5, 0.5, 0.5] },
};
// The scene box is twice the 100-voxel base grid, as with a larger overlay.
const n: any = Object.assign(new EventTarget(), {
  canvas,
  model,
  volumes: [
    {
      id: "image",
      calMin: 0,
      calMax: 100,
      frame4D: 0,
      nFrame4D: 3,
      dimsRAS: [3, 100, 100, 100],
    },
  ],
  pan2Dxyzmm: [0, 0, 0, 1],
  scaleMultiplier: 1,
  primaryDragMode: 8,
  getCrosshairPos: () => model.scene.crosshairPos.map((v) => v * 200),
  mm2vox: (mm: number[]) => mm.map((v) => v - 0.5),
  vox2frac: (vox: number[]) => vox.map((v) => (v + 0.5) / 200),
  drawScene() {},
  getScreenTiles: () => [
    {
      axCorSag: 0,
      leftTopWidthHeight: [0, 0, canvas.width, height * 2],
      screen: { mnMM: [0], mxMM: [200] },
    },
  ],
  async setVolume(_: number, update: object) {
    Object.assign(this.volumes[0], update);
  },
  async setFrame4D(_: string, frame: number) {
    this.volumes[0].frame4D = Math.min(frame, 2);
  },
});
const resize = () => {
  canvas.width = width * 2;
  n.dispatchEvent(new Event("canvasResize"));
};
resize();
let last: any;
const c = new ScanViewController(n, (view) => {
  last = view;
});
c.fit();
assert.equal(last.mode, "fit");
assert.equal(last.pixelsPerMM, 3);
width = 300;
resize();
assert.equal(last.pan[3], 1);
assert.equal(last.pixelsPerMM, 1.5);
c.setZoom(2);
assert.equal(last.mode, "manual");
assert.equal(last.pixelsPerMM, 3);
width = 600;
resize();
assert.equal(last.pan[3], 1);
assert.equal(last.mode, "manual");
assert.equal(last.pixelsPerMM, 3);
resize();
assert.equal(last.pan[3], 1, "Repeated resize must not accumulate zoom");
width = 0;
resize();
assert.equal(last.pixelsPerMM, 3, "Hidden views retain their last scale");
width = 400;
resize();
assert.equal(last.pan[3], 1.5);
const handoff = {
  ...last,
  cursor: [0.2, 0.4, 0.6],
  pan: [10, 20, 30, 1.5],
  contrast: [40, 300],
  frame: 99,
};
width = 800;
resize();
await c.restore(handoff);
assert.equal(last.pixelsPerMM, 3);
assert.equal(last.pan[3], 0.75);
assert.deepEqual(last.pan.slice(0, 3), [10, 20, 30]);
assert.deepEqual(last.cursor, [0.2, 0.4, 0.6]);
assert.equal(model.scene.crosshairPos[0], 0.1, "Cursor follows the base grid");
assert.deepEqual(last.contrast, [40, 300]);
assert.equal(last.frame, 2);
c.fit();
setCursor(n, [0.1, 0.2, 0.3]);
c.capture();
assert.equal(last.mode, "fit", "Cursor changes do not disable Fit");
n.pan2Dxyzmm = [1, 0, 0, 1];
c.capture();
assert.equal(last.mode, "manual", "Pointer panning disables Fit");
assert.equal(inferViewMode({ pan: [0, 0, 0, 1] }), "fit");
assert.equal(inferViewMode({ pan: [0, 0, 0, 2] }), "manual");
assert.equal(zoomForScale(2, 0, 3), 2);
const press = (type: string) =>
  listeners.get(type)!({ button: 0, shiftKey: true, pointerId: 1 });
press("pointerdown:capture");
assert.equal(n.primaryDragMode, 3, "Shift pans");
assert.equal(model.draw.isEnabled, false, "A pan does not paint labels");
press("pointerdown");
assert.equal(n.primaryDragMode, 8, "The tool returns after the press");
assert.equal(model.draw.isEnabled, true);
c.dispose();
last = undefined;
resize();
assert.equal(last, undefined);
assert.equal(listeners.size, 0);
console.log(
  "PASS: shared viewer fit/manual resizing, physical scale handoff, hidden views, frame bounds, old state and event cleanup.",
);
