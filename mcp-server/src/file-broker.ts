import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

export interface AttachmentPayload {
  name: string;
  mimeType: string;
  base64: string;
  bytes: number;
}

export interface InlineReadResult {
  markdownBlock: string;
  filesRead: Array<{ path: string; bytes: number }>;
}

export interface SearchReplaceEdit {
  kind: "edit";
  file: string;
  search: string;
  replace: string;
}

export interface CreateFileEdit {
  kind: "create";
  file: string;
  content: string;
}

export type DelegatedEdit = SearchReplaceEdit | CreateFileEdit;

export interface FileChangeSummary {
  path: string;
  action: "modified" | "created";
  linesAdded: number;
  linesRemoved: number;
}

export interface ApplyEditsResult {
  ok: boolean;
  dryRun: boolean;
  backupId?: string;
  filesModified: FileChangeSummary[];
  diffPreview: string;
  errors?: string[];
}

export interface RollbackResult {
  ok: boolean;
  backupId: string;
  restored: string[];
  removedCreated: string[];
  error?: string;
}

interface BackupManifestEntry {
  relPath: string;
  existed: boolean;
  backupRelPath?: string;
}

interface BackupManifest {
  backupId: string;
  createdAt: string;
  entries: BackupManifestEntry[];
}

const DEFAULT_MAX_INLINE_BYTES = 100 * 1024; // 100 KB per file
const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB per file

const SECRET_PATTERNS: RegExp[] = [
  /(^|[\\/])\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|[\\/])id_rsa(\.pub)?$/i,
  /(^|[\\/])id_ed25519(\.pub)?$/i,
  /credentials.*\.json$/i,
  /secret/i,
];

const MIME_BY_EXT: Record<string, string> = {
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/javascript",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".css": "text/css",
  ".py": "text/x-python",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".java": "text/x-java-source",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".xml": "application/xml",
  ".sql": "application/sql",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export function isSecretFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return SECRET_PATTERNS.some((re) => re.test(normalized));
}

function isInsideRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function resolveSafePath(
  workspaceRoot: string,
  filePath: string,
  allowNonExistent = false
): Promise<{ absPath: string; relPath: string }> {
  if (!workspaceRoot || !workspaceRoot.trim()) {
    throw new Error("workspace_root is required for file operations.");
  }
  if (isSecretFile(filePath)) {
    throw new Error(
      `Access denied for sensitive file "${filePath}". Secret/credential files cannot be read or modified by delegated web AI.`
    );
  }

  const rootResolved = await fs.realpath(path.resolve(workspaceRoot));
  const candidate = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(rootResolved, filePath);

  if (!isInsideRoot(rootResolved, candidate)) {
    throw new Error(
      `Path "${filePath}" escapes workspace_root "${rootResolved}".`
    );
  }

  try {
    const realCandidate = await fs.realpath(candidate);
    if (!isInsideRoot(rootResolved, realCandidate)) {
      throw new Error(
        `Symlink target for "${filePath}" escapes workspace_root "${rootResolved}".`
      );
    }
    return {
      absPath: realCandidate,
      relPath: path.relative(rootResolved, realCandidate).replace(/\\/g, "/"),
    };
  } catch (err) {
    if (!allowNonExistent) {
      throw new Error(
        `File not found or inaccessible: "${filePath}" (${err instanceof Error ? err.message : String(err)})`
      );
    }
    // Verify nearest existing ancestor does not symlink outside workspace
    let ancestor = path.dirname(candidate);
    while (ancestor && ancestor !== path.dirname(ancestor)) {
      try {
        const realAncestor = await fs.realpath(ancestor);
        if (!isInsideRoot(rootResolved, realAncestor)) {
          throw new Error(
            `Parent directory of "${filePath}" escapes workspace_root "${rootResolved}".`
          );
        }
        break;
      } catch {
        ancestor = path.dirname(ancestor);
      }
    }
    return {
      absPath: candidate,
      relPath: path.relative(rootResolved, candidate).replace(/\\/g, "/"),
    };
  }
}

