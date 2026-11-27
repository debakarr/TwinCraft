/**
 * Safe expression tokenizer, Pratt parser, static validator, and bounded evaluator (#27).
 *
 * Security & resource guarantees:
 * - Zero `eval`, zero `new Function`, zero prototype/constructor traversal.
 * - Strictly read-only property access along validated prefixes (`steps.<id>.*`,
 *   `run.*`, `env.<NAME>`, `recipe.*`, `vars.*`).
 * - Bounded input length, AST depth, node count, regex length, and backtracking check.
 * - Enforces a configurable evaluation time budget (default 10 ms).
 */
import { isPotentiallyBacktrackingRegex } from "@/lib/search/compile";

export const MAX_EXPRESSION_LENGTH = 1_024;
export const MAX_EXPRESSION_DEPTH = 16;
export const MAX_EXPRESSION_NODES = 128;
export const MAX_EXPRESSION_REGEX_LENGTH = 256;
export const DEFAULT_EXPRESSION_BUDGET_MS = 10;

const BLOCKED_PROPERTY_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export type ExprLiteralValue = string | number | boolean | null;

export type ExprNode =
  | { kind: "literal"; value: ExprLiteralValue }
  | { kind: "ref"; path: string[] }
  | { kind: "unary"; op: "!" | "-"; arg: ExprNode }
  | { kind: "binary"; op: BinaryOp; left: ExprNode; right: ExprNode }
  | { kind: "call"; name: BuiltinFnName; args: ExprNode[] };

export type BinaryOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "&&"
  | "||"
  | "+"
  | "-"
  | "*"
  | "/";

export type BuiltinFnName =
  | "contains"
  | "startsWith"
  | "endsWith"
  | "matches"
  | "count"
  | "sum"
  | "min"
  | "max";

const BUILTIN_FUNCTIONS: Readonly<Record<BuiltinFnName, { minArgs: number; maxArgs: number }>> = {
  contains: { minArgs: 2, maxArgs: 2 },
  startsWith: { minArgs: 2, maxArgs: 2 },
  endsWith: { minArgs: 2, maxArgs: 2 },
  matches: { minArgs: 2, maxArgs: 2 },
  count: { minArgs: 1, maxArgs: 1 },
  sum: { minArgs: 1, maxArgs: 32 },
  min: { minArgs: 1, maxArgs: 32 },
  max: { minArgs: 1, maxArgs: 32 },
};

const VALID_RUN_FIELDS = new Set(["date", "id", "timestamp", "dryRun"]);
const VALID_RECIPE_FIELDS = new Set(["name", "version", "description"]);

/** Known top-level step result fields per action for static path validation. */
const COMMON_STEP_FIELDS = new Set([
  "id",
  "action",
  "status",
  "dryRun",
  "durationMs",
  "warnings",
  "error",
]);

const ACTION_STEP_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  compare: new Set([
    ...COMMON_STEP_FIELDS,
    "mode",
    "summary",
    "entries",
    "formats",
    "totalEntries",
    "truncated",
    "left",
    "right",
  ]),
  filter: new Set([
    ...COMMON_STEP_FIELDS,
    "summary",
    "entries",
    "matched",
    "total",
    "left",
    "right",
  ]),
  copy: new Set([...COMMON_STEP_FIELDS, "summary", "operations", "direction", "planned"]),
  move: new Set([...COMMON_STEP_FIELDS, "summary", "operations", "direction", "planned"]),
  delete: new Set([...COMMON_STEP_FIELDS, "summary", "operations", "side", "planned"]),
  sync: new Set([
    ...COMMON_STEP_FIELDS,
    "preset",
    "executed",
    "summary",
    "operations",
    "plan",
    "verifyDrift",
  ]),
  merge: new Set([...COMMON_STEP_FIELDS, "summary", "outputPath", "wroteOutput", "degraded"]),
  snapshot: new Set([...COMMON_STEP_FIELDS, "operation", "summary", "drifted", "ok", "outputPath", "diffs"]),
  patch: new Set([...COMMON_STEP_FIELDS, "summary", "strip", "files", "rejects"]),
  report: new Set([...COMMON_STEP_FIELDS, "format", "include", "outputPath", "summary", "content"]),
};

interface Token {
  kind: "number" | "string" | "ident" | "op" | "lparen" | "rparen" | "comma" | "dot";
  value: string;
  pos: number;
}

