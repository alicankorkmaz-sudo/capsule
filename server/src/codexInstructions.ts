import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexGlobalInstructionsPath } from "./paths";
import { readTextIfExists } from "./storage";
import type { RuntimeContext } from "./types";

export interface ExpandOptions {
  /**
   * Real paths of files Codex already loads on its own. Imports of them are
   * dropped instead of inlined, so the text does not reach Codex twice.
   */
  alreadyLoaded?: string[];
}

/**
 * Codex always reads its global AGENTS.md (or AGENTS.override.md). When a
 * profile imports that same file, e.g. one ~/AGENTS.md shared by Claude and
 * Codex through a symlink, the project copy must not repeat it.
 */
export async function codexAlreadyLoaded(ctx: RuntimeContext): Promise<string[]> {
  const globalPath = await codexGlobalInstructionsPath(ctx);
  const real = await fs.realpath(globalPath).catch(() => undefined);
  return real ? [real] : [];
}

/** Codex's default `project_doc_max_bytes`; anything past it is cut off. */
export const CODEX_DOC_MAX_BYTES = 32 * 1024;

/** Same depth Claude Code follows `@path` imports to. */
const MAX_IMPORT_DEPTH = 5;

/**
 * Inline Claude-style `@path` imports so the text works in Codex, which reads
 * instruction files literally and would otherwise see only the `@path` line.
 *
 * Only an import that stands alone on its line is expanded, and never inside a
 * fenced code block. Relative paths resolve against the importing file's
 * directory (`baseDir` for the top-level text); `~` is the home directory.
 * Unreadable, cyclic or too deeply nested imports are left as written and
 * reported in `warnings`.
 */
export async function expandInstructionImports(
  text: string,
  baseDir: string,
  homeDir: string = os.homedir(),
  options: ExpandOptions = {}
): Promise<{ text: string; warnings: string[] }> {
  const warnings: string[] = [];
  const skip = new Set(options.alreadyLoaded ?? []);
  const expanded = await expand(text, baseDir, homeDir, [], warnings, skip);
  // A section whose only content was a skipped import would be left as a bare heading.
  return { text: expanded === text ? expanded : dropEmptySections(expanded), warnings };
}

/** Removes `## ` headings with nothing but blank lines before the next heading or the end. */
function dropEmptySections(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = undefined;
    }
    if (!fence && /^## /.test(line)) {
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next === lines.length || /^#{1,2} /.test(lines[next])) {
        index = next - 1;
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

async function expand(
  text: string,
  baseDir: string,
  homeDir: string,
  chain: string[],
  warnings: string[],
  skip: Set<string>
): Promise<string> {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = undefined;
      out.push(line);
      continue;
    }
    const importMatch = fence ? null : /^\s*@(\S+)\s*$/.exec(line);
    if (!importMatch) {
      out.push(line);
      continue;
    }
    const target = resolveImport(importMatch[1], baseDir, homeDir);
    if (skip.size && skip.has(await fs.realpath(target).catch(() => target))) continue;
    if (chain.includes(target)) {
      warnings.push(`Instruction import ${importMatch[1]} is circular; left as written for Codex.`);
      out.push(line);
      continue;
    }
    if (chain.length >= MAX_IMPORT_DEPTH) {
      warnings.push(`Instruction import ${importMatch[1]} is nested too deeply; left as written for Codex.`);
      out.push(line);
      continue;
    }
    const content = await readTextIfExists(target).catch(() => undefined);
    if (content === undefined) {
      warnings.push(`Instruction import ${importMatch[1]} could not be read; Codex will not see it.`);
      out.push(line);
      continue;
    }
    out.push(
      (await expand(content, path.dirname(target), homeDir, [...chain, target], warnings, skip)).replace(/\n+$/, "")
    );
  }
  return out.join("\n");
}

function resolveImport(raw: string, baseDir: string, homeDir: string): string {
  if (raw === "~" || raw.startsWith("~/")) return path.join(homeDir, raw.slice(1));
  return path.resolve(baseDir, raw);
}

export interface InstructionImport {
  /** Resolved absolute path. */
  path: string;
  exists: boolean;
}

/**
 * Every file the text pulls in through `@path` imports, followed recursively
 * the same way `expandInstructionImports` does. With `absoluteOnly`, top-level
 * imports relative to `baseDir` are skipped (they resolve per project).
 */
export async function listInstructionImports(
  text: string,
  baseDir: string,
  homeDir: string = os.homedir(),
  options: { absoluteOnly?: boolean } = {}
): Promise<InstructionImport[]> {
  const found = new Map<string, InstructionImport>();
  const visit = async (body: string, dir: string, chain: string[], top: boolean): Promise<void> => {
    let fence: string | undefined;
    for (const line of body.split("\n")) {
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        if (!fence) fence = fenceMatch[1][0];
        else if (fenceMatch[1][0] === fence) fence = undefined;
        continue;
      }
      const importMatch = fence ? null : /^\s*@(\S+)\s*$/.exec(line);
      if (!importMatch) continue;
      const raw = importMatch[1];
      if (top && options.absoluteOnly && !(raw === "~" || raw.startsWith("~/") || path.isAbsolute(raw))) continue;
      const target = resolveImport(raw, dir, homeDir);
      if (chain.includes(target) || chain.length >= MAX_IMPORT_DEPTH || found.has(target)) continue;
      const content = await readTextIfExists(target).catch(() => undefined);
      found.set(target, { path: target, exists: content !== undefined });
      if (content !== undefined) await visit(content, path.dirname(target), [...chain, target], false);
    }
  };
  await visit(text, baseDir, [], true);
  return [...found.values()];
}

/**
 * True when re-expanding the Claude instructions now would give Codex a
 * different text than the one on disk, i.e. an imported file changed.
 */
export async function codexCopyIsStale(
  claudeText: string,
  codexText: string,
  baseDir: string,
  homeDir: string = os.homedir(),
  options: ExpandOptions = {}
): Promise<boolean> {
  const expanded = await expandInstructionImports(claudeText, baseDir, homeDir, options);
  return expanded.text !== codexText;
}
