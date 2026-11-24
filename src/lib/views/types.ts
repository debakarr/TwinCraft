import type { ComponentType } from "react";
import type { ComparisonRules } from "@/lib/compare/rules";
import type { FileFormat, ViewKind } from "@/lib/formats/registry";

export type { ViewKind };

export type InputSlot = "left" | "right" | "base" | "center" | "output";

export type InputKind = "file" | "folder" | "either";

export interface ViewInputSpec {
  slot: InputSlot;
  label: string;
  kind: InputKind;
  required: boolean;
}

export interface SessionInput {
  slot: InputSlot;
  /** Provider-qualified path, e.g. "local:///Users/me/a.ts", "zip://...", "mem://...". */
  path: string;
  /** Display name, kept even if the path is a temporary handle key. */
  displayName: string;
  /** Optional kind hint when known from picker/provider. */
  kind?: "file" | "folder";
}

export interface SessionDescriptor {
  id: string;
  view: ViewKind;
  inputs: Partial<Record<InputSlot, SessionInput>>;
  formatId?: string;
  rules?: Partial<ComparisonRules>;
  /** View-specific, JSON-serializable state (scroll position, display mode, etc.). */
  options?: Record<string, unknown>;
  readOnly?: boolean;
  title?: string;
  createdAt: number;
}

export interface ViewProps {
  session: SessionDescriptor;
  onUpdateSession(patch: Partial<SessionDescriptor>): void;
  /** Push a child session onto the navigation stack. */
  onOpen(session: SessionDescriptor): void;
}

export interface ViewResolveContext {
  inputs: Partial<Record<InputSlot, SessionInput>>;
  formats: Partial<Record<InputSlot, FileFormat>>;
  explicitView?: ViewKind;
  /** Optional leading bytes of the primary file input for content fallback. */
  sample?: Uint8Array;
}

export interface ViewAcceptResult {
  ok: boolean;
  reason?: string;
}

export interface ViewDefinition {
  kind: ViewKind;
  label: string;
  description: string;
  /** Lucide icon name; resolved by the UI, not the registry. */
  icon: string;
  /** Optional accent color token for badges/tiles. */
  color?: string;
  inputs: ViewInputSpec[];
  /** Whether this view renders as a tile on the Home screen. */
  showOnHome?: boolean;
  /** Disabled/stub views are hidden from `listViews()` by default. */
  enabled?: boolean;
  /** Whether this view can be created for the given resolved inputs. */
  accepts(ctx: ViewResolveContext): boolean;
  /** Optional actionable validation reason when `accepts` returns false. */
  validate?(ctx: ViewResolveContext): ViewAcceptResult;
  /** Lazy import so the home screen does not bundle every view. */
  load(): Promise<{ default: ComponentType<ViewProps> }>;
}

export interface NavigationState {
  stack: SessionDescriptor[];
  index: number;
}