export class ExpressionError extends Error {
  readonly code: "ERR_EXPR_SYNTAX" | "ERR_EXPR_VALIDATION" | "ERR_EXPR_RUNTIME" | "ERR_EXPR_TIMEOUT";

  constructor(
    code: "ERR_EXPR_SYNTAX" | "ERR_EXPR_VALIDATION" | "ERR_EXPR_RUNTIME" | "ERR_EXPR_TIMEOUT",
    message: string
  ) {
    super(message);
    this.name = "ExpressionError";
    this.code = code;
  }
}

function tokenizeExpression(input: string): Token[] {
  if (input.length > MAX_EXPRESSION_LENGTH) {
    throw new ExpressionError(
      "ERR_EXPR_SYNTAX",
      `Expression exceeds maximum length of ${MAX_EXPRESSION_LENGTH} characters.`
    );
  }
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", pos: i++ });
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", pos: i++ });
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", value: ",", pos: i++ });
      continue;
    }
    if (ch === ".") {
      tokens.push({ kind: "dot", value: ".", pos: i++ });
      continue;
    }

    const two = input.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "&&" || two === "||") {
      tokens.push({ kind: "op", value: two, pos: i });
      i += 2;
      continue;
    }
    if (ch === "<" || ch === ">" || ch === "!" || ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch, pos: i++ });
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i++;
      let value = "";
      let closed = false;
      while (i < input.length) {
        const c = input[i];
        if (c === "\\") {
          if (i + 1 >= input.length) {
            throw new ExpressionError("ERR_EXPR_SYNTAX", `Dangling escape in string at position ${i}.`);
          }
          const next = input[i + 1];
          if (next === "n") value += "\n";
          else if (next === "r") value += "\r";
          else if (next === "t") value += "\t";
          else value += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        value += c;
        i += 1;
      }
      if (!closed) {
        throw new ExpressionError("ERR_EXPR_SYNTAX", `Unterminated string literal at position ${start}.`);
      }
      tokens.push({ kind: "string", value, pos: start });
      continue;
    }

    if (/\d/.test(ch)) {
      const start = i;
      let seenDot = false;
      while (i < input.length) {
        const c = input[i];
        if (/\d/.test(c)) {
          i += 1;
        } else if (c === "." && !seenDot && i + 1 < input.length && /\d/.test(input[i + 1])) {
          seenDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const rawNum = input.slice(start, i);
      const parsed = Number(rawNum);
      if (!Number.isFinite(parsed)) {
        throw new ExpressionError("ERR_EXPR_SYNTAX", `Invalid numeric literal "${rawNum}" at position ${start}.`);
      }
      tokens.push({ kind: "number", value: rawNum, pos: start });
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < input.length && /[a-zA-Z0-9_-]/.test(input[i])) {
        // Hyphens are allowed inside step IDs after `steps.`, e.g. `steps.my-step.summary`,
        // but stop before `-` when it is not followed by an identifier char or when it's subtraction.
        if (input[i] === "-") {
          const prev = tokens[tokens.length - 1];
          const inStepsId =
            tokens.length >= 2 &&
            prev?.kind === "dot" &&
            tokens[tokens.length - 2]?.kind === "ident" &&
            tokens[tokens.length - 2]?.value === "steps";
          if (!inStepsId) break;
        }
        i += 1;
      }
      tokens.push({ kind: "ident", value: input.slice(start, i), pos: start });
      continue;
    }

    throw new ExpressionError(
      "ERR_EXPR_SYNTAX",
      `Unexpected character "${ch}" at position ${i}.`
    );
  }

  return tokens;
}

const PRECEDENCE: Readonly<Record<BinaryOp, number>> = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  "<": 4,
  "<=": 4,
  ">": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
};

const PREFIX_PRECEDENCE = 7;

/**
 * Strip optional outer `${ ... }` wrapper OR inline `${ref}` wrappers inside an expression
 * (e.g. `"${steps.scan.summary.different} > 0"` -> `"steps.scan.summary.different > 0"`).
 */
