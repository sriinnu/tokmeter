import { Minus, Plus, RotateCcw, RotateCw, Undo2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as THREE from "three";
import { EmptyState } from "../components/states.js";
import { Button } from "../components/ui/button.js";
import type { Matrix } from "../lib/series.js";
import type { ResolvedTheme } from "../lib/theme.js";
import { type BarFieldPalette, type BarFieldScene, createBarField, readPalette } from "./scene.js";

interface HoveredCell {
  row: number;
  col: number;
}

export interface BarField3DProps {
  matrix: Matrix;
  label: string;
  rowLabel: (row: string) => string;
  colLabel: (col: string) => string;
  formatValue: (value: number) => string;
  theme: ResolvedTheme;
  reducedMotion: boolean;
  /** Label every Nth column along the front edge. */
  colEvery: number;
  /** Changes only when the view's grid footprint/mode changes (not on 15s data polls). */
  viewKey?: string;
}

const ROTATE_STEP = Math.PI / 12;

/**
 * Instanced bar field: one box per matrix cell, height linear in value and
 * colour on the same sequential ramp as the 2D grid. Rendering is on demand —
 * only while the camera moves — so an idle view costs nothing.
 */
export default function BarField3D({
  matrix,
  label,
  rowLabel,
  colLabel,
  formatValue,
  theme,
  reducedMotion,
  colEvery,
  viewKey,
}: BarField3DProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<BarFieldScene | null>(null);
  const scheduleRef = useRef<(() => void) | null>(null);
  const syncLabelsRef = useRef<(() => void) | null>(null);
  const paletteRef = useRef<BarFieldPalette | null>(null);
  const litRef = useRef(-1);
  const hoveredCellRef = useRef<HoveredCell | null>(null);
  const hoverCoordsRef = useRef({ x: 0, y: 0 });
  const prevViewKeyRef = useRef(viewKey);
  const mountedOnceRef = useRef(false);

  const matrixRef = useRef(matrix);
  const rowLabelRef = useRef(rowLabel);
  const colLabelRef = useRef(colLabel);
  const colEveryRef = useRef(colEvery);
  matrixRef.current = matrix;
  rowLabelRef.current = rowLabel;
  colLabelRef.current = colLabel;
  colEveryRef.current = colEvery;

  const [hoveredCell, setHoveredCell] = useState<HoveredCell | null>(null);
  const [failed, setFailed] = useState(false);

  const positionTooltip = useCallback((x: number, y: number) => {
    const el = tooltipRef.current;
    const host = hostRef.current;
    if (!el || !host) return;
    const width = el.offsetWidth || 224;
    const maxLeft = Math.max(4, host.clientWidth - width - 4);
    const left = Math.min(Math.max(4, x + 12), maxLeft);
    const top = Math.max(y - 52, 4);
    el.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }, []);

  useLayoutEffect(() => {
    if (hoveredCell) {
      positionTooltip(hoverCoordsRef.current.x, hoverCoordsRef.current.y);
    }
  }, [hoveredCell, positionTooltip]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: renderer/controls/camera are created once on mount; matrix/theme updates go through scene.update()
  useEffect(() => {
    const host = hostRef.current;
    const labelHost = labelsRef.current;
    if (!host || !labelHost) return;

    let field: BarFieldScene;
    const palette = readPalette(document.documentElement);
    paletteRef.current = palette;
    try {
      field = createBarField(host, matrixRef.current, palette, { reducedMotion });
    } catch {
      setFailed(true);
      return;
    }
    sceneRef.current = field;
    const { camera, controls } = field;

    // Axis labels are DOM text projected from 3D anchors, so they stay crisp
    // and readable at any zoom instead of being baked into textures.
    let anchors: Array<{ el: HTMLElement; at: THREE.Vector3; isRow: boolean }> = [];
    const syncLabels = () => {
      const currentMatrix = matrixRef.current;
      const layout = field.layout;
      const stride = Math.max(1, colEveryRef.current);
      labelHost.replaceChildren();
      anchors = [];
      const addLabel = (text: string, at: THREE.Vector3, className: string, isRow: boolean) => {
        const el = document.createElement("span");
        el.textContent = text;
        el.className = className;
        labelHost.appendChild(el);
        anchors.push({ el, at, isRow });
      };
      currentMatrix.rows.forEach((row, r) => {
        addLabel(
          rowLabelRef.current(row),
          new THREE.Vector3(-0.6, 0, (r + 0.5) * layout.zStep),
          "absolute left-0 top-0 max-w-36 -translate-x-full -translate-y-1/2 truncate whitespace-nowrap text-[11px] text-muted-foreground",
          true
        );
      });
      currentMatrix.cols.forEach((col, c) => {
        if (c % stride !== 0) return;
        addLabel(
          colLabelRef.current(col),
          new THREE.Vector3((c + 0.5) * layout.xStep, 0, layout.depth + 0.8),
          "absolute left-0 top-0 -translate-x-1/2 whitespace-nowrap text-[10px] text-muted-foreground",
          false
        );
      });
    };
    syncLabelsRef.current = syncLabels;
    syncLabels();

    const projected = new THREE.Vector3();
    const placeLabels = () => {
      const { clientWidth: w, clientHeight: h } = host;
      const placed: Array<{ left: number; top: number; right: number; bottom: number }> = [];
      for (const { el, at, isRow } of anchors) {
        projected.copy(at).project(camera);
        const visible =
          projected.z < 1 && Math.abs(projected.x) <= 1.05 && Math.abs(projected.y) <= 1.05;
        if (!visible) {
          el.style.display = "none";
          continue;
        }
        const px = ((projected.x + 1) / 2) * w;
        const py = ((1 - projected.y) / 2) * h;
        el.style.display = "";
        el.style.transform = `translate(${px}px, ${py}px)`;
        const lw = el.offsetWidth;
        const lh = el.offsetHeight;
        const left = isRow ? px - lw : px - lw / 2;
        const top = isRow ? py - lh / 2 : py;
        const rect = { left, top, right: left + lw, bottom: top + lh };
        const overlaps = placed.some(
          (b) =>
            rect.left < b.right + 4 &&
            rect.right + 4 > b.left &&
            rect.top < b.bottom + 2 &&
            rect.bottom + 2 > b.top
        );
        if (overlaps) {
          el.style.display = "none";
        } else {
          placed.push(rect);
        }
      }
    };

    let dirty = true;
    let frame = 0;
    const draw = () => {
      field.render();
      placeLabels();
    };
    const tick = () => {
      frame = 0;
      // update() returns true while damping is still settling the camera.
      const damping = controls.update();
      if (damping || dirty) {
        dirty = false;
        draw();
      }
      if (damping || dirty) {
        frame = requestAnimationFrame(tick);
      }
    };
    const schedule = () => {
      dirty = true;
      if (frame === 0) {
        frame = requestAnimationFrame(tick);
      }
    };
    scheduleRef.current = schedule;
    const onChange = () => {
      schedule();
    };
    controls.addEventListener("change", onChange);

    let framed = false;
    const resize = () => {
      field.resize(host.clientWidth, host.clientHeight);
      // Frame once the real aspect is known; later resizes keep the user's view.
      if (!framed && host.clientWidth > 0) {
        framed = true;
        field.resetView();
      }
      schedule();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const restore = () => {
      if (litRef.current >= 0) {
        const base = field.colorOf(litRef.current);
        if (base) {
          field.mesh.setColorAt(litRef.current, base);
          if (field.mesh.instanceColor) field.mesh.instanceColor.needsUpdate = true;
        }
        litRef.current = -1;
        schedule();
      }
    };
    const onMove = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      pointer.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -((event.clientY - rect.top) / rect.height) * 2 + 1
      );
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObject(field.mesh, false)[0];
      if (hit?.instanceId === undefined) {
        restore();
        if (hoveredCellRef.current !== null) {
          hoveredCellRef.current = null;
          setHoveredCell(null);
        }
        return;
      }
      if (hit.instanceId !== litRef.current) {
        restore();
        const activePalette = paletteRef.current ?? palette;
        const base = field.colorOf(hit.instanceId);
        if (base) {
          litRef.current = hit.instanceId;
          field.mesh.setColorAt(litRef.current, base.clone().lerp(activePalette.highlight, 0.45));
          if (field.mesh.instanceColor) field.mesh.instanceColor.needsUpdate = true;
          schedule();
        }
      }
      const [row, col] = field.cellOf(hit.instanceId);
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      hoverCoordsRef.current = { x, y };
      positionTooltip(x, y);
      if (hoveredCellRef.current?.row !== row || hoveredCellRef.current?.col !== col) {
        hoveredCellRef.current = { row, col };
        setHoveredCell({ row, col });
      }
    };
    const onLeave = () => {
      restore();
      if (hoveredCellRef.current !== null) {
        hoveredCellRef.current = null;
        setHoveredCell(null);
      }
    };
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerleave", onLeave);

    return () => {
      cancelAnimationFrame(frame);
      scheduleRef.current = null;
      syncLabelsRef.current = null;
      observer.disconnect();
      controls.removeEventListener("change", onChange);
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", onLeave);
      labelHost.replaceChildren();
      litRef.current = -1;
      hoveredCellRef.current = null;
      field.dispose();
      sceneRef.current = null;
      mountedOnceRef.current = false;
    };
  }, []);

  // Update matrix data, palette, labels, and motion settings in place without
  // recreating the WebGL context or resetting the camera on background polls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: theme is a palette refresh trigger
  useEffect(() => {
    const field = sceneRef.current;
    if (!field) return;
    if (!mountedOnceRef.current) {
      mountedOnceRef.current = true;
      prevViewKeyRef.current = viewKey;
      return;
    }

    const shouldResetCamera = viewKey !== prevViewKeyRef.current;
    prevViewKeyRef.current = viewKey;

    const palette = readPalette(document.documentElement);
    paletteRef.current = palette;
    litRef.current = -1;
    if (hoveredCellRef.current) {
      const rowValid = hoveredCellRef.current.row < matrix.rows.length;
      const colValid = hoveredCellRef.current.col < matrix.cols.length;
      if (!rowValid || !colValid) {
        hoveredCellRef.current = null;
        setHoveredCell(null);
      }
    }

    field.update(matrix, palette, { reducedMotion, resetCamera: shouldResetCamera });
    syncLabelsRef.current?.();
    scheduleRef.current?.();
  }, [matrix, theme, reducedMotion, rowLabel, colLabel, colEvery, viewKey]);

  if (failed) {
    return (
      <EmptyState
        art="no-webgl"
        title="3D couldn’t start"
        message="WebGL could not start in this browser. The grid below shows the same data."
      />
    );
  }

  const value = hoveredCell ? matrix.values[hoveredCell.row]?.[hoveredCell.col] : undefined;
  const nudge = (dTheta: number, dPhi: number, zoom: number) => {
    sceneRef.current?.orbit(dTheta, dPhi, zoom);
    scheduleRef.current?.();
  };

  return (
    <div className="grid gap-2">
      <div className="relative overflow-hidden rounded-lg border bg-card">
        <div
          ref={hostRef}
          // An application region: focusable, and arrow keys pan the camera.
          role="application"
          aria-roledescription="3D bar chart"
          aria-label={label}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: focus is what lets arrow keys pan the camera
          tabIndex={0}
          className="h-[min(62vh,520px)] min-h-72 w-full cursor-grab outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing"
        />
        <div ref={labelsRef} aria-hidden className="pointer-events-none absolute inset-0" />
        {hoveredCell && value !== undefined && (
          <div
            ref={tooltipRef}
            className="pointer-events-none absolute top-0 left-0 z-10 min-w-36 max-w-56 rounded-md border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
          >
            <div className="truncate font-medium">{rowLabel(matrix.rows[hoveredCell.row])}</div>
            <div className="truncate text-muted-foreground">
              {colLabel(matrix.cols[hoveredCell.col])}
            </div>
            <div className="num mt-0.5 font-semibold">
              {value > 0 ? formatValue(value) : "No usage"}
            </div>
          </div>
        )}
      </div>
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="toolbar"
        aria-label="3D view controls"
      >
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Rotate left"
          onClick={() => nudge(-ROTATE_STEP, 0, 1)}
        >
          <RotateCcw aria-hidden />
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Rotate right"
          onClick={() => nudge(ROTATE_STEP, 0, 1)}
        >
          <RotateCw aria-hidden />
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Zoom in"
          onClick={() => nudge(0, 0, 0.85)}
        >
          <Plus aria-hidden />
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Zoom out"
          onClick={() => nudge(0, 0, 1 / 0.85)}
        >
          <Minus aria-hidden />
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            sceneRef.current?.resetView();
            scheduleRef.current?.();
          }}
        >
          <Undo2 aria-hidden /> Reset view
        </Button>
        <span className="text-xs text-muted-foreground">
          Drag to orbit · scroll to zoom · focus the view and use arrow keys to pan
        </span>
      </div>
    </div>
  );
}
