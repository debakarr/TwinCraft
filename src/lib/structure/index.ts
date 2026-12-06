export {
  parseStructure,
  type StructureEntry,
  type StructureNode,
  type StructureParseError,
  type StructureParseOptions,
  type StructureParseResult,
} from "./parse";
export {
  compareStructures,
  formatPath,
  formatStructureReport,
  nodeToValue,
  previewNode,
  type ArrayMatchMode,
  type PathSegment,
  type StructureChange,
  type StructureChangeKind,
  type StructureCompareOptions,
  type StructureCompareResult,
  type StructureSummary,
} from "./diff";

export { parseYamlStructure } from "./yaml";

import { compareStructures, type StructureCompareOptions, type StructureCompareResult } from "./diff";
import { parseStructure, type StructureParseError, type StructureParseResult } from "./parse";
import { parseYamlStructure } from "./yaml";

export type StructureLanguage = "json" | "yaml";

const JSON_EXT = /\.(json|jsonc|json5|geojson|webmanifest|har|ipynb)$/i;
const YAML_EXT = /\.(ya?ml)$/i;

/**
 * Which structured language a document is in, from its path first and its
 * detected grammar second. Returns null when the structure compare does not
 * apply (TOML, Ruby and friends share the YAML grammar but are not YAML).
 */
export function structureLanguageFor(
  path: string | undefined,
  grammarId?: string
): StructureLanguage | null {
  const name = (path ?? "").replace(/[?#].*$/, "");
  if (YAML_EXT.test(name)) return "yaml";
  if (JSON_EXT.test(name)) return "json";
  return grammarId === "json" ? "json" : null;
}

export function parseStructuredText(text: string, language: StructureLanguage): StructureParseResult {
  return language === "yaml" ? parseYamlStructure(text) : parseStructure(text, { allowComments: true });
}

export type StructuredTextResult =
  | { ok: true; result: StructureCompareResult; duplicateKeys: { left: string[]; right: string[] } }
  | { ok: false; side: "left" | "right"; language: StructureLanguage; error: StructureParseError };

export interface StructuredTextOptions extends StructureCompareOptions {
  /** Accept JSONC comments and trailing commas in JSON input (default false). */
  allowComments?: boolean;
  leftLanguage?: StructureLanguage;
  rightLanguage?: StructureLanguage;
}

/**
 * Parse both documents and compare them by path. Each side may be JSON or
 * YAML, so a JSON config can be checked against its YAML twin.
 */
export function compareStructuredText(
  leftText: string,
  rightText: string,
  options: StructuredTextOptions = {}
): StructuredTextResult {
  const { allowComments, leftLanguage = "json", rightLanguage = "json", ...compareOptions } = options;
  const parse = (text: string, language: StructureLanguage) =>
    language === "yaml" ? parseYamlStructure(text) : parseStructure(text, { allowComments });
  const left = parse(leftText, leftLanguage);
  if (!left.ok) return { ok: false, side: "left", language: leftLanguage, error: left.error };
  const right = parse(rightText, rightLanguage);
  if (!right.ok) return { ok: false, side: "right", language: rightLanguage, error: right.error };
  return {
    ok: true,
    result: compareStructures(left.root, right.root, compareOptions),
    duplicateKeys: { left: left.duplicateKeys, right: right.duplicateKeys },
  };
}