export function unwrapExpressionBraces(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("${") && trimmed.endsWith("}")) {
    let depth = 0;
    let inQuote: string | null = null;
    for (let i = 0; i < trimmed.length; i++) {
      const c = trimmed[i];
      if (inQuote) {
        if (c === "\\" && i + 1 < trimmed.length) {
          i += 1;
          continue;
        }
        if (c === inQuote) inQuote = null;
        continue;
      }
      if (c === '"' || c === "'") {
        inQuote = c;
        continue;
      }
      if (c === "$" && trimmed[i + 1] === "{") {
        depth += 1;
        i += 1;
        continue;
      }
      if (c === "{") {
        depth += 1;
        continue;
      }
      if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          if (i === trimmed.length - 1) {
            return trimmed.slice(2, -1).trim();
          }
          break;
        }
      }
    }
  }

  // Unwrap inline `${...}` placeholders outside string literals
  let out = "";
  let i = 0;
  let inQuote: string | null = null;
  while (i < trimmed.length) {
    const c = trimmed[i];
    if (inQuote) {
      if (c === "\\" && i + 1 < trimmed.length) {
        out += trimmed.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === inQuote) inQuote = null;
      out += c;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      inQuote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === "$" && trimmed[i + 1] === "{") {
      const end = trimmed.indexOf("}", i + 2);
      if (end < 0) {
        throw new ExpressionError("ERR_EXPR_SYNTAX", `Unclosed '\${' at position ${i}.`);
      }
      const inner = trimmed.slice(i + 2, end).trim();
      if (!inner) {
        throw new ExpressionError("ERR_EXPR_SYNTAX", `Empty '\${}' at position ${i}.`);
      }
      out += `(${inner})`;
      i = end + 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

export function parseExpression(rawInput: string): ExprNode {
  const source = unwrapExpressionBraces(rawInput);
  if (!source) {
    throw new ExpressionError("ERR_EXPR_SYNTAX", "Expression cannot be empty.");
  }
  const tokens = tokenizeExpression(source);
  if (tokens.length === 0) {
    throw new ExpressionError("ERR_EXPR_SYNTAX", "Expression cannot be empty.");
  }

  let pos = 0;
  let nodeCount = 0;

  const trackNode = <T extends ExprNode>(node: T, depth: number): T => {
    nodeCount += 1;
    if (nodeCount > MAX_EXPRESSION_NODES) {
      throw new ExpressionError(
        "ERR_EXPR_SYNTAX",
        `Expression exceeds maximum node count (${MAX_EXPRESSION_NODES}).`
      );
    }
    if (depth > MAX_EXPRESSION_DEPTH) {
      throw new ExpressionError(
        "ERR_EXPR_SYNTAX",
        `Expression exceeds maximum nesting depth (${MAX_EXPRESSION_DEPTH}).`
      );
    }
    return node;
  };

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseExpr = (minBp: number, depth: number): ExprNode => {
    if (depth > MAX_EXPRESSION_DEPTH) {
      throw new ExpressionError(
        "ERR_EXPR_SYNTAX",
        `Expression exceeds maximum nesting depth (${MAX_EXPRESSION_DEPTH}).`
      );
    }
    let left = parsePrefix(depth);

    while (true) {
      const tok = peek();
      if (!tok || tok.kind !== "op") break;
      const op = tok.value as BinaryOp;
      const bp = PRECEDENCE[op];
      if (bp === undefined || bp < minBp) break;
      consume();
      const right = parseExpr(bp + 1, depth + 1);
      left = trackNode({ kind: "binary", op, left, right }, depth);
    }

    return left;
  };

  const parsePrefix = (depth: number): ExprNode => {
    const tok = peek();
    if (!tok) {
      throw new ExpressionError("ERR_EXPR_SYNTAX", "Unexpected end of expression.");
    }

    if (tok.kind === "op" && (tok.value === "!" || tok.value === "-")) {
      consume();
      const arg = parseExpr(PREFIX_PRECEDENCE, depth + 1);
      return trackNode({ kind: "unary", op: tok.value, arg }, depth);
    }

    if (tok.kind === "lparen") {
      consume();
      const inner = parseExpr(0, depth + 1);
      const close = peek();
      if (!close || close.kind !== "rparen") {
        throw new ExpressionError("ERR_EXPR_SYNTAX", `Missing ')' for '(' at position ${tok.pos}.`);
      }
      consume();
      return inner;
    }

    if (tok.kind === "number") {
      consume();
      return trackNode({ kind: "literal", value: Number(tok.value) }, depth);
    }

    if (tok.kind === "string") {
      consume();
      return trackNode({ kind: "literal", value: tok.value }, depth);
    }

    if (tok.kind === "ident") {
      consume();
      if (tok.value === "true") return trackNode({ kind: "literal", value: true }, depth);
      if (tok.value === "false") return trackNode({ kind: "literal", value: false }, depth);
      if (tok.value === "null") return trackNode({ kind: "literal", value: null }, depth);

      // Function call: name(arg1, arg2, ...)
      if (peek()?.kind === "lparen") {
        if (!(tok.value in BUILTIN_FUNCTIONS)) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Unknown function "${tok.value}". Allowed: ${Object.keys(BUILTIN_FUNCTIONS).join(", ")}.`
          );
        }
        const fnName = tok.value as BuiltinFnName;
        consume(); // '('
        const args: ExprNode[] = [];
        if (peek()?.kind !== "rparen") {
          while (true) {
            args.push(parseExpr(0, depth + 1));
            if (peek()?.kind === "comma") {
              consume();
              continue;
            }
            break;
          }
        }
        const close = peek();
        if (!close || close.kind !== "rparen") {
          throw new ExpressionError("ERR_EXPR_SYNTAX", `Expected ')' after arguments to ${fnName}().`);
        }
        consume();
        const spec = BUILTIN_FUNCTIONS[fnName];
        if (args.length < spec.minArgs || args.length > spec.maxArgs) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Function ${fnName}() expects ${spec.minArgs === spec.maxArgs ? spec.minArgs : `${spec.minArgs}..${spec.maxArgs}`} argument(s), got ${args.length}.`
          );
        }
        if (fnName === "matches" && args[1]?.kind === "literal") {
          if (typeof args[1].value !== "string") {
            throw new ExpressionError("ERR_EXPR_VALIDATION", "matches() pattern must be a string.");
          }
          validateBoundedRegex(args[1].value);
        }
        return trackNode({ kind: "call", name: fnName, args }, depth);
      }

      // Dotted reference: steps.scan.summary.different
      const parts = [tok.value];
      while (peek()?.kind === "dot") {
        consume();
        const seg = peek();
        if (!seg || seg.kind !== "ident") {
          throw new ExpressionError(
            "ERR_EXPR_SYNTAX",
            `Expected identifier after '.' at position ${seg?.pos ?? source.length}.`
          );
        }
        consume();
        parts.push(seg.value);
      }
      return trackNode({ kind: "ref", path: parts }, depth);
    }

    throw new ExpressionError(
      "ERR_EXPR_SYNTAX",
      `Unexpected token "${tok.value}" at position ${tok.pos}.`
    );
  };

  const ast = parseExpr(0, 1);
  if (pos < tokens.length) {
    const trailing = tokens[pos];
    throw new ExpressionError(
      "ERR_EXPR_SYNTAX",
      `Unexpected trailing token "${trailing.value}" at position ${trailing.pos}.`
    );
  }
  return ast;
}

