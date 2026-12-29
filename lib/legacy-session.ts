import type { NiiVue } from "@niivue/niivue";
import { fromMeasurement } from "./annotation-viewer";
import type { Measurement } from "./annotations";
import { setCursor } from "./viewer-state";

const decode = async (base64: string) =>
  (await fetch(`data:application/octet-stream;base64,${base64}`)).arrayBuffer();

/** JSON turned typed arrays into {"0": x, "1": y, ...}. */
const revive = (_: string, value: unknown) =>
  value && typeof value === "object" && "0" in value
    ? Object.values(value)
    : value;

/** NiiVue 0.x sessions are JSON with base64 NIfTI volumes, which NiiVue 1's
 * loadDocument rejects. Gamma is not restored, as in 0.x. */
export async function loadLegacySession(n: NiiVue, file: File) {
  const [magic] = new Uint8Array(await file.slice(0, 1).arrayBuffer());
  const stream =
    magic === 0x1f
      ? file.stream().pipeThrough(new DecompressionStream("gzip"))
      : file.stream();
  const { imageOptionsArray, encodedImageBlobs, opts, sceneData, ...doc } =
    JSON.parse(await new Response(stream).text(), revive);
  const volumes = [];
  for (const [i, image] of imageOptionsArray.entries()) {
    const name = image.name.replace(/\.(nii(\.gz)?|nrrd|mg[hz])$/i, "");
    volumes.push(
      await n.prepareVolume({
        url: new File([await decode(encodedImageBlobs[i])], `${name}.nii`),
        colormap: image.colormap,
        opacity: image.opacity,
        calMin: image.cal_min,
        calMax: image.cal_max,
      }),
    );
  }
  await n.loadVolumes(volumes);
  for (const [i, { frame4D }] of imageOptionsArray.entries())
    if (frame4D) await n.setFrame4D(n.volumes[i].id, frame4D);
  n.closeDrawing();
  if (doc.encodedDrawingBlob) {
    n.createEmptyDrawing();
    (n.drawingVolume!.img as Uint8Array).set(
      new Uint8Array(await decode(doc.encodedDrawingBlob)),
    );
    n.refreshDrawing();
  }
  n.replaceAnnotations(
    n.annotations.map((a) => a.id),
    [...(doc.completedMeasurements ?? []), ...(doc.completedAngles ?? [])]
      .map((m: Measurement) => fromMeasurement(n, m))
      .filter((a) => a !== null),
  );
  n.sliceType = opts.sliceType;
  n.isRadiological = opts.isRadiologicalConvention;
  n.volumeIsNearestInterpolation = opts.isNearestInterpolation;
  n.isRulerVisible = opts.isRuler;
  n.crosshairWidth = opts.crosshairWidth;
  n.azimuth = sceneData.azimuth;
  n.elevation = sceneData.elevation;
  n.scaleMultiplier = sceneData.volScaleMultiplier;
  n.setClipPlane(sceneData.clipPlaneDepthAziElevs[0]);
  if (sceneData.pan2Dxyzmm) n.pan2Dxyzmm = sceneData.pan2Dxyzmm;
  if (sceneData.crosshairPos) setCursor(n, sceneData.crosshairPos);
}
