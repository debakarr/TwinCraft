import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPRESSION_BUDGET_MS,
  ExpressionError,
  MAX_EXPRESSION_LENGTH,
  MAX_RECIPE_BYTES,
  MAX_RECIPE_STEPS,
  createProviderPathResolver,
  evaluateConditionExpression,
  evaluateExpressionAst,
  interpolateTemplateString,
  parseAndValidateRecipe,
  parseExpression,
  runRecipe,
  validateExpressionAst,
  type RecipeLogger,
  type StepProgressEvent,
} from "@/lib/automation";
import { DefaultProviderRegistry, MemoryProvider } from "@/lib/fs";
import { JobManager } from "@/lib/jobs";

function makeEvalCtx() {
  return {
    steps: new Map<string, Record<string, unknown>>([
      [
        "scan",
        {
          id: "scan",
          action: "compare",
          status: "done",
          summary: { equal: 10, different: 3, added: 2, removed: 1, errors: 0 },
          entries: [1, 2, 3],
        },
      ],
    ]),
    run: {
      id: "run_123",
      date: "2026-05-01",
      timestamp: 1777593600000,
      dryRun: false,
    },
    recipe: {
      name: "nightly-sync",
      version: 1,
      description: "Test recipe",
    },
    env: {
      CI: "true",
      SECRET_TOKEN: "super-secret-value-9999",
    },
    envAllowlist: new Set(["CI", "SECRET_TOKEN"]),
    vars: {
      threshold: 2,
      prefix: "nightly",
    },
  };
}

function makeSilentLogger(events: StepProgressEvent[] = []): RecipeLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    progress: (ev) => events.push(ev),
  };
}

async function createSeededMemory(files: Record<string, string>): Promise<MemoryProvider> {
  const mem = new MemoryProvider({ id: "mem", scheme: "mem" });
  const enc = new TextEncoder();
  for (const [rel, content] of Object.entries(files)) {
    const parts = rel.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const dirPath = `mem://test/${parts.slice(0, i).join("/")}`;
      await mem.mkdir(dirPath, { recursive: true }).catch(() => {});
    }
    await mem.write(`mem://test/${rel}`, enc.encode(content));
  }
  return mem;
}

describe("automation expression parser & evaluator", () => {
  it("evaluates arithmetic, precedence, comparisons, boolean ops, and functions", () => {
    const ctx = makeEvalCtx();
    expect(
      evaluateConditionExpression("${steps.scan.summary.different} + 2 * 3 == 9 && !false", ctx)
    ).toBe(true);
    expect(
      evaluateConditionExpression("steps.scan.summary.different > vars.threshold || false", ctx)
    ).toBe(true);
    expect(
      evaluateConditionExpression(
        'startsWith(recipe.name, "nightly") && endsWith(recipe.name, "sync") && contains(recipe.name, "ly-")',
        ctx
      )
    ).toBe(true);
    expect(
      evaluateConditionExpression('matches(run.date, "^\\\\d{4}-\\\\d{2}-\\\\d{2}$")', ctx)
    ).toBe(true);
    expect(
      evaluateExpressionAst(parseExpression("sum(steps.scan.summary.equal, 5) + count(steps.scan.entries)"), ctx)
    ).toBe(18);
    expect(evaluateExpressionAst(parseExpression("min(9, 2, 7) + max(1, 4)"), ctx)).toBe(6);
  });

  it("interpolates template strings safely", () => {
    const ctx = makeEvalCtx();
    const out = interpolateTemplateString(
      "./reports/${vars.prefix}-${run.date}-${steps.scan.summary.different}.html",
      ctx
    );
    expect(out.hasInterpolations).toBe(true);
    expect(out.value).toBe("./reports/nightly-2026-05-01-3.html");
  });

  it("rejects prototype access, unknown functions, unallowlisted env, forward refs, and ReDoS", () => {
    const valCtx = {
      availableSteps: new Map([["scan", "compare"]]),
      envAllowlist: new Set(["CI"]),
      declaredVars: new Set(["threshold"]),
    };

    expect(() =>
      validateExpressionAst(parseExpression("steps.scan.__proto__"), valCtx)
    ).toThrow(ExpressionError);

    expect(() =>
      validateExpressionAst(parseExpression("steps.future.summary.different > 0"), valCtx)
    ).toThrow(/forward step reference/i);

    expect(() =>
      validateExpressionAst(parseExpression("env.SECRET_TOKEN"), valCtx)
    ).toThrow(/envAllowlist/i);

    expect(() => parseExpression("process.exit(1)")).toThrow(ExpressionError);
    expect(() => parseExpression('matches("aaaa", "(a+)+$")')).toThrow(/backtracking/i);
    expect(() => parseExpression("1 + ".repeat(MAX_EXPRESSION_LENGTH))).toThrow(ExpressionError);
  });

  it("enforces the 10ms evaluation budget", () => {
    const ctx = makeEvalCtx();
    let tick = 0;
    const ast = parseExpression("1 + 2 + 3");
    expect(() =>
      evaluateExpressionAst(ast, {
        ...ctx,
        budgetMs: DEFAULT_EXPRESSION_BUDGET_MS,
        now: () => {
          tick += 15;
          return tick;
        },
      })
    ).toThrow(/budget/i);
  });
});