export function validateBoundedRegex(pattern: string): RegExp {
  if (pattern.length > MAX_EXPRESSION_REGEX_LENGTH) {
    throw new ExpressionError(
      "ERR_EXPR_VALIDATION",
      `Regex pattern exceeds maximum length of ${MAX_EXPRESSION_REGEX_LENGTH} characters.`
    );
  }
  if (isPotentiallyBacktrackingRegex(pattern)) {
    throw new ExpressionError(
      "ERR_EXPR_VALIDATION",
      `Regex pattern "${pattern}" is rejected because it may cause catastrophic backtracking.`
    );
  }
  try {
    return new RegExp(pattern, "u");
  } catch (err) {
    throw new ExpressionError(
      "ERR_EXPR_VALIDATION",
      `Invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export interface ExpressionValidationContext {
  /** Map of earlier step id -> step action available at this step index. */
  availableSteps: ReadonlyMap<string, string>;
  /** Allowed environment variable names (allowlist). */
  envAllowlist?: ReadonlySet<string>;
  /** Declared recipe variable keys (`recipe.vars`). */
  declaredVars?: ReadonlySet<string>;
}

/**
 * Statically validate every reference and regex inside an AST before running.
 */
export function validateExpressionAst(
  node: ExprNode,
  ctx: ExpressionValidationContext
): void {
  switch (node.kind) {
    case "literal":
      return;
    case "unary":
      validateExpressionAst(node.arg, ctx);
      return;
    case "binary":
      validateExpressionAst(node.left, ctx);
      validateExpressionAst(node.right, ctx);
      return;
    case "call":
      for (const arg of node.args) {
        validateExpressionAst(arg, ctx);
      }
      if (node.name === "matches" && node.args[1]?.kind === "literal" && typeof node.args[1].value === "string") {
        validateBoundedRegex(node.args[1].value);
      }
      return;
    case "ref": {
      const parts = node.path;
      for (const seg of parts) {
        if (BLOCKED_PROPERTY_KEYS.has(seg)) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Access to restricted property "${seg}" is forbidden.`
          );
        }
      }
      const root = parts[0];
      if (root === "steps") {
        if (parts.length < 3) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Step reference "${parts.join(".")}" must specify steps.<stepId>.<field>.`
          );
        }
        const stepId = parts[1];
        const action = ctx.availableSteps.get(stepId);
        if (!action) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Unknown or forward step reference "${parts.join(".")}": step "${stepId}" is not available before this step.`
          );
        }
        const allowedTop = ACTION_STEP_FIELDS[action] ?? COMMON_STEP_FIELDS;
        if (!allowedTop.has(parts[2])) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Unknown field "${parts[2]}" on step "${stepId}" (action "${action}").`
          );
        }
        return;
      }

      if (root === "run") {
        if (parts.length !== 2 || !VALID_RUN_FIELDS.has(parts[1])) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Unknown run reference "${parts.join(".")}". Allowed: run.date, run.id, run.timestamp, run.dryRun.`
          );
        }
        return;
      }

      if (root === "recipe") {
        if (parts.length !== 2 || !VALID_RECIPE_FIELDS.has(parts[1])) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Unknown recipe reference "${parts.join(".")}". Allowed: recipe.name, recipe.version, recipe.description.`
          );
        }
        return;
      }

      if (root === "env") {
        if (parts.length !== 2) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Invalid env reference "${parts.join(".")}". Expected env.<NAME>.`
          );
        }
        if (ctx.envAllowlist && !ctx.envAllowlist.has(parts[1])) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Environment variable "${parts[1]}" is not in recipe envAllowlist.`
          );
        }
        return;
      }

      if (root === "vars") {
        if (parts.length !== 2) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Invalid vars reference "${parts.join(".")}". Expected vars.<name>.`
          );
        }
        if (ctx.declaredVars && !ctx.declaredVars.has(parts[1])) {
          throw new ExpressionError(
            "ERR_EXPR_VALIDATION",
            `Unknown recipe variable "${parts.join(".")}". Declare "${parts[1]}" in recipe vars or pass --set.`
          );
        }
        return;
      }

      throw new ExpressionError(
        "ERR_EXPR_VALIDATION",
        `Unknown reference root "${parts.join(".")}". Allowed roots: steps, run, env, recipe, vars.`
      );
    }
  }
}