function guessLanguage(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase().replace(/^\./, "");
  return ext || "text";
}

function guessMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export async function readFilesForInline(
  workspaceRoot: string,
  filePaths: string[],
  maxBytesPerFile = DEFAULT_MAX_INLINE_BYTES
): Promise<InlineReadResult> {
  const sections: string[] = [];
  const filesRead: Array<{ path: string; bytes: number }> = [];

  for (const fp of filePaths) {
    const { absPath, relPath } = await resolveSafePath(workspaceRoot, fp, false);
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
      throw new Error(`Path "${fp}" is not a regular file.`);
    }
    if (stat.size > maxBytesPerFile) {
      throw new Error(
        `File "${relPath}" (${stat.size} bytes) exceeds inline limit of ${maxBytesPerFile} bytes. Use attach_mode="upload" instead.`
      );
    }
    const content = await fs.readFile(absPath, "utf8");
    const lang = guessLanguage(relPath);
    sections.push(`### File: \`${relPath}\`\n\`\`\`${lang}\n${content}\n\`\`\``);
    filesRead.push({ path: relPath, bytes: stat.size });
  }

  return {
    markdownBlock:
      sections.length > 0
        ? `## Attached Local Files\n\n${sections.join("\n\n")}`
        : "",
    filesRead,
  };
}

export async function readFilesForUpload(
  workspaceRoot: string,
  filePaths: string[],
  maxBytesPerFile = DEFAULT_MAX_UPLOAD_BYTES
): Promise<AttachmentPayload[]> {
  const attachments: AttachmentPayload[] = [];
  for (const fp of filePaths) {
    const { absPath, relPath } = await resolveSafePath(workspaceRoot, fp, false);
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
      throw new Error(`Path "${fp}" is not a regular file.`);
    }
    if (stat.size > maxBytesPerFile) {
      throw new Error(
        `File "${relPath}" (${stat.size} bytes) exceeds upload limit of ${maxBytesPerFile} bytes.`
      );
    }
    const buf = await fs.readFile(absPath);
    attachments.push({
      name: path.basename(relPath),
      mimeType: guessMimeType(relPath),
      base64: buf.toString("base64"),
      bytes: buf.length,
    });
  }
  return attachments;
}

