"use client";
import { registerMRSAnatomy } from "@/lib/nmr/anatomy";
import { registerScanSource, snapshotCanvas } from "@/lib/assistant/scan";
import { registerAssistantViewer } from "@/lib/assistant/viewer";
import { isEmptySession } from "@/lib/session-reset";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Brain,
  Maximize2,
  Minimize2,
  Layers,
  SlidersHorizontal,
  Crosshair,
  RotateCcw,
  Download,
  Grid2X2,
  Box,
  BookOpen,
  Plus,
  Eye,
  EyeOff,
  X,
  Ruler,
  Hand,
  Contrast,
  Pencil,
  Undo2,
  Eraser,
  Play,
  Pause,
  Save,
  FolderOpen,
  ScanLine,
  ChevronUp,
  ChevronDown,
  Triangle,
  FileDown,
} from "lucide-react";
import type { NiiVue, NVImage, VolumeUpdate } from "@niivue/niivue";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  getCursor,
  ScanViewController,
  setCursor,
  type ViewMode,
} from "@/lib/viewer-state";
import { loadLegacySession } from "@/lib/legacy-session";
import { setPen as setViewerPen, toMeasurement } from "@/lib/annotation-viewer";
import type { RepositoryFile } from "@/lib/repositories";
import { CollectionLibrary } from "./collection-library";
import { ScanAnnotations } from "./scan-annotations";
import { annotationSource, type Measurement } from "@/lib/annotations";
import { StudyComparison } from "./study-comparison";
import {
  COLLECTION_STORAGE_KEY,
  readSavedCollection,
  parseCollectionSession,
  type CollectionSession,
  paneViewKey,
  type PaneView,
} from "@/lib/collection-session";
import { CaseNotes } from "./case-documentation";
import type {
  StudyCollection,
  Study,
  CaseDocumentation,
} from "@/lib/study-collection";
import { RepositoryBrowser } from "./repositories";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { loadDicomConverter } from "@/lib/dicom";
import { Range, Choice, downloadBlob } from "./controls";