export interface TemplateSegment {
  kind: "text" | "expr";
  raw: string;
  ast?: ExprNode;
}

/**
 * Parse a template string containing `${...}` interpolations.
 * Unclosed `${` is rejected as a syntax error.
 */
export function parseTemplateString(input: string): TemplateSegment[] {
  if (input.length > MAX_EXPRESSION_LENGTH * 4) {
    throw new ExpressionError("ERR_EXPR_SYNTAX", "Template string exceeds maximum allowed length.");
  }
  const segments: TemplateSegment[] = [];
  let i = 0;
  let textStart = 0;

  while (i < input.length) {
    if (input[i] === "$" && input[i + 1] === "{") {
      if (i > textStart) {
        segments.push({ kind: "text", raw: input.slice(textStart, i) });
      }
      const exprStart = i + 2;
      let j = exprStart;
      let inQuote: string | null = null;
      let depth = 1;
      while (j < input.length && depth > 0) {
        const c = input[j];
        if (inQuote) {
          if (c === "\\" && j + 1 < input.length) {
            j += 2;
            continue;
          }
          if (c === inQuote) inQuote = null;
          j += 1;
          continue;
        }
        if (c === '"' || c === "'") {
          inQuote = c;
        } else if (c === "{") {
          depth += 1;
        } else if (c === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
        j += 1;
      }
      if (depth !== 0) {
        throw new ExpressionError("ERR_EXPR_SYNTAX", `Unclosed '\${' interpolation at offset ${i}.`);
      }
      const inner = input.slice(exprStart, j);
      const ast = parseExpression(inner);
      segments.push({ kind: "expr", raw: inner, ast });
      i = j + 1;
      textStart = i;
      continue;
    }
    i += 1;
  }

  if (textStart < input.length) {
    segments.push({ kind: "text", raw: input.slice(textStart) });
  }
  return segments;
}

export function validateTemplateString(input: string, ctx: ExpressionValidationContext): TemplateSegment[] {
  const segments = parseTemplateString(input);
  for (const seg of segments) {
    if (seg.kind === "expr" && seg.ast) {
      validateExpressionAst(seg.ast, ctx);
    }
  }
  return segments;
}

export interface ExpressionEvalContext {
  steps: ReadonlyMap<string, Record<string, unknown>>;
  run: {
    id: string;
    date: string;
    timestamp: number;
    dryRun: boolean;
  };
  recipe: {
    name: string;
    version: number;
    description?: string;
  };
  env: Readonly<Record<string, string | undefined>>;
  envAllowlist: ReadonlySet<string>;
  vars: Readonly<Record<string, ExprLiteralValue>>;
  budgetMs?: number;
  now?: () => number;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function resolveRef(parts: readonly string[], ctx: ExpressionEvalContext): unknown {
  for (const seg of parts) {
    if (BLOCKED_PROPERTY_KEYS.has(seg)) {
      throw new ExpressionError("ERR_EXPR_RUNTIME", `Restricted property "${seg}" cannot be accessed.`);
    }
  }

  const root = parts[0];
  let cur: unknown;
  let idx = 1;

  if (root === "steps") {
    const stepId = parts[1];
    const stepData = ctx.steps.get(stepId);
    if (!stepData) {
      throw new ExpressionError("ERR_EXPR_RUNTIME", `Step "${stepId}" has not produced a result.`);
    }
    cur = stepData;
    idx = 2;
  } else if (root === "run") {
    cur = ctx.run;
  } else if (root === "recipe") {
    cur = ctx.recipe;
  } else if (root === "env") {
    const name = parts[1];
    if (!ctx.envAllowlist.has(name)) {
      throw new ExpressionError("ERR_EXPR_RUNTIME", `Environment variable "${name}" is not allowlisted.`);
    }
    return ctx.env[name] ?? "";
  } else if (root === "vars") {
    const name = parts[1];
    return name in ctx.vars ? ctx.vars[name] : null;
  } else {
    throw new ExpressionError("ERR_EXPR_RUNTIME", `Unknown reference root "${root}".`);
  }

  for (; idx < parts.length; idx++) {
    const seg = parts[idx];
    if (cur === null || cur === undefined) return null;
    if (Array.isArray(cur)) {
      if (seg === "length") {
        cur = cur.length;
        continue;
      }
      if (/^\d+$/.test(seg)) {
        cur = cur[Number(seg)];
        continue;
      }
      return null;
    }
    if (!isPlainRecord(cur)) return null;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return null;
    cur = cur[seg];
  }
  return cur;
}

function toFiniteNumber(val: unknown, op: string): number {
  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      throw new ExpressionError("ERR_EXPR_RUNTIME", `Non-finite number in "${op}".`);
    }
    return val;
  }
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  throw new ExpressionError("ERR_EXPR_RUNTIME", `Expected number for "${op}", got ${typeof val}.`);
}