export function extractResponseFormat(
  markdown: string,
  format: "markdown" | "code" | "json"
): string {
  if (format === "markdown") {
    return markdown;
  }

  if (format === "code") {
    const blocks: string[] = [];
    const regex = /```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(markdown)) !== null) {
      blocks.push(match[0].trim());
    }
    if (blocks.length === 0) {
      return markdown;
    }
    return blocks.join("\n\n");
  }

  // format === "json"
  const jsonFence = markdown.match(/```(?:json)?\r?\n([\s\S]*?)```/i);
  const candidates: string[] = [];
  if (jsonFence?.[1]) {
    candidates.push(jsonFence[1].trim());
  }
  const firstBrace = markdown.indexOf("{");
  const lastBrace = markdown.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(markdown.slice(firstBrace, lastBrace + 1).trim());
  }
  const firstBracket = markdown.indexOf("[");
  const lastBracket = markdown.lastIndexOf("]");
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(markdown.slice(firstBracket, lastBracket + 1).trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      return JSON.stringify(parsed, null, 2);
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    "Could not extract valid JSON from the web AI response. Raw response starts with: " +
      markdown.slice(0, 200)
  );
}

export function buildFileEditPrompt(
  instruction: string,
  targetFiles: Array<{ relPath: string; content: string; exists: boolean }>,
  contextFiles: Array<{ relPath: string; content: string }>,
  allowCreate: boolean
): string {
  const parts: string[] = [
    "You are acting as a precise code editor for an orchestrator.",
    "Follow the edit instruction carefully and output ONLY edit blocks in the exact format below (no prose outside the code fence).",
    "",
    "CRITICAL FORMATTING REQUIREMENT:",
    "Wrap your ENTIRE output inside ONE 4-backtick fenced code block (````text ... ````) so that HTML/XML tags, scripts, styles, and <<<<<<< / >>>>>>> markers are preserved verbatim without Markdown rendering.",
    "",
    "Example for modifying an existing file (one or more SEARCH/REPLACE blocks):",
    "````text",
    "FILE: relative/path/to/file.ext",
    "<<<<<<< SEARCH",
    "exact existing lines to match",
    "=======",
    "replacement lines",
    ">>>>>>> REPLACE",
    "````",
  ];

  if (allowCreate) {
    parts.push(
      "",
      "Example for creating a brand new file:",
      "````text",
      "CREATE_FILE: relative/path/to/new-file.ext",
      "<<<<<<< CONTENT",
      "full contents of the new file",
      ">>>>>>> END",
      "````"
    );
  }

  parts.push(
    "",
    "Rules:",
    "- ALWAYS wrap the entire response in a single ````text ... ```` fenced code block (never emit raw HTML or raw markers outside a code fence).",
    "- Every SEARCH block must match the existing file verbatim (including indentation) and be unique in that file.",
    "- Only modify files listed under TARGET FILES" + (allowCreate ? " (or create new files if requested)." : "."),
    "- Do NOT add any explanation or prose before or after the fenced block.",
    "",
    "## INSTRUCTION",
    instruction,
    "",
    "## TARGET FILES"
  );

  for (const tf of targetFiles) {
    const lang = guessLanguage(tf.relPath);
    if (tf.exists) {
      parts.push(`\n### TARGET: \`${tf.relPath}\`\n\`\`\`${lang}\n${tf.content}\n\`\`\``);
    } else {
      parts.push(`\n### TARGET (DOES NOT EXIST YET): \`${tf.relPath}\``);
    }
  }

  if (contextFiles.length > 0) {
    parts.push("", "## READ-ONLY CONTEXT FILES");
    for (const cf of contextFiles) {
      const lang = guessLanguage(cf.relPath);
      parts.push(`\n### CONTEXT: \`${cf.relPath}\`\n\`\`\`${lang}\n${cf.content}\n\`\`\``);
    }
  }

  return parts.join("\n");
}