type Layer = {
  id: string;
  name: string;
  opacity: number;
  colormap: string;
  min: number;
  max: number;
  dims: number[];
  spacing: number[];
  frames: number;
  frame: number;
};
// Gap between the axial, coronal, sagittal and 3D tiles, and cursor thickness,
// in CSS pixels. NiiVue takes both in canvas pixels.
const MULTIPLANAR_PAD = 8;
const CROSSHAIR_WIDTH = 2;
const MODES = [
  ["3", "Multiplanar + 3D"],
  ["0", "Axial"],
  ["1", "Coronal"],
  ["2", "Sagittal"],
  ["4", "3D volume"],
] as [string, string][];
const TOOLS = [
  { id: "crosshair", label: "Locate", Icon: Crosshair, key: "C" },
  { id: "windowing", label: "Window / level", Icon: Contrast, key: "W" },
  { id: "pan", label: "Pan", Icon: Hand, key: "P" },
  { id: "measurement", label: "Distance", Icon: Ruler, key: "D" },
  { id: "angle", label: "Angle", Icon: Triangle, key: "A" },
  { id: "draw", label: "Draw label", Icon: Pencil, key: "B" },
  { id: "erase", label: "Erase label", Icon: Eraser, key: "E" },
];
export default function MRIWorkspace({
  panel,
  onClosePanel,
  active,
  importTick,
}: {
  panel: string;
  onClosePanel: () => void;
  active: boolean;
  importTick: number;
}) {
  const [assistantRecord, setAssistantRecord] = useState<
    { provider: string; id: string } | undefined
  >();
  const [collectionSession, setCollectionSession] =
    useState<CollectionSession | null>(null);
  const collectionSessionRef = useRef(collectionSession);
  collectionSessionRef.current = collectionSession;
  const [collection, setCollection] = useState<StudyCollection | null>(null);
  const [comparing, setComparing] = useState(false);
  const comparingRef = useRef(comparing);
  comparingRef.current = comparing;
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [collectionRevision, setCollectionRevision] = useState(0);
  const controller = useRef<ScanViewController | null>(null);
  const mainScan = useRef<{
    collectionId: string;
    study: Study;
    source: RepositoryFile;
  } | null>(null);
  const [caseContext, setCaseContext] = useState<{
    study: Study;
    source: RepositoryFile;
  } | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>("fit");
  function rememberMainView(view: PaneView) {
    setZoom(view.pan[3]);
    setViewMode(view.mode || "fit");
    const context = mainScan.current;
    if (!context || comparingRef.current) return;
    const saved = collectionSessionRef.current;
    if (!saved || saved.collection.id !== context.collectionId) return;
    const next = {
      ...saved,
      view: {
        ...saved.view,
        panes: {
          ...saved.view.panes,
          [paneViewKey(context.study.id, context.source.name)]: view,
        },
      },
    };
    collectionSessionRef.current = next;
    setCollectionSession(next);
    try {
      localStorage.setItem(COLLECTION_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* The in-memory collection remains saveable even if autosave fails. */
    }
  }

  const collectionInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    try {
      if (isEmptySession()) return;
      const saved = readSavedCollection();
      if (saved) {
        setCollection(saved.collection);
        setCollectionSession(saved);
      }
    } catch {
      toast.error(
        "Saved collection could not be restored. You can open an exported collection file.",
      );
    }
  }, []);
  const [documentation, setDocumentation] = useState<CaseDocumentation | null>(
    null,
  );
  const [notesOpen, setNotesOpen] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null),
    nv = useRef<NiiVue | null>(null),
    files = useRef<HTMLInputElement>(null),
    folder = useRef<HTMLInputElement>(null),
    session = useRef<HTMLInputElement>(null),
    busyRef = useRef(false),
    prevImport = useRef(importTick);
  const [ready, setReady] = useState(false),
    [busy, setBusy] = useState("Starting viewer…"),
    [error, setError] = useState(""),
    [layers, setLayers] = useState<Layer[]>([]),
    [selected, setSelected] = useState(""),
    [showImport, setShowImport] = useState(false),
    [tool, setTool] = useState("crosshair"),
    [layout, setLayout] = useState("3"),
    [cross, setCross] = useState(true),
    [radiological, setRadiological] = useState(false),
    [ruler, setRuler] = useState(true),
    [zoom, setZoom] = useState(1),
    [sceneLoads, setSceneLoads] = useState(0),
    [gamma, setGamma] = useState(1),
    [expanded, setExpanded] = useState(false),
    [nearest, setNearest] = useState(true),
    [clip, setClip] = useState(2),
    [pos, setPos] = useState<number[]>([0.5, 0.5, 0.5]),
    [mm, setMM] = useState<number[]>([0, 0, 0]),
    [measurements, setMeasurements] = useState<Measurement[]>([]),
    [playing, setPlaying] = useState(false),
    [fps, setFps] = useState(8),
    [pen, setPen] = useState("1"),
    [drawOpacity, setDrawOpacity] = useState(0.6),
    [lesson, setLesson] = useState(true);
  const sync = useCallback(() => {
    const n = nv.current;
    if (!n) return;
    if (n.volumes.length) {
      setPos(getCursor(n));
      setMM(n.getCrosshairPos());
    }
    setLayers(
      n.volumes.map((v) => ({
        id: v.id,
        name: v.name || "Volume",
        opacity: v.opacity ?? 1,
        colormap: (v.colormap ?? "gray").toLowerCase(),
        min: v.calMin,
        max: v.calMax,
        dims: Array.from(v.hdr?.dims?.slice(1, 4) || []),
        spacing: Array.from(v.hdr?.pixDims?.slice(1, 4) || []),
        frames: v.nFrame4D || 1,
        frame: v.frame4D || 0,
      })),
    );
    setSelected((s) =>
      n.volumes.some((v) => v.id === s) ? s : n.volumes[0]?.id || "",
    );
  }, []);
  const selectedLayer = layers.find((v) => v.id === selected),
    base = layers[0];
  const run = useCallback(
    async (message: string, action: () => Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(message);
      setError("");
      try {
        await action();
        sync();
        return true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        toast.error(msg);
        setError(msg);
        return false;
      } finally {
        busyRef.current = false;
        setBusy("");
      }
    },
    [sync],
  );
  useEffect(() => {
    let cancelled = false;
    let instance: NiiVue | undefined;
    async function start() {
      try {
        const [{ NiiVue }, { shiny }] = await Promise.all([
          import("@niivue/niivue"),
          import("@niivue/niivue/assets/matcaps"),
        ]);
        if (cancelled || !canvas.current) return;
        const n = (instance = new NiiVue({
          volumeIsNearestInterpolation: true,
          backgroundColor: [0.03, 0.045, 0.06, 1],
          crosshairColor: [1, 0.85, 0.05, 1],
          crosshairWidth: CROSSHAIR_WIDTH * devicePixelRatio,
          crosshairGap: 0,
          placeholderText: "",
          // NiiVue draws occluded cursor segments at 15% opacity unless mesh
          // x-ray sets it. Keep the depth cue, but readable through a full head.
          meshXRay: 0.55,
          volumeIllumination: 0.6,
          matcaps: { shiny },
          isOrientCubeVisible: false,
          isRulerVisible: true,
          showRender: 1,
          renderDragMode: "rotate",
          tileMargin: MULTIPLANAR_PAD * devicePixelRatio,
          isDragDropEnabled: false,
          sliceAlignment: "image",
          isSagittalNoseLeft: false,
        }));
        await instance.attachToCanvas(canvas.current);
        if (cancelled) {
          instance.destroy();
          return;
        }
        mainScan.current = null;
        setCaseContext(null);
        nv.current = instance;
        controller.current = new ScanViewController(instance, rememberMainView);
        n.addEventListener("locationChange", () => {
          setPos(getCursor(n));
          setMM(n.getCrosshairPos());
        });
        n.addEventListener("documentLoaded", ({ detail }) => {
          if (detail.errors.length)
            toast.error("Part of this session could not be restored.");
        });
        n.addEventListener("volumeUpdated", sync);
        n.addEventListener("volumeLoaded", sync);
        n.addEventListener("annotationChanged", () =>
          setMeasurements(
            n.annotations
              .filter((a) => a.stats && a.shape?.type.startsWith("measure"))
              .map((a) => toMeasurement(n, a)),
          ),
        );
        // The viewer starts empty: only explicitly imported scans are shown.
        setReady(true);
        sync();
        setBusy("");
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
          setBusy("");
        }
      }
    }
    start();
    return () => {
      cancelled = true;
      controller.current?.dispose();
      controller.current = null;
      instance?.destroy();
      nv.current = null;
    };
  }, [sync]);
  useEffect(() => {
    if (!active) setPlaying(false);
  }, [active]);
  useEffect(() => {
    if (importTick !== prevImport.current) {
      prevImport.current = importTick;
      if (active && importTick) setShowImport(true);
    }
  }, [importTick, active]);
  useEffect(() => {
    if (!nv.current || !ready) return;
    const n = nv.current;
    const mapping: { [key: string]: number } = {
      crosshair: 8,
      windowing: 9,
      pan: 3,
      measurement: 2,
      angle: 7,
    };
    const mode = mapping[tool] ?? 8;
    setViewerPen(
      n,
      tool === "draw" ? Number(pen) : tool === "erase" ? 0 : null,
    );
    n.primaryDragMode = mode;
    n.secondaryDragMode = 9;
    // A replaced study or restored session resets the pen and drag mode, and can
    // keep the same base id.
  }, [tool, pen, ready, base?.id, sceneLoads]);
  useEffect(() => {
    if (!playing || !active) return;
    const t = setInterval(() => {
      const n = nv.current;
      if (!n?.volumes.length) return;
      const v = n.volumes.find((v) => v.id === selected) || n.volumes[0];
      if ((v.nFrame4D || 1) > 1) {
        n.setFrame4D(v.id, ((v.frame4D ?? 0) + 1) % (v.nFrame4D || 1));
        sync();
      } else {
        const axis = layout === "2" ? 0 : layout === "1" ? 1 : 2;
        const dims = n.volumes[0].dimsRAS;
        const step = 1 / Math.max(1, (dims?.[axis + 1] || 100) - 1);
        const p = getCursor(n);
        p[axis] = p[axis] + step > 1 ? 0 : p[axis] + step;
        setCursor(n, p);
        setPos(p);
        setMM(n.getCrosshairPos());
      }
    }, 1000 / fps);
    return () => clearInterval(t);
  }, [playing, active, fps, selected, layout, sync]);
  function move(axis: number, value: number) {
    const n = nv.current;
    if (!n) return;
    const p = getCursor(n);
    p[axis] = Math.max(0, Math.min(1, value));
    setCursor(n, p);
    setPos(p);
    setMM(n.getCrosshairPos());
  }
  useEffect(
    () => registerMRSAnatomy(() => (busy ? undefined : nv.current?.volumes[0])),
    [busy],
  );
  useEffect(
    () =>
      registerAssistantViewer({
        openRecord: (provider, id) => {
          setAssistantRecord({ provider, id });
          setShowImport(true);
        },
        context: () => ({
          view: comparing
            ? "comparison (actions target main viewer only)"
            : "main",
          layout,
          sampling: nearest ? "native" : "smooth",
          layers: layers.map(({ name, dims, spacing, frames }) => ({
            name,
            dims,
            spacing,
            frames,
          })),
          collection: collection
            ? {
                title: collection.title,
                source: collection.documentation.source,
                totalStudies: collection.studies.length,
                scope:
                  "Up to 8 studies and 6 filenames per study; filenames suggest contrast but do not confirm it.",
                studies: collection.studies.slice(0, 8).map((study) => ({
                  participant: study.participant,
                  session: study.session,
                  totalFiles: study.files.length,
                  files: study.files
                    .slice(0, 6)
                    .map((file) => file.name.slice(0, 120)),
                })),
              }
            : null,
          documentation: documentation
            ? {
                title: documentation.title,
                source: documentation.source,
                license: documentation.license,
                sections: documentation.sections
                  .map((s) => ({ title: s.title, text: s.text.slice(0, 2000) }))
                  .slice(0, 4),
              }
            : null,
        }),
        apply: (action) => {
          if (busy || !nv.current)
            throw new Error("Wait for the MRI viewer to finish loading.");
          if (action.kind === "open_import") {
            setShowImport(true);
            return () => setShowImport(false);
          }
          if (action.kind === "case_notes") {
            if (!documentation) throw new Error("No case notes are loaded.");
            setNotesOpen(true);
            return () => setNotesOpen(false);
          }
          if (comparing)
            throw new Error(
              "Return to the main viewer before applying this display change.",
            );
          const n = nv.current;
          if (action.kind === "layout") {
            const value = String(
              { axial: 0, coronal: 1, sagittal: 2, multiplanar: 3, volume: 4 }[
                action.plane
              ],
            );
            setLayout(value);
            controller.current?.setLayout(Number(value));
            return () => {
              setLayout(layout);
              controller.current?.setLayout(Number(layout));
            };
          }
          if (action.kind === "sampling") {
            setNearest(action.mode === "native");
            n.volumeIsNearestInterpolation = action.mode === "native";
            return () => {
              setNearest(nearest);
              n.volumeIsNearestInterpolation = nearest;
            };
          }
          if (action.kind === "fit") {
            const before = controller.current?.capture(false);
            const volume = n.volumes[0];
            controller.current?.fit();
            return () => {
              if (nv.current !== n || n.volumes[0] !== volume)
                throw new Error(
                  "The scan changed; this undo no longer applies.",
                );
              if (before) controller.current?.restore(before);
            };
          }
          throw new Error("Unsupported viewer action.");
        },
      }),
    [layout, nearest, layers, documentation, comparing, busy, collection],
  );
  useEffect(
    () =>
      registerScanSource("main", {
        label: "Main MRI view",
        available: () =>
          active &&
          !comparing &&
          !busy &&
          !!nv.current?.volumes.length &&
          !!canvas.current?.getBoundingClientRect().width,
        capture: () => snapshotCanvas(nv.current!, "Main MRI view"),
      }),
    [active, comparing, busy],
  );
  function reset() {
    const n = nv.current;
    if (!n) return;
    setCursor(n, [0.5, 0.5, 0.5]);
    controller.current?.fit();
    n.gamma = 1;
    n.setClipPlane([2, 0, 0]);
    n.azimuth = 110;
    n.elevation = 15;
    setPos([0.5, 0.5, 0.5]);
    setMM(n.getCrosshairPos());
    setZoom(1);
    setGamma(1);
    setClip(2);
    setPlaying(false);
  }
  function restoreImages() {
    const n = nv.current;
    if (!n?.volumes.length) return;
    reset();
    // Recover display settings without replacing scans, labels or measurements.
    const baseVolume = n.volumes[0];
    void n.setVolume(0, {
      opacity: 1,
      calMin: baseVolume.robustMin,
      calMax: baseVolume.robustMax,
    });
    n.crosshairColor = [1, 0.85, 0.05, 1];
    n.crosshairWidth = CROSSHAIR_WIDTH * devicePixelRatio;
    setCross(true);
    setLayout("3");
    n.sliceType = 3;
    setTool("crosshair");
    sync();
    toast.success(
      "Images restored: centered view, visible base layer and automatic contrast.",
    );
  }
  useEffect(() => {
    if (!active || comparing) return;
    function key(e: KeyboardEvent) {
      if (controller.current?.interacting) return;
      if (
        (e.target as HTMLElement)?.closest(
          "input,textarea,[role=dialog],[role=combobox]",
        ) ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey
      )
        return;
      const found = TOOLS.find(
        (t) => t.key.toLowerCase() === e.key.toLowerCase(),
      );
      if (found) setTool(found.id);
      if (e.key === "Escape") {
        setTool("crosshair");
        setExpanded(false);
      }
      if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => !p);
      }
      if (e.key === "r") reset();
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const n = nv.current;
        if (n) {
          const axis = layout === "2" ? 0 : layout === "1" ? 1 : 2;
          move(
            axis,
            getCursor(n)[axis] +
              (e.key === "ArrowUp" ? 1 : -1) /
                Math.max(1, (n.volumes[0]?.dimsRAS?.[axis + 1] || 100) - 1),
          );
        }
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [active, layout, comparing]);
  function setLayer(id: string, changes: Partial<Layer>) {
    const n = nv.current;
    if (!n) return;
    const index = n.volumes.findIndex((v) => v.id === id);
    if (index < 0) return;
    const update: VolumeUpdate = {};
    if (changes.opacity !== undefined) update.opacity = changes.opacity;
    if (changes.colormap !== undefined) update.colormap = changes.colormap;
    if (changes.min !== undefined) update.calMin = changes.min;
    if (changes.max !== undefined) update.calMax = changes.max;
    void n.setVolume(index, update);
  }
  async function importFiles(
    list: File[],
    replaceStudy = false,
    fromCollection = false,
  ) {
    if (!list.length) return;
    setShowImport(false);
    setPlaying(false);
    return await run("Reading scan data locally…", async () => {
      const n = nv.current;
      if (!n) return;
      if (list.reduce((s, f) => s + f.size, 0) > 512 * 1024 * 1024)
        throw new Error(
          "Please import less than 512 MB at a time. Large studies can exceed browser memory.",
        );
      const volumeFiles = list.filter((f) =>
        /\.(nii(\.gz)?|nrrd|mgh|mgz)$/i.test(f.name),
      );
      const dicoms = list.filter(
        (f) =>
          !volumeFiles.includes(f) &&
          !/^\.|\.(json|txt|xml|jpg|png|pdf)$/i.test(f.name),
      );
      let parsed: NVImage[] = [];
      for (const f of volumeFiles)
        parsed.push(await n.prepareVolume({ url: f }));
      if (dicoms.length) {
        setBusy(`Converting ${dicoms.length} DICOM files locally…`);
        const Dcm2niix = await loadDicomConverter();
        const converter = new Dcm2niix();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            (async () => {
              await converter.init();
              return await converter.input(dicoms).run();
            })(),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(
                () =>
                  reject(
                    new Error(
                      "DICOM conversion timed out. Try a smaller series or convert to NIfTI.",
                    ),
                  ),
                120000,
              );
            }),
          ]);
          for (const f of result as File[]) {
            if (/\.nii(\.gz)?$/i.test(f.name))
              parsed.push(await n.prepareVolume({ url: f }));
          }
        } finally {
          clearTimeout(timeout);
          converter.worker?.terminate();
        }
      }
      if (!parsed.length)
        throw new Error(
          "No supported volumes found. Select NIfTI, NRRD, or a complete DICOM series.",
        );
      mainScan.current = null;
      setCaseContext(null);
      setDocumentation(null);
      if (!fromCollection) {
        setCollection(null);
        setCollectionSession(null);
      }
      if (replaceStudy) {
        // Volumes first: scan annotations ignore changes once their scan is gone.
        await n.removeAllVolumes();
        n.closeDrawing();
        n.clearAnnotations();
      }
      for (const v of parsed) {
        if (n.volumes.length) v.opacity = 0.5;
        await n.addVolume(v);
      }
      setSelected(n.volumes.at(-parsed.length)!.id);
      if (replaceStudy) setSceneLoads((count) => count + 1);
      // The remounted annotation panel starts in Locate; match it.
      if (fromCollection) setTool("crosshair");
      toast.success(
        `${parsed.length} volume${parsed.length > 1 ? "s" : ""} imported`,
      );
      reset();
    });
  }
  async function restore(f: File) {
    await run("Restoring MRI session…", async () => {
      const n = nv.current;
      if (!n) return;
      if (f.size > 512 * 1024 * 1024)
        throw new Error("Session exceeds the 512 MB import limit.");
      mainScan.current = null;
      setCaseContext(null);
      try {
        // Sessions embed their data; never fetch a link from one.
        await n.loadDocument(f, { resolveUrl: () => null });
      } catch (error) {
        if (!String(error).includes("missing version")) throw error;
        await loadLegacySession(n, f);
      }
      setCollection(null);
      setCollectionSession(null);
      setLayout(String(n.sliceType));
      // Saved sessions carry their own options; keep this display's sizes.
      n.tileMargin = MULTIPLANAR_PAD * devicePixelRatio;
      if (n.crosshairWidth)
        n.crosshairWidth = CROSSHAIR_WIDTH * devicePixelRatio;
      setSceneLoads((count) => count + 1);
      setCross(n.crosshairWidth > 0);
      setNearest(n.volumeIsNearestInterpolation);
      setRadiological(n.isRadiological);
      controller.current?.capture();
    });
  }
  const dims = nv.current?.volumes[0]?.dimsRAS?.slice(1, 4) ||
    base?.dims || [1, 1, 1];
  return (
    <section className="workspace" aria-label="MRI workspace">
      <CollectionLibrary
        activeCollection={collection}
        activeSession={collectionSession}
        open={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        onImport={() => collectionInput.current?.click()}
        onOpen={(saved) => {
          try {
            localStorage.setItem(COLLECTION_STORAGE_KEY, JSON.stringify(saved));
            mainScan.current = null;
            setCollection(saved.collection);
            setCollectionSession(saved);
            setDocumentation(saved.collection.documentation);
            setCollectionRevision((v) => v + 1);
            setLibraryOpen(false);
            setExpanded(false);
            setComparing(true);
            setPlaying(false);
          } catch {
            toast.error(
              "Could not open this collection: browser storage is unavailable.",
            );
          }
        }}
      />
      <input
        hidden
        ref={collectionInput}
        type="file"
        accept=".json"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          try {
            if (file.size > 20 * 1024 * 1024)
              throw new Error("Collection file exceeds 20 MB.");
            const saved = parseCollectionSession(await file.text());
            localStorage.setItem(COLLECTION_STORAGE_KEY, JSON.stringify(saved));
            mainScan.current = null;
            setCollection(saved.collection);
            setCollectionSession(saved);
            setCollectionRevision((v) => v + 1);
            setLibraryOpen(false);
            setDocumentation(saved.collection.documentation);
            setExpanded(false);
            setComparing(true);
            toast.success("Collection restored");
          } catch (error) {
            toast.error(
              error instanceof Error
                ? error.message
                : "Could not restore collection",
            );
          }
        }}
      />
      {comparing && active && collection && (
        <StudyComparison
          key={`${collection.id}:${collectionRevision}`}
          onLibrary={() => setLibraryOpen(true)}
          onSession={setCollectionSession}
          collection={collection}
          onClose={() => setComparing(false)}
          onOpen={async (file, view, study, source) => {
            controller.current?.capture();
            const previous = mainScan.current;
            const sameScan =
              previous?.collectionId === collection.id &&
              previous.study.id === study.id &&
              previous.source.name === source.name;
            if (!sameScan) {
              const ok = await importFiles([file], true, true);
              if (!ok) return;
            }
            mainScan.current = { collectionId: collection.id, study, source };
            setCaseContext({ study, source });
            await controller.current?.restore(view);
            sync();
            setDocumentation(collection.documentation);
            setComparing(false);
          }}
        />
      )}
      <Dialog open={notesOpen} onOpenChange={setNotesOpen}>
        <DialogContent>
          <DialogTitle>Study documentation</DialogTitle>
          <DialogDescription>
            Source notes and metadata supplied with the study.
          </DialogDescription>
          <div className="dialog-body">
            {documentation && (
              <CaseNotes
                doc={documentation}
                study={caseContext?.study}
                file={caseContext?.source}
              />
            )}
          </div>
        </DialogContent>
      </Dialog>
      <input
        hidden
        ref={files}
        type="file"
        multiple
        onChange={(e) => {
          importFiles(Array.from(e.target.files || []));
          e.target.value = "";
        }}
      />
      <input
        hidden
        ref={folder}
        type="file"
        multiple
        {...({
          webkitdirectory: "",
        } as React.InputHTMLAttributes<HTMLInputElement>)}
        onChange={(e) => {
          importFiles(Array.from(e.target.files || []));
          e.target.value = "";
        }}
      />
      <input
        hidden
        ref={session}
        type="file"
        accept=".nvd,.json,.gz"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) restore(f);
          e.target.value = "";
        }}
      />
      <aside
        inert={comparing}
        className={`panel left-panel ${panel === "layers" ? "mobile-open" : ""}`}
      >
        <div className="panel-head">
          <span>
            <Layers />
            Study & layers
          </span>
          <button
            className="btn icon ghost mobile-toggle close-layers"
            aria-label="Close layers"
            onClick={onClosePanel}
          >
            <X />
          </button>
          <span className="badge">
            {String(layers.length).padStart(2, "0")}
          </span>
        </div>
        <div className="panel-section">
          <button
            className="btn wide"
            onClick={() => collectionInput.current?.click()}
          >
            Import collection file
          </button>
          <button
            className="btn wide"
            onClick={() => {
              controller.current?.capture();
              setLibraryOpen(true);
            }}
          >
            Collection library
          </button>
          <p className="eyebrow">Loaded study</p>
          <h2 className="study-title">
            {base?.name.replace(/\.nii(\.gz)?$/, "") || "No study loaded"}
          </h2>
          <p className="meta">
            {base
              ? "Images stay on this device"
              : "Import a scan or open a repository record to begin"}
          </p>
          <span className="badge">{base ? "LOCAL FILES" : "EMPTY VIEWER"}</span>
        </div>
        <div className="panel-section">
          {collection && (
            <button
              className="btn wide"
              onClick={() => {
                controller.current?.capture();
                setPlaying(false);
                onClosePanel();
                setExpanded(false);
                setComparing(true);
              }}
            >
              Compare participants ({collection.studies.length} studies)
            </button>
          )}
          {documentation && (
            <button className="btn wide" onClick={() => setNotesOpen(true)}>
              Study documentation
            </button>
          )}
          <div className="control-label">
            <span className="eyebrow">Volume layers</span>
            <button
              className="btn small ghost"
              onClick={() => setShowImport(true)}
              aria-label="Add volume"
            >
              <Plus />
            </button>
          </div>
          {layers.map((v, i) => (
            <div
              className={`layer ${selected === v.id ? "selected" : ""}`}
              key={v.id}
            >
              <div className="layer-title">
                <button
                  className="layer-select"
                  onClick={() => setSelected(v.id)}
                  title={v.name}
                >
                  <span
                    className="color-dot"
                    style={{ background: i ? "#e3b778" : "#79dbc8" }}
                  />
                  {v.name.replace(/\.nii(\.gz)?$/, "").replaceAll("_", " ")}
                </button>
                <button
                  className="btn icon small ghost"
                  aria-label={`${v.opacity ? "Hide" : "Show"} ${v.name}`}
                  onClick={() => setLayer(v.id, { opacity: v.opacity ? 0 : 1 })}
                >
                  {v.opacity ? <Eye /> : <EyeOff />}
                </button>
              </div>
              <div className="layer-detail">
                {i === 0 ? "Base volume" : "Overlay"} · {v.dims.join(" × ")}
              </div>
              <Range
                label="Opacity"
                value={v.opacity * 100}
                onChange={(x) => setLayer(v.id, { opacity: x / 100 })}
                unit="%"
              />
              <div className="layer-actions">
                <button
                  disabled={i < 2}
                  className="btn ghost small"
                  aria-label={`Move ${v.name} up`}
                  onClick={() => {
                    nv.current?.moveVolumeDown(i);
                    sync();
                  }}
                >
                  <ChevronUp />
                </button>
                <button
                  disabled={i === 0 || i === layers.length - 1}
                  className="btn ghost small"
                  aria-label={`Move ${v.name} down`}
                  onClick={() => {
                    nv.current?.moveVolumeUp(i);
                    sync();
                  }}
                >
                  <ChevronDown />
                </button>
                <button
                  className="btn ghost small"
                  aria-label={`Remove ${v.name}`}
                  onClick={() => {
                    const n = nv.current;
                    if (n) {
                      void n.removeVolume(i);
                      if (i === 0) {
                        n.closeDrawing();
                        n.clearAnnotations();
                      }
                      sync();
                    }
                  }}
                >
                  <X />
                  Remove
                </button>
              </div>
            </div>
          ))}
          <button
            className="btn wide"
            disabled={!ready || !!busy}
            onClick={() => setShowImport(true)}
          >
            <Plus />
            Add scan or series
          </button>
          <p className="hint">
            Overlays use image coordinates. Import scans already registered to
            the same anatomy.
          </p>
        </div>
        <div className="panel-section">
          <p className="eyebrow">Session</p>
          <div className="full-row">
            <button
              className="btn"
              disabled={!layers.length || !!busy}
              onClick={() =>
                run("Saving MRI session…", async () => {
                  await nv.current?.saveDocument("nmrview-session.nvd");
                })
              }
            >
              <Save />
              Save
            </button>
            <button
              className="btn"
              disabled={!!busy}
              onClick={() => session.current?.click()}
            >
              <FolderOpen />
              Open
            </button>
          </div>
          <p className="hint">
            Sessions include volumes, views, measurements and drawings.
          </p>
        </div>
        <div className="panel-section">
          <div className="switch-row" style={{ marginTop: 0 }}>
            <span>
              <BookOpen
                size={16}
                style={{ display: "inline", marginRight: 6 }}
              />
              Learning notes
            </span>
            <Switch
              aria-label="Learning notes"
              checked={lesson}
              onCheckedChange={setLesson}
            />
          </div>
          {lesson && (
            <div className="learn-card" style={{ marginTop: 14 }}>
              <strong>
                {layout === "0"
                  ? "Axial plane"
                  : layout === "1"
                    ? "Coronal plane"
                    : layout === "2"
                      ? "Sagittal plane"
                      : layout === "4"
                        ? "Volume rendering"
                        : "One location, three planes"}
              </strong>
              <p>
                {layout === "0"
                  ? "A horizontal section separates superior and inferior anatomy."
                  : layout === "1"
                    ? "A frontal section separates anterior and posterior anatomy."
                    : layout === "2"
                      ? "A sagittal section separates left and right anatomy."
                      : layout === "4"
                        ? "Drag to rotate. The clipping control reveals internal structures."
                        : "Axial, coronal and sagittal slices intersect at the crosshair. Orientation letters are taken from the image transform."}
              </p>
            </div>
          )}
        </div>
      </aside>
      <div
        inert={comparing}
        className={`main-view ${expanded ? "mri-expanded" : ""}`}
      >
        <div className="view-heading">
          <h1>
            {caseContext
              ? `${caseContext.study.participant} ${caseContext.study.session}`
              : layers.length
                ? "Loaded study"
                : "MRI viewer"}{" "}
            <span className="meta">
              / {MODES.find((x) => x[0] === layout)?.[1]}
            </span>
          </h1>
          <button
            className="btn icon"
            aria-label={expanded ? "Exit expanded view" : "Expand MRI view"}
            title={expanded ? "Exit expanded view (Escape)" : "Expand MRI view"}
            aria-pressed={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </button>
          <span className="badge">
            {radiological ? "RADIOLOGICAL" : "NEUROLOGICAL"}
          </span>
        </div>
        <div className="toolbar">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              className={`btn icon ${tool === t.id ? "active" : ""}`}
              disabled={!ready || !layers.length}
              onClick={() => setTool(t.id)}
              title={`${t.label} (${t.key})`}
              aria-label={t.label}
              aria-pressed={tool === t.id}
            >
              <t.Icon />
            </button>
          ))}
          <span className="separator" />
          <Choice
            label="MRI layout"
            value={layout}
            options={MODES}
            onChange={(v) => {
              setLayout(v);
              controller.current?.setLayout(Number(v));
            }}
          />
          <span className="spacer" />
          {collection && (
            <button
              className="btn small"
              onClick={() => {
                controller.current?.capture();
                setPlaying(false);
                setExpanded(false);
                setComparing(true);
              }}
            >
              Compare
            </button>
          )}
          <button
            className="btn small"
            onClick={() => {
              controller.current?.capture();
              setLibraryOpen(true);
            }}
          >
            Collections
          </button>
          <button
            className="btn icon"
            aria-label="Reset view"
            title="Reset view (R)"
            onClick={reset}
          >
            <RotateCcw />
          </button>
          <button
            className="btn icon"
            disabled={!layers.length}
            aria-label="Export MRI image"
            title="Export PNG image"
            onClick={() =>
              run("Exporting image…", async () => {
                await nv.current?.saveBitmap("nmrview-mri.png");
              })
            }
          >
            <Download />
          </button>
        </div>
        <div
          className="canvas-wrap"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            importFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <canvas
            ref={canvas}
            className="volume-canvas"
            aria-label="Interactive MRI slice and volume viewer"
            tabIndex={0}
          />
          {busy && (
            <div className="loading" role="status">
              <Brain />
              <span>{busy}</span>
            </div>
          )}
          {error && !busy && (
            <div className="viewer-error" role="alert">
              {error}
              <button className="btn small" onClick={() => setError("")}>
                Dismiss
              </button>
            </div>
          )}
          {ready &&
            layers.length > 0 &&
            layers.every((v) => v.opacity === 0) &&
            !busy && (
              <div className="loading" role="status">
                <EyeOff />
                <span>All MRI layers are hidden</span>
                <button className="btn primary" onClick={restoreImages}>
                  Show images
                </button>
              </div>
            )}
          {ready && !layers.length && (
            <div className="loading">
              <Brain />
              <span>Open a scan to begin</span>
              <button
                className="btn primary"
                onClick={() => setShowImport(true)}
              >
                Import MRI scans
              </button>
            </div>
          )}
        </div>
        <div className="view-bottom">
          <button
            className={`btn small ${viewMode === "fit" ? "active" : ""}`}
            disabled={!layers.length || !!busy}
            onClick={() => controller.current?.fit()}
            title="Fit the complete reference image; keep fitting when the viewport resizes"
          >
            {viewMode === "fit" ? "Fit image ✓" : "Fit image"}
          </button>
          <span className="view-mode" role="status">
            {viewMode === "manual" ? "Manual zoom" : "Auto fit"}
          </span>
          <button
            className="btn small"
            disabled={!layers.length || !!busy}
            title="Restore centered slices, base-layer visibility and automatic contrast without removing scans or annotations"
            onClick={restoreImages}
          >
            Restore images
          </button>
          <button
            className={`btn icon ${playing ? "active" : ""}`}
            disabled={!layers.length}
            aria-label={playing ? "Pause slices" : "Play slices"}
            onClick={() => setPlaying(!playing)}
          >
            {playing ? <Pause /> : <Play />}
          </button>
          <span className="mono">{TOOL_LABEL(tool)}</span>
          <span className="spacer" />
          <span className="mono">
            {mm
              .map((v, i) => `${["X", "Y", "Z"][i]} ${v.toFixed(1)}`)
              .join("  ")}{" "}
            mm
          </span>
        </div>
      </div>
      <aside
        inert={comparing}
        className={`panel right-panel ${panel === "controls" ? "mobile-open" : ""}`}
      >
        <div className="panel-head">
          <span>
            <SlidersHorizontal />
            Display controls
          </span>
          <button
            className="btn icon ghost mobile-toggle"
            aria-label="Close controls"
            onClick={onClosePanel}
          >
            <X />
          </button>
        </div>
        <div className="panel-section">
          <p className="eyebrow">Active layer</p>
          <h2 className="study-title" style={{ overflowWrap: "anywhere" }}>
            {selectedLayer?.name
              .replace(/\.nii(\.gz)?$/, "")
              .replaceAll("_", " ") || "No layer selected"}
          </h2>
          {selectedLayer && (
            <>
              <p className="meta">
                Source voxels:{" "}
                {selectedLayer.spacing
                  .map((v) => Number(v.toFixed(3)))
                  .join(" × ")}{" "}
                mm · {selectedLayer.dims.join(" × ")}
              </p>
              <div className="control">
                <label>Image sampling</label>
                <Choice
                  label="Image sampling"
                  value={nearest ? "native" : "smooth"}
                  options={[
                    ["smooth", "Smooth (linear)"],
                    ["native", "Native voxels (no smoothing)"],
                  ]}
                  onChange={(v) => {
                    setNearest(v === "native");
                    if (nv.current)
                      nv.current.volumeIsNearestInterpolation = v === "native";
                  }}
                />
              </div>
              <p className="meta">
                Use a single-plane layout and expand the view to inspect detail.
                Native voxels show the source resolution; they do not add
                detail.
              </p>
              <div className="control">
                <label>Color map</label>
                <Choice
                  label="MRI color map"
                  value={selectedLayer.colormap}
                  options={[
                    "gray",
                    "warm",
                    "cool",
                    "hot",
                    "red",
                    "green",
                    "blue",
                    "viridis",
                    "plasma",
                  ].map((s) => [s, s[0].toUpperCase() + s.slice(1)])}
                  onChange={(v) => setLayer(selected, { colormap: v })}
                />
              </div>
              <div className="pair">
                <label className="meta">
                  Window width
                  <input
                    className="field"
                    aria-label="Window width"
                    type="number"
                    min="0.001"
                    value={Number(
                      (selectedLayer.max - selectedLayer.min).toFixed(3),
                    )}
                    onChange={(e) => {
                      const w = Number(e.target.value);
                      if (w > 0) {
                        const c = (selectedLayer.min + selectedLayer.max) / 2;
                        setLayer(selected, { min: c - w / 2, max: c + w / 2 });
                      }
                    }}
                  />
                </label>
                <label className="meta">
                  Level
                  <input
                    className="field"
                    aria-label="Window level"
                    type="number"
                    value={Number(
                      ((selectedLayer.min + selectedLayer.max) / 2).toFixed(3),
                    )}
                    onChange={(e) => {
                      const c = Number(e.target.value),
                        w = selectedLayer.max - selectedLayer.min;
                      if (Number.isFinite(c))
                        setLayer(selected, { min: c - w / 2, max: c + w / 2 });
                    }}
                  />
                </label>
              </div>
              <button
                className="btn small wide"
                style={{ marginTop: 10 }}
                onClick={() => {
                  const v = nv.current?.volumes.find((v) => v.id === selected);
                  if (v)
                    setLayer(selected, {
                      min: v.robustMin,
                      max: v.robustMax,
                    });
                }}
              >
                Auto contrast
              </button>
            </>
          )}
          <Range
            label="Gamma"
            min={0.2}
            max={3}
            step={0.05}
            value={gamma}
            digits={2}
            onChange={(v) => {
              setGamma(v);
              if (nv.current) nv.current.gamma = v;
            }}
          />
          <Range
            label="Zoom"
            min={0.5}
            max={4}
            step={0.05}
            value={zoom}
            unit="×"
            digits={2}
            onChange={(v) => {
              controller.current?.setZoom(v);
            }}
          />
        </div>
        <div className="panel-section">
          <p className="eyebrow">Slice navigation</p>
          {["Sagittal · X", "Coronal · Y", "Axial · Z"].map((label, i) => (
            <Range
              key={label}
              label={label}
              min={0}
              max={Math.max(1, dims[i] - 1)}
              value={Math.round(pos[i] * (dims[i] - 1))}
              onChange={(v) => move(i, v / Math.max(1, dims[i] - 1))}
            />
          ))}
          {selectedLayer && selectedLayer.frames > 1 && (
            <Range
              label="Time frame"
              min={0}
              max={selectedLayer.frames - 1}
              value={selectedLayer.frame}
              onChange={(v) => {
                nv.current?.setFrame4D(selected, v);
                sync();
              }}
            />
          )}
          <Range
            label="Playback speed"
            min={1}
            max={24}
            value={fps}
            unit=" fps"
            onChange={setFps}
          />
          <div className="switch-row">
            <span>Crosshair</span>
            <Switch
              aria-label="Crosshair visibility"
              checked={cross}
              onCheckedChange={(v) => {
                setCross(v);
                if (nv.current) {
                  nv.current.crosshairWidth = v
                    ? CROSSHAIR_WIDTH * devicePixelRatio
                    : 0;
                }
              }}
            />
          </div>
          <div className="switch-row">
            <span>Radiological orientation</span>
            <Switch
              aria-label="Radiological orientation"
              checked={radiological}
              onCheckedChange={(v) => {
                setRadiological(v);
                if (nv.current) nv.current.isRadiological = v;
              }}
            />
          </div>
          <div className="switch-row">
            <span>Scale ruler</span>
            <Switch
              aria-label="Scale ruler"
              checked={ruler}
              onCheckedChange={(v) => {
                setRuler(v);
                if (nv.current) {
                  nv.current.isRulerVisible = v;
                }
              }}
            />
          </div>
          <Range
            label="3D clipping plane"
            value={clip}
            min={-1}
            max={2}
            step={0.02}
            digits={2}
            onChange={(v) => {
              setClip(v);
              nv.current?.setClipPlane([v, 0, 0]);
            }}
          />
        </div>
        {caseContext ? (
          <div className="panel-section">
            <ScanAnnotations
              key={sceneLoads}
              getViewer={() => nv.current}
              ready={ready}
              source={annotationSource(caseContext.source)}
              name={caseContext.source.name}
              active={!comparing && active}
              onLocate={(slice) => setLayout(String(slice))}
            />
          </div>
        ) : (
          <div className="panel-section">
            <p className="eyebrow">Measurements & labels</p>
            <p className="hint">
              Distance: drag between two points. Angle: draw two connected
              lines. Results use physical millimetres from the image header.
            </p>
            {measurements.map((m, i) => (
              <div className="annotation" key={i}>
                <Ruler size={14} />
                <span>
                  {"distance" in m
                    ? `${m.distance.toFixed(2)} mm`
                    : `${m.angle.toFixed(1)}°`}
                </span>
                <button
                  className="btn small ghost"
                  onClick={() => {
                    const n = nv.current;
                    if (n) {
                      n.sliceType = m.sliceType;
                      setLayout(String(m.sliceType));
                      n.setCrosshairPos(
                        "distance" in m ? m.startMM : m.firstLineMM.start,
                      );
                    }
                  }}
                >
                  Locate
                </button>
              </div>
            ))}
            {measurements.length > 0 && (
              <div className="full-row" style={{ marginTop: 10 }}>
                <button
                  className="btn small"
                  onClick={() =>
                    downloadBlob(
                      JSON.stringify(measurements, null, 2),
                      "nmrview-measurements.json",
                    )
                  }
                >
                  <FileDown />
                  Export
                </button>
                <button
                  className="btn small"
                  onClick={() => {
                    nv.current?.clearAnnotations();
                  }}
                >
                  Clear
                </button>
              </div>
            )}
            <div className="control">
              <label>Drawing label</label>
              <Choice
                label="Drawing label"
                value={pen}
                options={[
                  ["1", "1 · Red"],
                  ["2", "2 · Green"],
                  ["3", "3 · Blue"],
                  ["4", "4 · Yellow"],
                ]}
                onChange={setPen}
              />
            </div>
            <Range
              label="Label opacity"
              value={drawOpacity * 100}
              unit="%"
              onChange={(v) => {
                setDrawOpacity(v / 100);
                if (nv.current) nv.current.drawOpacity = v / 100;
              }}
            />
            <div className="full-row">
              <button
                className="btn small"
                title="Undo drawing"
                onClick={() => nv.current?.drawUndo()}
              >
                <Undo2 />
                Undo
              </button>
              <button
                className="btn small"
                onClick={() =>
                  run("Exporting label map…", async () => {
                    if (!nv.current?.drawingVolume)
                      throw new Error("Draw a label on a slice first.");
                    await nv.current.saveDrawing("nmrview-labels.nii.gz");
                  })
                }
              >
                <Download />
                Labels
              </button>
            </div>
          </div>
        )}
        {selectedLayer && (
          <div className="panel-section">
            <p className="eyebrow">Acquisition metadata</p>
            <dl className="info-grid">
              <dt>Matrix</dt>
              <dd>{selectedLayer.dims.join(" × ")}</dd>
              <dt>Voxel size</dt>
              <dd>
                {selectedLayer.spacing
                  .map((v) => Math.abs(v).toFixed(1))
                  .join(" × ")}
              </dd>
              <dt>Spacing units</dt>
              <dd>mm*</dd>
              <dt>Frames</dt>
              <dd>{selectedLayer.frames}</dd>
            </dl>
            <p className="hint">
              *Verify physical units and orientation against the original
              acquisition before using measurements.
            </p>
          </div>
        )}
      </aside>
      <Dialog open={showImport} onOpenChange={setShowImport}>
        <DialogContent>
          <DialogTitle>Import MRI scans</DialogTitle>
          <DialogDescription>
            Files are read locally. Select a complete series for DICOM.
          </DialogDescription>
          <div className="dialog-body">
            <RepositoryBrowser
              key={
                assistantRecord
                  ? `${assistantRecord.provider}:${assistantRecord.id}`
                  : "manual"
              }
              initialRecord={assistantRecord}
              mode="mri"
              onDocumentation={setDocumentation}
              onCollection={(value) => {
                setCollection(value);
                setDocumentation(value.documentation);
                setShowImport(false);
                setExpanded(false);
                setComparing(true);
                setPlaying(false);
              }}
              onLoad={async (files, _source, replace) => {
                const ok = await importFiles(files, replace);
                if (!ok)
                  throw new Error(
                    "Scan import failed. The previously displayed images have not been replaced.",
                  );
              }}
            />
            <div className="data-choice">
              <h3>Volumes or DICOM files</h3>
              <p>
                NIfTI .nii / .nii.gz, NRRD, MGH/MGZ, or multiple DICOM slices.
                Up to 512 MB per import.
              </p>
              <button
                className="btn primary"
                disabled={!ready || !!busy}
                onClick={() => files.current?.click()}
              >
                <Plus />
                Choose files
              </button>
              <button
                className="btn"
                style={{ marginLeft: 8 }}
                disabled={!ready || !!busy}
                onClick={() => folder.current?.click()}
              >
                <FolderOpen />
                DICOM folder
              </button>
            </div>
            <p>
              The first scan becomes the base volume. Later imports become
              layers unless you replace the study. Use aligned scans from the same subject; overlays
              are not automatically registered.
            </p>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
function TOOL_LABEL(id: string) {
  return TOOLS.find((t) => t.id === id)?.label || id;
}