function toBoolean(val: unknown): boolean {
  return Boolean(val);
}

function collectNumericValues(args: unknown[], fnName: string): number[] {
  const nums: number[] = [];
  for (const a of args) {
    if (Array.isArray(a)) {
      for (const item of a) {
        if (typeof item === "number" && Number.isFinite(item)) {
          nums.push(item);
        } else if (item && typeof item === "object") {
          throw new ExpressionError("ERR_EXPR_RUNTIME", `${fnName}() cannot coerce objects inside array.`);
        }
      }
    } else if (a !== null && a !== undefined) {
      nums.push(toFiniteNumber(a, fnName));
    }
  }
  return nums;
}

export function evaluateExpressionAst(node: ExprNode, ctx: ExpressionEvalContext): unknown {
  const nowFn = ctx.now ?? (() => performance.now());
  const deadline = nowFn() + Math.max(0.1, ctx.budgetMs ?? DEFAULT_EXPRESSION_BUDGET_MS);
  let steps = 0;

  const checkBudget = () => {
    steps += 1;
    if ((steps & 31) === 0 || nowFn() > deadline) {
      if (nowFn() > deadline) {
        throw new ExpressionError(
          "ERR_EXPR_TIMEOUT",
          `Expression evaluation exceeded ${ctx.budgetMs ?? DEFAULT_EXPRESSION_BUDGET_MS} ms budget.`
        );
      }
    }
  };

  const evalNode = (n: ExprNode): unknown => {
    checkBudget();
    switch (n.kind) {
      case "literal":
        return n.value;

      case "ref":
        return resolveRef(n.path, ctx);

      case "unary": {
        const v = evalNode(n.arg);
        if (n.op === "!") return !toBoolean(v);
        return -toFiniteNumber(v, "-");
      }

      case "binary": {
        if (n.op === "&&") {
          const l = evalNode(n.left);
          return toBoolean(l) ? toBoolean(evalNode(n.right)) : false;
        }
        if (n.op === "||") {
          const l = evalNode(n.left);
          return toBoolean(l) ? true : toBoolean(evalNode(n.right));
        }
        const l = evalNode(n.left);
        const r = evalNode(n.right);
        switch (n.op) {
          case "==":
            return l === r;
          case "!=":
            return l !== r;
          case "<":
            return typeof l === "string" && typeof r === "string"
              ? l < r
              : toFiniteNumber(l, "<") < toFiniteNumber(r, "<");
          case "<=":
            return typeof l === "string" && typeof r === "string"
              ? l <= r
              : toFiniteNumber(l, "<=") <= toFiniteNumber(r, "<=");
          case ">":
            return typeof l === "string" && typeof r === "string"
              ? l > r
              : toFiniteNumber(l, ">") > toFiniteNumber(r, ">");
          case ">=":
            return typeof l === "string" && typeof r === "string"
              ? l >= r
              : toFiniteNumber(l, ">=") >= toFiniteNumber(r, ">=");
          case "+":
            if (typeof l === "string" || typeof r === "string") {
              return `${l ?? ""}${r ?? ""}`;
            }
            return toFiniteNumber(l, "+") + toFiniteNumber(r, "+");
          case "-":
            return toFiniteNumber(l, "-") - toFiniteNumber(r, "-");
          case "*":
            return toFiniteNumber(l, "*") * toFiniteNumber(r, "*");
          case "/": {
            const denom = toFiniteNumber(r, "/");
            if (denom === 0) {
              throw new ExpressionError("ERR_EXPR_RUNTIME", "Division by zero in expression.");
            }
            return toFiniteNumber(l, "/") / denom;
          }
        }
        break;
      }

      case "call": {
        const args = n.args.map(evalNode);
        switch (n.name) {
          case "contains": {
            const hay = args[0];
            const needle = args[1];
            if (Array.isArray(hay)) return hay.includes(needle);
            return String(hay ?? "").includes(String(needle ?? ""));
          }
          case "startsWith":
            return String(args[0] ?? "").startsWith(String(args[1] ?? ""));
          case "endsWith":
            return String(args[0] ?? "").endsWith(String(args[1] ?? ""));
          case "matches": {
            const target = String(args[0] ?? "");
            const pat = String(args[1] ?? "");
            const re = validateBoundedRegex(pat);
            return re.test(target);
          }
          case "count": {
            const target = args[0];
            if (Array.isArray(target) || typeof target === "string") return target.length;
            if (isPlainRecord(target)) return Object.keys(target).length;
            return target === null || target === undefined ? 0 : 1;
          }
          case "sum": {
            const nums = collectNumericValues(args, "sum");
            return nums.reduce((acc, x) => acc + x, 0);
          }
          case "min": {
            const nums = collectNumericValues(args, "min");
            if (nums.length === 0) return null;
            return Math.min(...nums);
          }
          case "max": {
            const nums = collectNumericValues(args, "max");
            if (nums.length === 0) return null;
            return Math.max(...nums);
          }
        }
      }
    }
  };

  return evalNode(node);
}

export function evaluateConditionExpression(
  rawExpr: string,
  ctx: ExpressionEvalContext
): boolean {
  const ast = parseExpression(rawExpr);
  return Boolean(evaluateExpressionAst(ast, ctx));
}

export function interpolateTemplateString(
  template: string,
  ctx: ExpressionEvalContext
): { value: string; hasInterpolations: boolean } {
  const segments = parseTemplateString(template);
  let hasInterpolations = false;
  let out = "";
  for (const seg of segments) {
    if (seg.kind === "text") {
      out += seg.raw;
    } else if (seg.ast) {
      hasInterpolations = true;
      const val = evaluateExpressionAst(seg.ast, ctx);
      out += val === null || val === undefined ? "" : String(val);
    }
  }
  return { value: out, hasInterpolations };
}