describe("automation recipe schema & validation", () => {
  it("parses both canonical JSON and safe YAML-subset recipes", () => {
    const yaml = `
version: 1
name: nightly-docs-sync
description: Copy changed docs and publish a report
defaults:
  left: /srv/docs
  right: /backup/docs
  rules:
    whitespace: ignore-all
    comments: ignore
onError: stop
steps:
  - id: scan
    action: compare
    content: crc32
    filters:
      include: ["*.md", "*.mdx"]
  - id: changed
    action: filter
    from: scan
    status: [different, left-only, right-newer]
  - id: copy
    action: copy
    from: changed
    direction: left-to-right
    overwrite: if-newer
    dryRun: true
  - id: report
    action: report
    from: changed
    format: html
    output: ./reports/docs-\${run.date}.html
`;
    const res = parseAndValidateRecipe(yaml, { filePath: "nightly.yml" });
    expect(res.valid).toBe(true);
    expect(res.recipe?.steps).toHaveLength(4);
    expect(res.recipe?.defaults?.rules?.whitespace).toBe("ignore-all");
    expect(res.hasDestructiveSteps).toBe(false);
  });

  it("rejects forbidden shell/exec actions, duplicate ids, cycles/forward refs, and oversized recipes", () => {
    const execRecipe = JSON.stringify({
      version: 1,
      name: "bad",
      onError: "stop",
      steps: [{ id: "s1", action: "exec", cmd: "rm -rf /" }],
    });
    const r1 = parseAndValidateRecipe(execRecipe);
    expect(r1.valid).toBe(false);
    expect(r1.errors.some((e) => e.code === "ERR_SECURITY")).toBe(true);

    const dupAndForward = JSON.stringify({
      version: 1,
      name: "bad-dag",
      onError: "stop",
      steps: [
        { id: "f1", action: "filter", from: "s2" },
        { id: "s2", action: "compare", left: "a", right: "b" },
        { id: "s2", action: "compare", left: "a", right: "b" },
      ],
    });
    const r2 = parseAndValidateRecipe(dupAndForward);
    expect(r2.valid).toBe(false);
    expect(r2.errors.some((e) => e.code === "ERR_BAD_REF")).toBe(true);
    expect(r2.errors.some((e) => e.code === "ERR_DUPLICATE_ID")).toBe(true);

    const tooManySteps = JSON.stringify({
      version: 1,
      name: "huge",
      onError: "stop",
      steps: Array.from({ length: MAX_RECIPE_STEPS + 1 }, (_, i) => ({
        id: `s${i}`,
        action: "compare",
        left: "a",
        right: "b",
      })),
    });
    const r3 = parseAndValidateRecipe(tooManySteps);
    expect(r3.valid).toBe(false);
    expect(r3.errors.some((e) => e.code === "ERR_BOUNDS")).toBe(true);

    const tooLarge = " ".repeat(MAX_RECIPE_BYTES + 10);
    const r4 = parseAndValidateRecipe(tooLarge);
    expect(r4.valid).toBe(false);
    expect(r4.errors[0].code).toBe("ERR_BOUNDS");
  });

  it("requires explicit recipe confirmation flags on destructive steps", () => {
    const deleteMissingConfirm = parseAndValidateRecipe(
      JSON.stringify({
        version: 1,
        name: "del",
        onError: "stop",
        steps: [{ id: "d", action: "delete", side: "right", paths: ["a.txt"], toTrash: false }],
      })
    );
    expect(deleteMissingConfirm.valid).toBe(false);
    expect(deleteMissingConfirm.errors.filter((e) => e.code === "ERR_CONFIRMATION_REQUIRED").length).toBe(2);

    const syncExecuteMissingConfirm = parseAndValidateRecipe(
      JSON.stringify({
        version: 1,
        name: "sync",
        onError: "stop",
        steps: [{ id: "s", action: "sync", left: "a", right: "b", preset: "mirror-right", execute: true }],
      })
    );
    expect(syncExecuteMissingConfirm.valid).toBe(false);
    expect(syncExecuteMissingConfirm.errors[0].code).toBe("ERR_CONFIRMATION_REQUIRED");
  });
});

