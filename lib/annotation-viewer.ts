import {
  measureAnnotation,
  slice2DToMM,
  type NiiVue,
  type NVEventMap,
  type VectorAnnotation,
} from "@niivue/niivue";
import type { AnnotationHandle } from "./annotation-store.ts";
import {
  MAX_LABEL_BYTES,
  type AnnotationRecord,
  type Measurement,
} from "./annotations.ts";
type Point = [number, number, number];
/** A drawn NiiVue distance or angle as the stored measurement format. */
export function toMeasurement(n: NiiVue, a: VectorAnnotation): Measurement {
  const { start, end, end2 } = a.shape!;
  const axis = 2 - a.sliceType;
  const slice = (mm: Point) => n.mm2vox(mm)![axis];
  const index = slice(a.anchorMM!);
  // Slices of an oblique scan are tilted in mm: solve each end's depth on them.
  const at = (point: typeof start): Point => {
    const mm = slice2DToMM(point, a.slicePosition, a.sliceType);
    const next: Point = [...mm];
    next[axis] += 1;
    mm[axis] += (index - slice(mm)) / (slice(next) - slice(mm));
    return mm;
  };
  const slices = n.volumes[0].dimsRAS![axis + 1];
  const position = {
    // A cursor on the volume's far face is half a voxel past the last slice.
    sliceIndex: Math.max(0, Math.min(slices - 1, Math.round(index))),
    sliceType: a.sliceType,
    slicePosition: (index + 0.5) / slices,
  };
  return end2
    ? {
        ...position,
        firstLineMM: { start: at(start), end: at(end) },
        secondLineMM: { start: at(end), end: at(end2) },
        angle: a.stats!.angle!,
      }
    : {
        ...position,
        startMM: at(start),
        endMM: at(end),
        distance: a.stats!.length!,
      };
}
/** Null when too short to draw. */
export function fromMeasurement(n: NiiVue, m: Measurement) {
  const points =
    "distance" in m
      ? [m.startMM, m.endMM]
      : [m.firstLineMM.start, m.firstLineMM.end, m.secondLineMM.end];
  return measureAnnotation(points, m.sliceType, n.annotationStyle);
}
/** Pen label, 0 to erase, or null to stop drawing. */
export function setPen(n: NiiVue, value: number | null) {
  if (value !== null) {
    if (!n.drawingVolume && n.volumes.length) n.createEmptyDrawing();
    n.drawPenValue = value;
  }
  n.drawIsEnabled = value !== null;
}
/** Bind one viewer to a scan record. Volume replacement invalidates this binding. */
export function bindAnnotationViewer(
  n: NiiVue,
  handle: AnnotationHandle,
  changed: (record: AnnotationRecord) => void,
  failed: (message: string) => void,
) {
  const volume = n.volumes[0];
  let disposed = false,
    applying = false,
    previousBitmap: Uint8Array | null | undefined;
  const current = () => !disposed && n.volumes[0] === volume;
  function apply(value: AnnotationRecord) {
    if (!current()) return;
    applying = true;
    try {
      n.replaceAnnotations(
        n.annotations.map((a) => a.id),
        value.measurements
          .filter((m) => m.frame === (volume.frame4D ?? 0))
          .map((m) => fromMeasurement(n, m.value))
          .filter((a) => a !== null),
      );
      if (value.bitmap !== previousBitmap) {
        // Creating and closing a drawing also switch the pen on and off.
        const drawing = n.drawIsEnabled;
        if (value.bitmap || drawing) n.createEmptyDrawing();
        else if (n.drawingVolume) n.closeDrawing();
        if (value.bitmap) {
          (n.drawingVolume!.img as Uint8Array).set(value.bitmap);
          n.refreshDrawing();
        }
        n.drawIsEnabled = drawing;
        previousBitmap = value.bitmap;
      }
      changed(value);
    } catch (error) {
      failed(error instanceof Error ? error.message : String(error));
    } finally {
      applying = false;
    }
  }
  function update(value: AnnotationRecord) {
    try {
      handle.update({ ...value, updatedAt: new Date().toISOString() });
    } catch (error) {
      failed(error instanceof Error ? error.message : String(error));
    }
  }
  function measure({
    detail: { action, added },
  }: CustomEvent<NVEventMap["annotationChanged"]>) {
    if (action !== "draw" || !current()) return;
    const value = toMeasurement(
      n,
      n.annotations.find((a) => a.id === added[0])!,
    );
    update({
      ...handle.get(),
      measurements: [
        ...handle.get().measurements,
        {
          id: crypto.randomUUID(),
          name: "distance" in value ? "Distance" : "Angle",
          frame: volume.frame4D ?? 0,
          value,
        },
      ],
    });
  }
  function drawing() {
    if (!current() || applying) return;
    const image = n.drawingVolume?.img as Uint8Array | undefined;
    if (image && image.byteLength > MAX_LABEL_BYTES) {
      failed(
        "Label map exceeds the 64 MB annotation limit. Export the NIfTI label map.",
      );
      return;
    }
    const bitmap = image?.slice() || null;
    previousBitmap = bitmap;
    update({ ...handle.get(), bitmap });
  }
  const frame = () => {
    if (!applying) apply(handle.get());
  };
  apply(handle.get());
  const unsubscribe = handle.subscribe(apply);
  n.addEventListener("annotationChanged", measure);
  n.addEventListener("drawingChanged", drawing);
  n.addEventListener("frameChange", frame);
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    n.removeEventListener("annotationChanged", measure);
    n.removeEventListener("drawingChanged", drawing);
    n.removeEventListener("frameChange", frame);
  };
}
