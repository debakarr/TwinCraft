/**
 * Built-in sample comparisons (#34). Content is fixed so screenshots and tests
 * are stable. Files live only in the in-memory file store; nothing is written
 * to the user's disk.
 */
import { storeDirectory, storeFile } from "@/lib/fileStore";
import { createSession, makeSessionInput, type SessionDescriptor } from "@/lib/views";

export type SampleKind = "text" | "folder" | "merge";

export interface SampleResult {
  kind: SampleKind;
  descriptor: SessionDescriptor;
  /** Number of differences (or conflicts to resolve) the sample is built around. */
  differences: number;
}

/** Fixed timestamp so folder "modified" columns never change between runs. */
const SAMPLE_TIME = Date.UTC(2026, 0, 15, 9, 0, 0);

export const SAMPLE_TEXT_LEFT = `import { greet } from "./greet";

// Print a welcome message.
function main(name: string) {
  const message = greet(name);
  console.log(message);
  console.log("Done");
}

main("Ada");
`;

export const SAMPLE_TEXT_RIGHT = `import { greet } from "./greet";

function main(name: string) {
  const message = greet(name, "Hello");
  console.log(message);
  console.log("Done");
  console.log("Goodbye");
}

main("Ada");   
`;

export const SAMPLE_MERGE_BASE = `title: Release notes
version: 1.0
author: team
status: draft
license: MIT
`;
export const SAMPLE_MERGE_LEFT = `title: Release notes
version: 1.1
author: team
status: review
license: Apache-2.0
`;
export const SAMPLE_MERGE_RIGHT = `title: Release notes
version: 1.1
author: docs-team
status: published
license: MIT
`;

function file(name: string, text: string): File {
  return new File([text], name.split("/").pop() ?? name, {
    type: "text/plain",
    lastModified: SAMPLE_TIME,
  });
}

const LEFT_FILES: Record<string, string> = {
  "src/main.ts": "export const answer = 42;\n",
  "src/util.ts": "export const add = (a: number, b: number) => a + b;\n",
  "docs/left-only.md": "# Only on the left\n",
  "README.md": "Sample project\n",
};
const RIGHT_FILES: Record<string, string> = {
  "src/main.ts": "export const answer = 42;\n",
  "src/util.ts": "export const add = (a: number, b: number) => a + b + 0;\n",
  "assets/logo.txt": "Only on the right\n",
  "README.md": "Sample project\n",
};

function folderOf(files: Record<string, string>): Map<string, File> {
  return new Map(Object.entries(files).map(([rel, text]) => [rel, file(rel, text)]));
}

/** Create a sample session. Text has 4 differences; the merge has 4 changes (1 auto-resolved, 2 one-sided, 1 conflict). */
export function createSample(kind: SampleKind): SampleResult {
  if (kind === "text") {
    const left = storeFile(file("sample-left.ts", SAMPLE_TEXT_LEFT));
    const right = storeFile(file("sample-right.ts", SAMPLE_TEXT_RIGHT));
    return {
      kind,
      differences: 4,
      descriptor: createSession(
        {
          left: makeSessionInput("left", left, "sample-left.ts", "file"),
          right: makeSessionInput("right", right, "sample-right.ts", "file"),
        },
        { view: "text", title: "Sample: Text", options: { sample: "text" } }
      ),
    };
  }
  if (kind === "folder") {
    const left = storeDirectory("sample-left", folderOf(LEFT_FILES));
    const right = storeDirectory("sample-right", folderOf(RIGHT_FILES));
    return {
      kind,
      differences: 3,
      descriptor: createSession(
        {
          left: makeSessionInput("left", left, "sample-left", "folder"),
          right: makeSessionInput("right", right, "sample-right", "folder"),
        },
        { view: "folder", title: "Sample: Folder", options: { sample: "folder" } }
      ),
    };
  }
  const left = storeFile(file("sample-left.txt", SAMPLE_MERGE_LEFT));
  const base = storeFile(file("sample-base.txt", SAMPLE_MERGE_BASE));
  const right = storeFile(file("sample-right.txt", SAMPLE_MERGE_RIGHT));
  return {
    kind: "merge",
    differences: 4,
    descriptor: createSession(
      {
        left: makeSessionInput("left", left, "sample-left.txt", "file"),
        base: makeSessionInput("base", base, "sample-base.txt", "file"),
        right: makeSessionInput("right", right, "sample-right.txt", "file"),
      },
      { view: "merge", title: "Sample: Merge", options: { sample: "merge" } }
    ),
  };
}

/** Sample kind stored on a session, if any. */
export function sampleKindOf(session: Pick<SessionDescriptor, "options">): SampleKind | null {
  const v = session.options?.sample;
  return v === "text" || v === "folder" || v === "merge" ? v : null;
}
