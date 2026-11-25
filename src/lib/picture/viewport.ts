/**
 * Pure zoom/pan/rotate/flip math for the picture canvas.
 *
 * view = Translate(vw/2 + pan) · Scale(zoom) · Rotate(θ) · Flip(sx, sy) · Translate(-W/2, -H/2)
 * Matrices use the canvas `setTransform(a, b, c, d, e, f)` convention.
 */
import type { PictureTransform } from "./types";

export interface ViewState {
  /** When true the zoom is derived from the view size and pan is ignored. */
  fit: boolean;
  zoom: number;
  panX: number;
  panY: number;
}

export interface Size {
  w: number;
  h: number;
}

export type Matrix = [number, number, number, number, number, number];

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 32;
export const IDENTITY_TRANSFORM: PictureTransform = { rotation: 0, flipH: false, flipV: false };
export const FIT_STATE: ViewState = { fit: true, zoom: 1, panX: 0, panY: 0 };

export function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

function mul(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

export function rotatedSize(img: Size, t: PictureTransform): Size {
  return t.rotation === 90 || t.rotation === 270 ? { w: img.h, h: img.w } : img;
}

export function fitZoom(img: Size, view: Size, t: PictureTransform): number {
  const r = rotatedSize(img, t);
  if (r.w <= 0 || r.h <= 0 || view.w <= 0 || view.h <= 0) return 1;
  return clampZoom(Math.min(view.w / r.w, view.h / r.h));
}

/** Resolve `fit` into explicit zoom/pan. */
export function effectiveState(s: ViewState, img: Size, view: Size, t: PictureTransform): ViewState {
  return s.fit ? { fit: false, zoom: fitZoom(img, view, t), panX: 0, panY: 0 } : s;
}

export function viewMatrix(s: ViewState, img: Size, view: Size, t: PictureTransform): Matrix {
  const e = effectiveState(s, img, view, t);
  const rad = (t.rotation * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad));
  const sin = Math.round(Math.sin(rad));
  let m: Matrix = [1, 0, 0, 1, view.w / 2 + e.panX, view.h / 2 + e.panY];
  m = mul(m, [e.zoom, 0, 0, e.zoom, 0, 0]);
  m = mul(m, [cos, sin, -sin, cos, 0, 0]);
  m = mul(m, [t.flipH ? -1 : 1, 0, 0, t.flipV ? -1 : 1, 0, 0]);
  return mul(m, [1, 0, 0, 1, -img.w / 2, -img.h / 2]);
}

export function imageToView(m: Matrix, x: number, y: number): { x: number; y: number } {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

export function viewToImage(m: Matrix, vx: number, vy: number): { x: number; y: number } {
  const det = m[0] * m[3] - m[1] * m[2];
  const dx = vx - m[4];
  const dy = vy - m[5];
  return { x: (m[3] * dx - m[2] * dy) / det, y: (-m[1] * dx + m[0] * dy) / det };
}

/** Zoom by `factor` keeping the view point (vx, vy) fixed. */
export function zoomAt(
  s: ViewState,
  factor: number,
  vx: number,
  vy: number,
  img: Size,
  view: Size,
  t: PictureTransform
): ViewState {
  const e = effectiveState(s, img, view, t);
  const zoom = clampZoom(e.zoom * factor);
  const k = zoom / e.zoom;
  const cx = view.w / 2;
  const cy = view.h / 2;
  return {
    fit: false,
    zoom,
    panX: vx - cx - k * (vx - cx - e.panX),
    panY: vy - cy - k * (vy - cy - e.panY),
  };
}

/** Pan so that image point (x, y) sits at the view centre. */
export function centerOn(
  s: ViewState,
  x: number,
  y: number,
  img: Size,
  view: Size,
  t: PictureTransform
): ViewState {
  const e = effectiveState(s, img, view, t);
  const at = imageToView(viewMatrix({ ...e, panX: 0, panY: 0 }, img, view, t), x, y);
  return { ...e, fit: false, panX: view.w / 2 - at.x, panY: view.h / 2 - at.y };
}

export function rotateTransform(t: PictureTransform): PictureTransform {
  return { ...t, rotation: ((t.rotation + 90) % 360) as PictureTransform["rotation"] };
}