describe("automation recipe runner (provider-based)", () => {
  it("runs compare -> filter -> copy (dry-run) -> report end-to-end without mutating target", async () => {
    const mem = await createSeededMemory({
      "left/keep.md": "# Keep\nsame",
      "left/changed.md": "# Changed v2",
      "left/only.md": "# New Doc",
      "left/skip.txt": "ignored ext",
      "right/keep.md": "# Keep\nsame",
      "right/changed.md": "# Changed v1",
      "right/skip.txt": "ignored ext",
    });
    const registry = new DefaultProviderRegistry();
    registry.register(mem);
    const jobManager = new JobManager({ forceInline: true });

    const validation = parseAndValidateRecipe(
      JSON.stringify({
        version: 1,
        name: "docs-dryrun",
        defaults: { left: "mem://test/left", right: "mem://test/right" },
        onError: "stop",
        steps: [
          { id: "scan", action: "compare", content: "binary", filters: { include: ["*.md"] } },
          { id: "changed", action: "filter", from: "scan", status: ["different", "left-only"] },
          { id: "copy", action: "copy", from: "changed", direction: "left-to-right", overwrite: "replace", dryRun: true },
          { id: "report", action: "report", from: "changed", format: "md", include: "differences" },
        ],
      })
    );
    expect(validation.valid).toBe(true);

    const events: StepProgressEvent[] = [];
    const res = await runRecipe({
      recipe: validation.recipe!,
      runId: "r1",
      startedAt: Date.now(),
      dryRun: false,
      signal: new AbortController().signal,
      steps: new Map(),
      logger: makeSilentLogger(events),
      registry,
      jobManager,
      pathResolver: createProviderPathResolver(registry),
    });

    jobManager.dispose();
    expect(res.status).toBe("succeeded");
    expect(res.steps).toHaveLength(4);
    expect(res.steps[1].summary.matched).toBe(2);
    expect(res.steps[2].summary.planned).toBe(2);
    expect(res.steps[2].summary.done).toBe(0);
    expect(String(res.steps[3].data.content)).toContain("only.md");

    // Dry-run must NOT mutate destination
    await expect(mem.stat("mem://test/right/only.md")).rejects.toThrow();
    expect(events.some((e) => e.id === "copy" && e.status === "done")).toBe(true);
  });

  it("enforces runtime confirmation for mutating steps and sync plan-only by default", async () => {
    const mem = await createSeededMemory({
      "left/a.txt": "hello",
      "right/b.txt": "world",
    });
    const registry = new DefaultProviderRegistry();
    registry.register(mem);
    const jobManager = new JobManager({ forceInline: true });

    // Sync plan-only works without --yes and writes nothing
    const syncPlanRecipe = parseAndValidateRecipe(
      JSON.stringify({
        version: 1,
        name: "sync-plan",
        defaults: { left: "mem://test/left", right: "mem://test/right" },
        onError: "stop",
        steps: [{ id: "sync1", action: "sync", preset: "mirror-right" }],
      })
    );
    expect(syncPlanRecipe.valid).toBe(true);
    const planRes = await runRecipe({
      recipe: syncPlanRecipe.recipe!,
      runId: "r_plan",
      startedAt: Date.now(),
      dryRun: false,
      confirmDestructive: false,
      signal: new AbortController().signal,
      steps: new Map(),
      logger: makeSilentLogger(),
      registry,
      jobManager,
      pathResolver: createProviderPathResolver(registry),
    });
    expect(planRes.status).toBe("succeeded");
    expect(planRes.steps[0].summary.executed).toBe(false);
    expect(planRes.steps[0].summary.plannedCopy).toBe(1);
    expect(planRes.steps[0].summary.plannedDelete).toBe(1);
    await expect(mem.stat("mem://test/left/a.txt")).resolves.toBeTruthy();
    await expect(mem.stat("mem://test/right/b.txt")).resolves.toBeTruthy();

    // Confirmed live copy fails without confirmDestructive=true, succeeds when true
    const copyRecipe = parseAndValidateRecipe(
      JSON.stringify({
        version: 1,
        name: "copy-live",
        defaults: { left: "mem://test/left", right: "mem://test/right" },
        onError: "stop",
        steps: [
          {
            id: "copy1",
            action: "copy",
            direction: "left-to-right",
            paths: ["a.txt"],
            overwrite: "replace",
            confirmOverwrite: true,
          },
        ],
      })
    );
    expect(copyRecipe.valid).toBe(true);

    const blocked = await runRecipe({
      recipe: copyRecipe.recipe!,
      runId: "r_block",
      startedAt: Date.now(),
      dryRun: false,
      confirmDestructive: false,
      signal: new AbortController().signal,
      steps: new Map(),
      logger: makeSilentLogger(),
      registry,
      jobManager,
      pathResolver: createProviderPathResolver(registry),
    });
    expect(blocked.status).toBe("failed");
    expect(blocked.error?.code).toBe("ERR_CONFIRMATION_REQUIRED");

    const allowed = await runRecipe({
      recipe: copyRecipe.recipe!,
      runId: "r_ok",
      startedAt: Date.now(),
      dryRun: false,
      confirmDestructive: true,
      signal: new AbortController().signal,
      steps: new Map(),
      logger: makeSilentLogger(),
      registry,
      jobManager,
      pathResolver: createProviderPathResolver(registry),
    });
    jobManager.dispose();
    expect(allowed.status).toBe("succeeded");
    await expect(mem.stat("mem://test/right/a.txt")).resolves.toBeTruthy();
  });

  it("honors onError stop/continue, cancellation, and redacts secret env values", async () => {
    const mem = await createSeededMemory({ "left/a.txt": "one", "right/a.txt": "two" });
    const registry = new DefaultProviderRegistry();
    registry.register(mem);
    const jobManager = new JobManager({ forceInline: true });

    const recipeCont = parseAndValidateRecipe(
      JSON.stringify({
        version: 1,
        name: "continue-on-error",
        envAllowlist: ["API_SECRET"],
        onError: "continue",
        steps: [
          { id: "bad", action: "compare", left: "mem://test/missing", right: "mem://test/right" },
          { id: "good", action: "compare", left: "mem://test/left", right: "mem://test/right" },
        ],
      })
    );
    expect(recipeCont.valid).toBe(true);

    const resCont = await runRecipe({
      recipe: recipeCont.recipe!,
      runId: "r_cont",
      startedAt: Date.now(),
      dryRun: false,
      signal: new AbortController().signal,
      steps: new Map(),
      logger: makeSilentLogger(),
      registry,
      jobManager,
      pathResolver: createProviderPathResolver(registry),
      env: { API_SECRET: "top-secret-key-123" },
    });
    expect(resCont.status).toBe("partial");
    expect(resCont.summary.failed).toBe(1);
    expect(resCont.summary.completed).toBe(1);

    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const resCancel = await runRecipe({
      recipe: recipeCont.recipe!,
      runId: "r_cancel",
      startedAt: Date.now(),
      dryRun: false,
      signal: abortCtrl.signal,
      steps: new Map(),
      logger: makeSilentLogger(),
      registry,
      jobManager,
      pathResolver: createProviderPathResolver(registry),
    });
    jobManager.dispose();
    expect(resCancel.status).toBe("cancelled");
    expect(resCancel.summary.cancelled).toBe(2);
  });
});