export function parseEditBlocks(markdown: string): DelegatedEdit[] {
  let normalized = markdown.replace(/\r\n/g, "\n").trim();

  // Unwrap an outer 4-backtick or 3-backtick code fence if the entire response is wrapped in one
  const outerFence = normalized.match(/^(`{3,4})[a-zA-Z0-9_+-]*\n([\s\S]*?)\n\1$/);
  if (outerFence) {
    normalized = outerFence[2];
  }

  const edits: DelegatedEdit[] = [];
  const createdFiles = new Set<string>();

  // Match SEARCH/REPLACE blocks (optionally preceded by a code fence opener)
  const editRegex =
    /^(?:`{3,4}[^\n]*\n)?FILE:\s*`?([^\n`]+?)`?\s*\n<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/gm;
  let m: RegExpExecArray | null;
  while ((m = editRegex.exec(normalized)) !== null) {
    edits.push({
      kind: "edit",
      file: m[1].trim(),
      search: m[2],
      replace: m[3],
    });
  }

  // Match CREATE_FILE blocks using <<<<<<< CONTENT ... >>>>>>> END
  const createRegex =
    /^(?:`{3,4}[^\n]*\n)?CREATE_FILE:\s*`?([^\n`]+?)`?\s*\n<<<<<<< CONTENT\n([\s\S]*?)\n>>>>>>> END/gm;
  while ((m = createRegex.exec(normalized)) !== null) {
    const file = m[1].trim();
    createdFiles.add(file);
    edits.push({
      kind: "create",
      file,
      content: m[2],
    });
  }

  // Fallback: match CREATE_FILE: <path> followed directly by a fenced code block ```lang ... ```
  const fencedCreateRegex =
    /^CREATE_FILE:\s*`?([^\n`]+?)`?\s*\n(`{3,4})[a-zA-Z0-9_+-]*\n([\s\S]*?)\n\2/gm;
  while ((m = fencedCreateRegex.exec(normalized)) !== null) {
    const file = m[1].trim();
    if (createdFiles.has(file)) continue;
    createdFiles.add(file);
    edits.push({
      kind: "create",
      file,
      content: m[3],
    });
  }

  return edits;
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split("\n").length;
}

export async function applyDelegatedEdits(options: {
  workspaceRoot: string;
  edits: DelegatedEdit[];
  dryRun: boolean;
  allowCreate: boolean;
}): Promise<ApplyEditsResult> {
  const { workspaceRoot, edits, dryRun, allowCreate } = options;

  if (edits.length === 0) {
    return {
      ok: false,
      dryRun,
      filesModified: [],
      diffPreview: "",
      errors: [
        "No valid FILE:/SEARCH-REPLACE or CREATE_FILE: blocks were found in the web AI response.",
      ],
    };
  }

  const errors: string[] = [];
  // Staged final content per absPath
  const staged = new Map<
    string,
    {
      absPath: string;
      relPath: string;
      existed: boolean;
      originalContent: string;
      currentContent: string;
      eol: "\r\n" | "\n";
      linesAdded: number;
      linesRemoved: number;
      diffChunks: string[];
    }
  >();

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    try {
      const { absPath, relPath } = await resolveSafePath(
        workspaceRoot,
        edit.file,
        edit.kind === "create"
      );

      if (edit.kind === "create") {
        if (!allowCreate) {
          errors.push(`Edit #${i + 1} (${relPath}): Creating new files is disabled (allow_create=false).`);
          continue;
        }
        let exists = false;
        try {
          await fs.access(absPath);
          exists = true;
        } catch {
          exists = false;
        }
        if (exists) {
          errors.push(`Edit #${i + 1} (${relPath}): File already exists; use FILE: SEARCH/REPLACE instead of CREATE_FILE:.`);
          continue;
        }
        staged.set(absPath, {
          absPath,
          relPath,
          existed: false,
          originalContent: "",
          currentContent: edit.content,
          eol: "\n",
          linesAdded: countLines(edit.content),
          linesRemoved: 0,
          diffChunks: [`+++ ${relPath} (new file, ${countLines(edit.content)} lines)`],
        });
        continue;
      }

      // edit.kind === "edit"
      let entry = staged.get(absPath);
      if (!entry) {
        const raw = await fs.readFile(absPath, "utf8");
        const eol: "\r\n" | "\n" = raw.includes("\r\n") ? "\r\n" : "\n";
        const normalized = raw.replace(/\r\n/g, "\n");
        entry = {
          absPath,
          relPath,
          existed: true,
          originalContent: raw,
          currentContent: normalized,
          eol,
          linesAdded: 0,
          linesRemoved: 0,
          diffChunks: [],
        };
        staged.set(absPath, entry);
      }

      const firstIdx = entry.currentContent.indexOf(edit.search);
      if (firstIdx === -1) {
        errors.push(
          `Edit #${i + 1} (${relPath}): SEARCH block not found verbatim in file.`
        );
        continue;
      }
      const secondIdx = entry.currentContent.indexOf(
        edit.search,
        firstIdx + edit.search.length
      );
      if (secondIdx !== -1) {
        errors.push(
          `Edit #${i + 1} (${relPath}): SEARCH block matched multiple locations; must be unique.`
        );
        continue;
      }

      entry.currentContent =
        entry.currentContent.slice(0, firstIdx) +
        edit.replace +
        entry.currentContent.slice(firstIdx + edit.search.length);

      const removed = countLines(edit.search);
      const added = countLines(edit.replace);
      entry.linesRemoved += removed;
      entry.linesAdded += added;

      const previewRemoved = edit.search
        .split("\n")
        .slice(0, 6)
        .map((l) => `- ${l}`)
        .join("\n");
      const previewAdded = edit.replace
        .split("\n")
        .slice(0, 6)
        .map((l) => `+ ${l}`)
        .join("\n");
      entry.diffChunks.push(`--- ${relPath}\n${previewRemoved}\n${previewAdded}`);
    } catch (err) {
      errors.push(
        `Edit #${i + 1} (${edit.file}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // Atomic all-or-nothing check
  if (errors.length > 0) {
    return {
      ok: false,
      dryRun,
      filesModified: [],
      diffPreview: "",
      errors,
    };
  }

  const filesModified: FileChangeSummary[] = [];
  const diffSections: string[] = [];
  let backupId: string | undefined;

  if (!dryRun) {
    const rootReal = await fs.realpath(path.resolve(workspaceRoot));
    backupId = `${new Date().toISOString().replace(/[:.]/g, "-")}_${randomUUID().slice(0, 8)}`;
    const backupDir = path.join(rootReal, ".agy-backups", backupId);
    await fs.mkdir(backupDir, { recursive: true });

    const manifestEntries: BackupManifestEntry[] = [];

    for (const entry of staged.values()) {
      if (entry.existed) {
        const backupFileRel = path.join("files", entry.relPath);
        const backupFileAbs = path.join(backupDir, backupFileRel);
        await fs.mkdir(path.dirname(backupFileAbs), { recursive: true });
        await fs.writeFile(backupFileAbs, entry.originalContent, "utf8");
        manifestEntries.push({
          relPath: entry.relPath,
          existed: true,
          backupRelPath: backupFileRel.replace(/\\/g, "/"),
        });
      } else {
        manifestEntries.push({
          relPath: entry.relPath,
          existed: false,
        });
      }

      const finalText =
        entry.eol === "\r\n"
          ? entry.currentContent.replace(/\n/g, "\r\n")
          : entry.currentContent;
      await fs.mkdir(path.dirname(entry.absPath), { recursive: true });
      await fs.writeFile(entry.absPath, finalText, "utf8");
    }

    const manifest: BackupManifest = {
      backupId,
      createdAt: new Date().toISOString(),
      entries: manifestEntries,
    };
    await fs.writeFile(
      path.join(backupDir, "manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf8"
    );
  }

  for (const entry of staged.values()) {
    filesModified.push({
      path: entry.relPath,
      action: entry.existed ? "modified" : "created",
      linesAdded: entry.linesAdded,
      linesRemoved: entry.linesRemoved,
    });
    diffSections.push(...entry.diffChunks);
  }

  return {
    ok: true,
    dryRun,
    backupId,
    filesModified,
    diffPreview: diffSections.join("\n\n").slice(0, 4000),
  };
}

export async function rollbackDelegatedEdits(
  workspaceRoot: string,
  backupId: string
): Promise<RollbackResult> {
  if (!/^[a-zA-Z0-9._-]+$/.test(backupId)) {
    return {
      ok: false,
      backupId,
      restored: [],
      removedCreated: [],
      error: "Invalid backup_id format.",
    };
  }

  try {
    const rootReal = await fs.realpath(path.resolve(workspaceRoot));
    const backupDir = path.join(rootReal, ".agy-backups", backupId);
    const manifestRaw = await fs.readFile(
      path.join(backupDir, "manifest.json"),
      "utf8"
    );
    const manifest = JSON.parse(manifestRaw) as BackupManifest;

    const restored: string[] = [];
    const removedCreated: string[] = [];

    for (const entry of manifest.entries) {
      const { absPath, relPath } = await resolveSafePath(
        rootReal,
        entry.relPath,
        true
      );
      if (entry.existed && entry.backupRelPath) {
        const src = path.join(backupDir, entry.backupRelPath);
        const content = await fs.readFile(src, "utf8");
        await fs.mkdir(path.dirname(absPath), { recursive: true });
        await fs.writeFile(absPath, content, "utf8");
        restored.push(relPath);
      } else if (!entry.existed) {
        try {
          await fs.unlink(absPath);
          removedCreated.push(relPath);
        } catch {
          // Already removed
        }
      }
    }

    return {
      ok: true,
      backupId,
      restored,
      removedCreated,
    };
  } catch (err) {
    return {
      ok: false,
      backupId,
      restored: [],
      removedCreated: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
