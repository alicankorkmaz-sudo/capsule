import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  Capability,
  CapabilityKind,
  CompiledProfile,
  HookCapability,
  InstalledPlugin,
  LaunchTarget,
  Profile,
  ProfileStore,
  ProfileSummary,
  ProjectAssignment,
  RuntimeContext
} from "./types";
import { CapabilityKindSchema, HookHandlerSchema, McpServerConfigSchema } from "./types";
import { McpManager } from "./manager";
import { isNotFound, readCapabilitySource, readSkillDirectory, skippedWarnings } from "./capabilitySource";
import {
  assignmentKey,
  capabilityFingerprint,
  createCustomPluginWorkspace,
  createId,
  customPluginsRoot,
  findAssignment,
  listCapabilities,
  listProfiles,
  listWorkspaceFiles,
  readProfileStore,
  readWorkspaceFile,
  removeWorkspaceFile,
  runtimeRoot,
  writeProfileStore,
  writeWorkspaceFile
} from "./profileStorage";
import {
  CODEX_DOC_MAX_BYTES,
  codexAlreadyLoaded,
  codexCopyIsStale,
  expandInstructionImports,
  listInstructionImports
} from "./codexInstructions";
import { claudeConfigDir, codexGlobalInstructionsPath, codexHomeDir } from "./paths";
import {
  assertValidExtends,
  directChildren,
  effectiveCapabilityIds,
  selfAndDescendants
} from "./profileInheritance";
import {
  backupExists,
  backupFile,
  ensureDir,
  pathExists,
  readJsonFile,
  readTextIfExists,
  restoreBackup,
  withPinnedBackups,
  writeJsonFileSafe,
  writeTextFileSafe
} from "./storage";

const execFileAsync = promisify(execFile);
const PROFILE_KEYS = new Set([
  "hooks",
  "disableAllHooks",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "plugins",
  "skillOverrides",
  "enableAllProjectMcpServers"
]);

interface TerminalApp {
  /** Application bundle name, without the .app suffix. */
  id: string;
  /** Name used in warnings shown to the user. */
  name: string;
  /** Value TERM_PROGRAM carries when Capsule runs inside this terminal. */
  termProgram?: string;
  /** Resolved bundle path; filled in once the app is located on disk. */
  appPath: string;
}

/**
 * Terminals we know how to open, in fallback order. Terminal.app is last because
 * it ships with macOS and therefore always matches.
 */
const TERMINAL_APPS: TerminalApp[] = [
  { id: "Ghostty", name: "Ghostty", termProgram: "ghostty", appPath: "" },
  { id: "iTerm", name: "iTerm2", termProgram: "iTerm.app", appPath: "" },
  { id: "WezTerm", name: "WezTerm", termProgram: "WezTerm", appPath: "" },
  { id: "Alacritty", name: "Alacritty", termProgram: "alacritty", appPath: "" },
  { id: "kitty", name: "kitty", appPath: "" },
  { id: "Warp", name: "Warp", termProgram: "WarpTerminal", appPath: "" },
  { id: "Terminal", name: "Terminal", termProgram: "Apple_Terminal", appPath: "" }
];

export interface CapabilityInput {
  kind: CapabilityKind;
  name: string;
  description?: string;
  config?: unknown;
  pluginId?: string;
  installPath?: string;
  version?: string;
  scope?: string;
  rootPath?: string;
  content?: string;
  files?: Record<string, string>;
  /** Skill/instruction source to link; `null` clears an existing link on update. */
  sourcePath?: string | null;
  event?: string;
  matcher?: string;
  handlers?: unknown[];
}

export type CapabilitySyncStatus = "updated" | "unchanged" | "missing" | "unlinked" | "failed";

export interface CapabilitySyncResult {
  id: string;
  kind: CapabilityKind;
  name: string;
  sourcePath?: string;
  status: CapabilitySyncStatus;
  /** What differs from the stored snapshot: "content", "+file", "-file", "~file". */
  changes: string[];
  warnings: string[];
  error?: string;
}

export interface ProfileInput {
  name: string;
  description?: string;
  capabilityIds?: string[];
  /** Parent profile ids; replaces the current list when given. */
  extends?: string[];
}

export interface ApplyPreview {
  projectPath: string;
  profile: Profile;
  settingsPath: string;
  instructionsPath: string;
  /** `AGENTS.override.md`: the same instructions, written for Codex. */
  codexInstructionsPath: string;
  /**
   * The global instruction file Codex loads in every session on its own,
   * whatever the profile (Vanilla included). Absent when there is none.
   */
  codexGlobalInstructionsPath?: string;
  needsOwnershipConfirmation: boolean;
  drifted: boolean;
  warnings: string[];
  outputs: { settings: string; instructions: string; codexInstructions: string; mcp: string };
}

export interface ImportCandidate {
  id: string;
  kind: CapabilityKind;
  name: string;
  sourcePath: string;
  summary?: string;
  /** Problems found while reading the source, e.g. skill files that were skipped. */
  warnings?: string[];
  /** Global config (read in every project) or one project's own files. */
  scope: "global" | "project";
  /**
   * The catalog entry this candidate already corresponds to, by import id,
   * linked source or identical content. `changed` means the source differs
   * from the catalog copy (use sync rather than importing again).
   */
  /** same/changed: this source is the entry; included: an entry already @imports it. */
  catalog?: { id: string; name: string; status: "same" | "changed" | "included" };
  /** Files an instruction pulls in through `@path` imports. */
  imports?: Array<{ path: string; exists: boolean }>;
}

interface ImportDescriptor {
  kind: CapabilityKind;
  name: string;
  sourcePath: string;
  meta: Record<string, unknown>;
}

export interface InstructionSourceFile {
  path: string;
  role: "source" | "import";
  exists: boolean;
  content: string;
}

export class ProfileManager {
  private readonly mcp: McpManager;
  private readonly importCandidates = new Map<string, ImportDescriptor>();

  constructor(private readonly ctx: RuntimeContext) {
    this.mcp = new McpManager(ctx);
  }

  async getOverview(projectPath?: string) {
    const store = await readProfileStore(this.ctx);
    const assignments = await this.assignmentStatuses(store);
    const capabilities = await Promise.all(
      listCapabilities(store).map(async (item) => {
        const masked = maskCapability(item);
        if (item.kind !== "instruction") return masked;
        const base = item.sourcePath ? path.dirname(path.resolve(item.sourcePath)) : this.ctx.homeDir;
        const imports = await listInstructionImports(item.content, base, this.ctx.homeDir, {
          absoluteOnly: !item.sourcePath
        }).catch(() => []);
        return imports.length ? { ...masked, imports } : masked;
      })
    );
    return {
      capabilities,
      profiles: listProfiles(store).map((profile) => summarizeProfile(store, profile)),
      assignments,
      selectedAssignment: projectPath
        ? assignments.find((item) => item.projectPath === path.resolve(projectPath))
        : undefined
    };
  }

  async listCapabilities(): Promise<Capability[]> {
    return listCapabilities(await readProfileStore(this.ctx)).map(maskCapability);
  }

  async getCapability(id: string, raw = false): Promise<Capability | undefined> {
    const item = (await readProfileStore(this.ctx)).capabilities[id];
    return item ? (raw ? item : maskCapability(item)) : undefined;
  }

  async createCapability(input: CapabilityInput): Promise<Capability> {
    const store = await readProfileStore(this.ctx);
    const now = new Date().toISOString();
    const id = createId(input.kind);
    const hydratedInput =
      input.kind === "custom-plugin" && !input.rootPath
        ? {
            ...input,
            rootPath: await createCustomPluginWorkspace(this.ctx, id, input.name)
          }
        : input;
    const item = validateCapabilityInput(hydratedInput, {
      id,
      createdAt: now,
      updatedAt: now
    });
    const equivalent = Object.values(store.capabilities).find(
      (existing) => capabilityFingerprint(existing) === capabilityFingerprint(item)
    );
    if (equivalent) {
      if (adoptSourcePath(equivalent, item)) {
        await writeProfileStore(this.ctx, store, `link ${equivalent.kind} capability ${equivalent.name}`);
      }
      return maskCapability(equivalent);
    }
    store.capabilities[item.id] = item;
    await writeProfileStore(this.ctx, store, `create ${item.kind} capability ${item.name}`);
    return maskCapability(item);
  }

  async updateCapability(id: string, input: Partial<CapabilityInput>): Promise<Capability> {
    const store = await readProfileStore(this.ctx);
    const current = store.capabilities[id];
    if (!current) throw new Error("Capability not found.");
    if (input.kind && input.kind !== current.kind) throw new Error("Capability kind cannot change.");
    const merged = capabilityToInput(current, input);
    const next = validateCapabilityInput(merged, {
      id,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString()
    });
    const equivalent = Object.values(store.capabilities).find(
      (existing) => existing.id !== id && capabilityFingerprint(existing) === capabilityFingerprint(next)
    );
    if (equivalent) {
      adoptSourcePath(equivalent, next);
      replaceCapabilityReferences(store, id, equivalent.id);
      delete store.capabilities[id];
      await writeProfileStore(this.ctx, store, `merge duplicate ${next.kind} capability ${next.name}`);
      return maskCapability(equivalent);
    }
    store.capabilities[id] = next;
    // Description- or source-link-only edits don't change what apply writes.
    if (current.name !== next.name || capabilityFingerprint(current) !== capabilityFingerprint(next)) {
      markProfilesPending(store, id);
    }
    await writeProfileStore(this.ctx, store, `update ${next.kind} capability ${next.name}`);
    return maskCapability(next);
  }

  async deleteCapability(id: string): Promise<void> {
    const store = await readProfileStore(this.ctx);
    const item = store.capabilities[id];
    if (!item) throw new Error("Capability not found.");
    const usedBy = Object.values(store.profiles).filter((profile) => profile.capabilityIds.includes(id));
    if (usedBy.length) {
      throw new Error(`Capability is used by: ${usedBy.map((profile) => profile.name).join(", ")}`);
    }
    delete store.capabilities[id];
    await writeProfileStore(this.ctx, store, `delete ${item.kind} capability ${item.name}`);
  }

  async createProfile(input: ProfileInput): Promise<Profile> {
    const store = await readProfileStore(this.ctx);
    validateReferences(store, input.capabilityIds ?? []);
    const now = new Date().toISOString();
    const profile: Profile = {
      id: createId("profile"),
      name: requiredName(input.name),
      description: cleanOptional(input.description),
      capabilityIds: unique(input.capabilityIds ?? []),
      createdAt: now,
      updatedAt: now
    };
    setExtends(profile, input.extends);
    assertUniqueProfileName(store, profile.name);
    assertValidExtends(store.profiles, profile);
    store.profiles[profile.id] = profile;
    await writeProfileStore(this.ctx, store, `create profile ${profile.name}`);
    return profile;
  }

  async updateProfile(id: string, input: Partial<ProfileInput>): Promise<Profile> {
    const store = await readProfileStore(this.ctx);
    const current = store.profiles[id];
    if (!current) throw new Error("Profile not found.");
    if (current.system) throw new Error("The Vanilla system profile cannot be edited.");
    const capabilityIds = unique(input.capabilityIds ?? current.capabilityIds);
    validateReferences(store, capabilityIds);
    const next: Profile = {
      ...current,
      name: input.name === undefined ? current.name : requiredName(input.name),
      description:
        input.description === undefined ? current.description : cleanOptional(input.description),
      capabilityIds,
      updatedAt: new Date().toISOString()
    };
    if (input.extends !== undefined) setExtends(next, input.extends);
    assertUniqueProfileName(store, next.name, id);
    assertValidExtends(store.profiles, next);
    store.profiles[id] = next;
    // Every profile inheriting from this one compiles differently now too.
    markAssignmentsPending(store, selfAndDescendants(store.profiles, id));
    await writeProfileStore(this.ctx, store, `update profile ${next.name}`);
    return next;
  }

  async deleteProfile(id: string): Promise<void> {
    const store = await readProfileStore(this.ctx);
    const profile = store.profiles[id];
    if (!profile) throw new Error("Profile not found.");
    if (profile.system) throw new Error("The Vanilla system profile cannot be deleted.");
    const children = directChildren(store.profiles, id);
    if (children.length) {
      const names = children.map((child) => `"${child.name}"`).join(", ");
      throw new Error(
        `Profile "${profile.name}" is extended by ${names}. Remove it from their extends first ` +
          `(caps profiles edit <profile> --remove-extends "${profile.name}").`
      );
    }
    const assigned = Object.values(store.assignments).filter((item) => item.profileId === id);
    if (assigned.length) throw new Error("Deactivate or switch projects using this profile first.");
    delete store.profiles[id];
    await writeProfileStore(this.ctx, store, `delete profile ${profile.name}`);
  }

  async discoverInstalledPlugins(): Promise<InstalledPlugin[]> {
    try {
      const { stdout } = await execFileAsync("claude", ["plugin", "list", "--json"], {
        maxBuffer: 10 * 1024 * 1024
      });
      const parsed = JSON.parse(stdout) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(isInstalledPlugin)
        .map((item) => ({
          id: item.id,
          version: item.version,
          scope: item.scope,
          enabled: item.enabled,
          installPath: item.installPath
        }));
    } catch (err) {
      throw new Error(`Could not read installed Claude plugins: ${errorMessage(err)}`);
    }
  }

  async syncInstalledPlugins(): Promise<Capability[]> {
    const plugins = await this.discoverInstalledPlugins();
    const store = await readProfileStore(this.ctx);
    const now = new Date().toISOString();
    for (const plugin of plugins) {
      const id = `installed-plugin-${hash(plugin.id).slice(0, 16)}`;
      const current = store.capabilities[id];
      store.capabilities[id] = {
        id,
        kind: "installed-plugin",
        name: plugin.id,
        description: `Installed Claude plugin (${plugin.scope ?? "unknown"} scope)`,
        pluginId: plugin.id,
        version: plugin.version,
        scope: plugin.scope,
        installPath: plugin.installPath,
        createdAt: current?.createdAt ?? now,
        updatedAt: now
      };
    }
    await writeProfileStore(this.ctx, store, "refresh installed Claude plugins");
    return listCapabilities(store).map(maskCapability);
  }

  async forkPlugin(capabilityId: string, name?: string): Promise<Capability> {
    const store = await readProfileStore(this.ctx);
    const source = store.capabilities[capabilityId];
    if (!source || source.kind !== "installed-plugin") {
      throw new Error("Only an installed plugin can be copied into a custom workspace.");
    }
    const now = new Date().toISOString();
    const id = createId("custom-plugin");
    const displayName = requiredName(name ?? `${source.name} custom`);
    const rootPath = await createCustomPluginWorkspace(this.ctx, id, displayName, source.installPath);
    const item: Capability = {
      id,
      kind: "custom-plugin",
      name: displayName,
      description: `Editable copy of ${source.pluginId}`,
      rootPath,
      createdAt: now,
      updatedAt: now
    };
    store.capabilities[id] = item;
    await writeProfileStore(this.ctx, store, `fork plugin ${source.pluginId}`);
    return item;
  }

  async listPluginFiles(capabilityId: string): Promise<string[]> {
    return listWorkspaceFiles(await this.customPluginRoot(capabilityId));
  }

  async readPluginFile(capabilityId: string, filePath: string): Promise<string> {
    return readWorkspaceFile(await this.customPluginRoot(capabilityId), filePath);
  }

  async writePluginFile(capabilityId: string, filePath: string, content: string): Promise<void> {
    const root = await this.customPluginRoot(capabilityId);
    await writeWorkspaceFile(this.ctx, root, filePath, content);
    const store = await readProfileStore(this.ctx);
    const item = store.capabilities[capabilityId];
    if (item) {
      item.updatedAt = new Date().toISOString();
      markProfilesPending(store, capabilityId);
      await writeProfileStore(this.ctx, store, `update custom plugin ${item.name}`);
    }
  }

  async removePluginFile(capabilityId: string, filePath: string): Promise<void> {
    const root = await this.customPluginRoot(capabilityId);
    await removeWorkspaceFile(this.ctx, root, filePath);
    const store = await readProfileStore(this.ctx);
    const item = store.capabilities[capabilityId];
    if (item) {
      item.updatedAt = new Date().toISOString();
      markProfilesPending(store, capabilityId);
      await writeProfileStore(this.ctx, store, `delete custom plugin file ${filePath}`);
    }
  }

  async validateCustomPlugin(capabilityId: string): Promise<{ ok: boolean; output: string }> {
    const root = await this.customPluginRoot(capabilityId);
    try {
      const { stdout, stderr } = await execFileAsync("claude", ["plugin", "validate", root], {
        maxBuffer: 2 * 1024 * 1024
      });
      return { ok: true, output: `${stdout}${stderr}`.trim() };
    } catch (err) {
      const output = commandOutput(err);
      return { ok: false, output: output || errorMessage(err) };
    }
  }

  async compileProfile(profileId: string, projectPath: string): Promise<CompiledProfile> {
    const store = await readProfileStore(this.ctx);
    const profile = store.profiles[profileId];
    if (!profile) throw new Error("Profile not found.");
    // Strict: a missing parent or an inheritance cycle fails the compile
    // instead of silently applying a partial profile.
    const capabilityIds = effectiveCapabilityIds(store.profiles, profileId, { strict: true });
    const settings: Record<string, unknown> = {};
    const hooks: Record<string, unknown[]> = {};
    const instructions: string[] = [];
    const mcpServers: Record<string, Record<string, unknown>> = {};
    const pluginDirs: string[] = [];
    const skills: Capability[] = [];
    const warnings: string[] = [];

    // Installed plugins live under version-pinned paths
    // (…/cache/<marketplace>/<plugin>/<version>), so a stored installPath goes
    // stale the moment the plugin is updated and the profile would keep
    // launching the old version. Re-resolve against the live inventory at
    // compile time, but lazily — a profile with no installed plugins must not
    // pay for shelling out to `claude`.
    const staleCapabilities: { capabilityId: string; plugin: InstalledPlugin }[] = [];
    let livePlugins: InstalledPlugin[] | undefined;
    const resolveInstalled = async (pluginId: string): Promise<InstalledPlugin | undefined> => {
      livePlugins ??= await this.discoverInstalledPlugins().catch(() => []);
      return livePlugins.find((plugin) => plugin.id === pluginId);
    };

    for (const capabilityId of capabilityIds) {
      const item = store.capabilities[capabilityId];
      if (!item) throw new Error(`Profile references missing capability: ${capabilityId}`);
      switch (item.kind) {
        case "mcp":
          if (mcpServers[item.name]) throw new Error(`Duplicate MCP server name: ${item.name}`);
          mcpServers[item.name] = item.config;
          break;
        case "installed-plugin": {
          // Claude caches plugins under a version-pinned path
          // (…/plugins/cache/<marketplace>/<plugin>/<version>) and keeps the
          // old directory after an update, so a stored installPath stays valid
          // while silently pointing at the superseded version. Whenever the
          // path is one Claude manages, the live inventory is authoritative.
          // Paths outside that cache are left alone: they are pinned on
          // purpose and redirecting them would swap the user's plugin out.
          let installPath = item.installPath;
          if (isManagedPluginPath(this.ctx, installPath)) {
            const live = await resolveInstalled(item.pluginId);
            if (live && live.installPath !== installPath && (await pathExists(live.installPath))) {
              if (live.version && live.version !== item.version) {
                warnings.push(
                  `Plugin "${item.pluginId}" updated from ${item.version ?? "an unknown version"} to ` +
                    `${live.version}; using the installed version.`
                );
              }
              installPath = live.installPath;
              staleCapabilities.push({ capabilityId, plugin: live });
            }
          }
          if (!(await pathExists(installPath))) {
            throw new Error(`Installed plugin is missing: ${item.pluginId}`);
          }
          pluginDirs.push(installPath);
          await mergeBundledMcpServers(installPath, item.name, mcpServers, warnings);
          break;
        }
        case "custom-plugin":
          await this.assertCustomPluginPath(item.rootPath);
          pluginDirs.push(item.rootPath);
          await mergeBundledMcpServers(item.rootPath, item.name, mcpServers, warnings);
          break;
        case "skill":
          skills.push(item);
          break;
        case "hook": {
          const handlers = item.handlers.map((handler) => HookHandlerSchema.parse(handler));
          const group: Record<string, unknown> = { hooks: handlers };
          if (item.matcher) group.matcher = item.matcher;
          hooks[item.event] ??= [];
          const canonical = JSON.stringify(group);
          if (!hooks[item.event].some((existing) => JSON.stringify(existing) === canonical)) {
            hooks[item.event].push(group);
          }
          break;
        }
        case "instruction":
          instructions.push(`## ${item.name}\n\n${item.content.trim()}`);
          break;
      }
    }
    if (Object.keys(hooks).length) settings.hooks = hooks;

    // Compile reads the live inventory anyway, so fold what it learned back
    // into the catalog: without this the stored version stays stale in the UI
    // until someone triggers a manual plugin sync.
    if (staleCapabilities.length) {
      const fresh = await readProfileStore(this.ctx);
      const now = new Date().toISOString();
      let changed = false;
      for (const { capabilityId, plugin } of staleCapabilities) {
        const target = fresh.capabilities[capabilityId];
        if (!target || target.kind !== "installed-plugin") continue;
        target.installPath = plugin.installPath;
        target.version = plugin.version;
        target.scope = plugin.scope;
        target.updatedAt = now;
        changed = true;
      }
      if (changed) await writeProfileStore(this.ctx, fresh, "refresh updated plugin versions");
    }

    const runtimeDir = this.projectRuntimeDir(projectPath);
    const syntheticPluginDir = skills.length ? path.join(runtimeDir, "profile-skills") : undefined;
    if (syntheticPluginDir) pluginDirs.push(syntheticPluginDir);
    if (profile.system === "vanilla" && capabilityIds.length) {
      warnings.push("Vanilla ignores capability references and always launches in safe mode.");
    }
    return {
      profile,
      effectiveCapabilityIds: capabilityIds,
      settings,
      instructions: instructions.length
        ? `# Profile: ${profile.name}\n\n${instructions.join("\n\n")}\n`
        : `# Profile: ${profile.name}\n`,
      mcpConfig: { mcpServers },
      pluginDirs: unique(pluginDirs),
      syntheticPluginDir,
      warnings
    };
  }

  async previewApply(profileId: string, projectPath: string): Promise<ApplyPreview> {
    const resolvedProject = path.resolve(projectPath);
    const compiled = await this.compileProfile(profileId, resolvedProject);
    const settingsPath = projectSettingsPath(resolvedProject);
    const instructionsPath = projectInstructionsPath(resolvedProject);
    const codexInstructionsPath = projectCodexInstructionsPath(resolvedProject);
    const store = await readProfileStore(this.ctx);
    const assignment = findAssignment(store, resolvedProject);
    const drifted = assignment
      ? (await this.projectHash(resolvedProject, assignment.codexInstructions)) !== assignment.appliedHash
      : false;
    // Codex reads instruction files literally, so `@path` imports that Claude
    // would follow are inlined into the copy Codex gets.
    const codex = await expandInstructionImports(compiled.instructions, resolvedProject, this.ctx.homeDir, {
      alreadyLoaded: await codexAlreadyLoaded(this.ctx)
    });
    const warnings = [...compiled.warnings, ...codex.warnings];
    if (Buffer.byteLength(codex.text, "utf8") > CODEX_DOC_MAX_BYTES) {
      warnings.push(
        `The profile's instructions exceed Codex's default ${CODEX_DOC_MAX_BYTES / 1024} KiB project doc limit; ` +
          "Codex will truncate them unless project_doc_max_bytes is raised."
      );
    }
    return {
      projectPath: resolvedProject,
      profile: compiled.profile,
      settingsPath,
      instructionsPath,
      codexInstructionsPath,
      codexGlobalInstructionsPath: await existingCodexGlobal(this.ctx),
      needsOwnershipConfirmation:
        !assignment &&
        ((await pathExists(settingsPath)) ||
          (await pathExists(instructionsPath)) ||
          (await pathExists(codexInstructionsPath))),
      drifted,
      warnings,
      outputs: {
        settings: `${JSON.stringify(compiled.settings, null, 2)}\n`,
        instructions: compiled.instructions,
        codexInstructions: codex.text,
        mcp: `${JSON.stringify(compiled.mcpConfig, null, 2)}\n`
      }
    };
  }

  async applyProfile(
    profileId: string,
    projectPath: string,
    options: { confirmOwnership?: boolean; force?: boolean } = {}
  ): Promise<ProjectAssignment> {
    const resolvedProject = path.resolve(projectPath);
    const preview = await this.previewApply(profileId, resolvedProject);
    if (preview.needsOwnershipConfirmation && !options.confirmOwnership) {
      throw new Error("Existing local Claude or Codex files require ownership confirmation before applying.");
    }
    if (preview.drifted && !options.force) {
      throw new Error("Managed Claude or Codex files changed outside Capsule. Resolve drift before applying.");
    }
    const store = await readProfileStore(this.ctx);
    const previous = findAssignment(store, resolvedProject);
    if (previous && previous.profileId !== profileId && (await this.hasActiveSession(resolvedProject))) {
      throw new Error("Close active Claude sessions for this project before switching profiles.");
    }
    const backupGroupId = `profile-apply-${Date.now()}-${hash(resolvedProject).slice(0, 8)}`;
    const originalBackupIds = previous?.originalBackupIds ?? [
      (await backupFile(this.ctx, preview.settingsPath, `adopt ${resolvedProject}`, backupGroupId)).id,
      (await backupFile(this.ctx, preview.instructionsPath, `adopt ${resolvedProject}`, backupGroupId)).id
    ];
    // Projects applied before Capsule wrote Codex instructions, and fresh
    // ones alike: whatever sits at AGENTS.override.md now is the original.
    if (!previous?.codexInstructions) {
      originalBackupIds.push(
        (await backupFile(this.ctx, preview.codexInstructionsPath, `adopt ${resolvedProject}`, backupGroupId)).id
      );
    }

    // Until the assignment below lands in profiles.json, nothing else marks
    // the originals as protected — pin them so the backups taken by the
    // writes in between cannot auto-prune them away.
    return withPinnedBackups(originalBackupIds, async () => {
      try {
        await writeJsonFileSafe(
          this.ctx,
          preview.settingsPath,
          JSON.parse(preview.outputs.settings),
          `apply profile ${preview.profile.name}`
        );
        await writeTextFileSafe(
          this.ctx,
          preview.instructionsPath,
          preview.outputs.instructions,
          `apply profile ${preview.profile.name}`
        );
        await writeTextFileSafe(
          this.ctx,
          preview.codexInstructionsPath,
          preview.outputs.codexInstructions,
          `apply profile ${preview.profile.name}`
        );
        await this.writeRuntime(resolvedProject, await this.compileProfile(profileId, resolvedProject));
      } catch (err) {
        await Promise.all(originalBackupIds.map((id) => restoreBackup(this.ctx, id).catch(() => undefined)));
        throw err;
      }

      const assignment: ProjectAssignment = {
        projectPath: resolvedProject,
        profileId,
        appliedHash: await this.projectHash(resolvedProject, true),
        state: "applied",
        originalBackupIds,
        codexInstructions: true,
        updatedAt: new Date().toISOString()
      };
      store.assignments[assignmentKey(resolvedProject)] = assignment;
      await writeProfileStore(this.ctx, store, `assign profile ${preview.profile.name} to ${resolvedProject}`);
      return assignment;
    });
  }

  async deactivate(projectPath: string): Promise<void> {
    const resolvedProject = path.resolve(projectPath);
    const store = await readProfileStore(this.ctx);
    const key = assignmentKey(resolvedProject);
    const assignment = store.assignments[key];
    if (!assignment) return;
    // A deleted project has nothing to restore; writing its originals back
    // would only recreate the folder.
    if (!(await pathExists(resolvedProject))) {
      delete store.assignments[key];
      await writeProfileStore(this.ctx, store, `forget deleted project ${resolvedProject}`);
      return;
    }
    if (await this.hasActiveSession(resolvedProject)) {
      throw new Error("Close active Claude sessions for this project before deactivating its profile.");
    }
    // A pruned or hand-deleted backup must not strand the project as managed
    // forever: skip what is gone and restore whatever survives. Any other
    // restore failure is still fatal — that one is recoverable by retrying.
    const missing: string[] = [];
    for (const backupId of assignment.originalBackupIds ?? []) {
      if (!(await backupExists(this.ctx, backupId))) {
        missing.push(backupId);
        continue;
      }
      await restoreBackup(this.ctx, backupId);
    }
    delete store.assignments[key];
    await writeProfileStore(this.ctx, store, `deactivate profile for ${resolvedProject}`);
    if (missing.length) {
      process.stderr.write(
        `capsule: deactivated ${resolvedProject}, but ${missing.length} original backup(s) were missing ` +
          `so those files were left as-is: ${missing.join(", ")}\n`
      );
    }
  }

  async launch(
    profileId: string,
    projectPath: string,
    options: {
      confirmOwnership?: boolean;
      force?: boolean;
      dryRun?: boolean;
      extraArgs?: string[];
      target?: LaunchTarget;
      yolo?: boolean;
    } = {}
  ): Promise<{ launched: boolean; command: string; args: string[]; warnings: string[] }> {
    const target = options.target ?? "claude";
    const assignment = await this.applyProfile(profileId, projectPath, options);
    const store = await readProfileStore(this.ctx);
    const profile = store.profiles[profileId];
    const runtimeDir = this.projectRuntimeDir(assignment.projectPath);
    const compiled = await this.compileProfile(profileId, assignment.projectPath);

    // The vanilla profile exists to start with everything switched off, so
    // pairing it with a permission bypass would quietly defeat its purpose.
    if (options.yolo && profile.system === "vanilla") {
      throw new Error(
        "--yolo cannot be combined with the vanilla profile: vanilla starts in safe mode. " +
          "Pick another profile, or drop --yolo."
      );
    }

    const yoloArgs = options.yolo ? [yoloFlagFor(target)] : [];
    const warnings = [...compiled.warnings];
    let launchArgs: string[];

    if (target === "codex") {
      // Codex reads its MCP servers from config.toml, which the codex adapter
      // maintains; there is no per-invocation config flag to point it at the
      // compiled profile the way Claude's --mcp-config does. The profile's
      // instructions reach it through the AGENTS.override.md that apply wrote.
      if (compiled.pluginDirs.length) {
        warnings.push("Codex does not support plugin directories; the profile's plugins were not applied.");
      }
      launchArgs = [...yoloArgs, ...(options.extraArgs ?? [])];
    } else if (profile.system === "vanilla") {
      launchArgs = ["--safe-mode", ...(options.extraArgs ?? [])];
    } else {
      launchArgs = [
        "--setting-sources",
        "local",
        "--settings",
        path.join(runtimeDir, "base-settings.json"),
        "--strict-mcp-config",
        "--mcp-config",
        path.join(runtimeDir, "mcp.json"),
        ...compiled.pluginDirs.flatMap((pluginDir) => ["--plugin-dir", pluginDir]),
        ...yoloArgs,
        ...(options.extraArgs ?? [])
      ];
    }

    return this.spawnLaunch(assignment.projectPath, runtimeDir, launchArgs, warnings, options.dryRun, target);
  }

  /**
   * Launch Claude Code without applying or recording anything. Used when no
   * profile override was given and the project has no assignment: the project
   * keeps its own configuration and Capsule stays out of the way.
   */
  async launchUnmanaged(
    projectPath: string,
    options: { dryRun?: boolean; extraArgs?: string[]; target?: LaunchTarget; yolo?: boolean } = {}
  ): Promise<{ launched: boolean; command: string; args: string[]; warnings: string[] }> {
    const target = options.target ?? "claude";
    const resolvedProject = path.resolve(projectPath);
    const launchArgs = [...(options.yolo ? [yoloFlagFor(target)] : []), ...(options.extraArgs ?? [])];
    const runtimeDir = this.projectRuntimeDir(resolvedProject);
    return this.spawnLaunch(resolvedProject, runtimeDir, launchArgs, [], options.dryRun, target);
  }

  private async spawnLaunch(
    projectPath: string,
    runtimeDir: string,
    claudeArgs: string[],
    warnings: string[],
    dryRun?: boolean,
    binary: string = "claude"
  ): Promise<{ launched: boolean; command: string; args: string[]; warnings: string[] }> {
    const runnerPath = await this.writeLaunchRunner(runtimeDir, projectPath, claudeArgs, binary);
    const runnerCommand = `${shellQuote(process.execPath)} ${shellQuote(runnerPath)}`;
    const command = `cd ${shellQuote(projectPath)} && exec ${runnerCommand}`;
    if (dryRun) return { launched: false, command, args: claudeArgs, warnings };
    if (process.platform !== "darwin") {
      return {
        launched: false,
        command,
        args: claudeArgs,
        warnings: [...warnings, "Automatic launch is only supported on macOS; run the displayed command manually."]
      };
    }
    const terminal = await this.resolveTerminal();
    if (!terminal) {
      return {
        launched: false,
        command,
        args: claudeArgs,
        warnings: [...warnings, "No terminal application was found; run the displayed command manually."]
      };
    }
    try {
      await this.openInTerminal(terminal, runtimeDir, projectPath, runnerCommand);
      return { launched: true, command, args: claudeArgs, warnings };
    } catch (err) {
      return {
        launched: false,
        command,
        args: claudeArgs,
        warnings: [
          ...warnings,
          `${terminal.name} could not be opened: ${errorMessage(err)}. Run the displayed command manually.`
        ]
      };
    }
  }

  /**
   * Open the launch command in the user's terminal. Ghostty exposes a scripting
   * dictionary for configuring a new surface; every other terminal is handed an
   * executable shell script via `open -a`, which each of them runs in a new window.
   */
  private async openInTerminal(
    terminal: TerminalApp,
    runtimeDir: string,
    projectPath: string,
    runnerCommand: string
  ): Promise<void> {
    if (terminal.id === "Ghostty") {
      const script = [
        'tell application "Ghostty"',
        `set profileConfig to new surface configuration from {initial working directory:${appleScriptQuote(projectPath)}, command:${appleScriptQuote(`shell:exec ${runnerCommand}`)}, wait after command:true}`,
        "new window with configuration profileConfig",
        "activate",
        "end tell"
      ].join("\n");
      await execFileAsync("/usr/bin/osascript", ["-e", script]);
      return;
    }
    const scriptPath = path.join(runtimeDir, "launch.command");
    const scriptSource = [
      "#!/bin/sh",
      `cd ${shellQuote(projectPath)} || exit 1`,
      `exec ${runnerCommand}`,
      ""
    ].join("\n");
    await fs.writeFile(scriptPath, scriptSource, { mode: 0o700 });
    await fs.chmod(scriptPath, 0o700).catch(() => undefined);
    await execFileAsync("/usr/bin/open", ["-a", terminal.appPath, scriptPath]);
  }

  /**
   * Pick the terminal to launch in. The terminal Capsule itself was started from
   * wins when it is one we know how to drive; otherwise the first installed app
   * from the known list is used, falling back to Terminal.app, which ships with macOS.
   */
  private async resolveTerminal(): Promise<TerminalApp | undefined> {
    const termProgram = process.env.TERM_PROGRAM;
    const current = termProgram
      ? TERMINAL_APPS.find((app) => app.termProgram === termProgram)
      : undefined;
    const ordered = current ? [current, ...TERMINAL_APPS.filter((app) => app !== current)] : TERMINAL_APPS;
    for (const app of ordered) {
      const appPath = await this.terminalAppPath(app.id);
      if (appPath) return { ...app, appPath };
    }
    return undefined;
  }

  private async terminalAppPath(id: string): Promise<string | undefined> {
    const candidates = [
      `/Applications/${id}.app`,
      `/System/Applications/Utilities/${id}.app`,
      path.join(this.ctx.homeDir, "Applications", `${id}.app`)
    ];
    for (const candidate of candidates) {
      if (await pathExists(candidate)) return candidate;
    }
    return undefined;
  }

  /**
   * Refresh skill/instruction snapshots from the files they were taken from.
   * With no ids, every capability that has a source link is synced. Sources are
   * only ever read; a missing source is reported, never acted on, so a sync
   * cannot delete a capability. Apply keeps using the stored snapshot.
   */
  async syncCapabilities(
    ids: string[] = [],
    options: { dryRun?: boolean } = {}
  ): Promise<CapabilitySyncResult[]> {
    const store = await readProfileStore(this.ctx);
    const targets = ids.length
      ? ids.map((id) => {
          const item = store.capabilities[id];
          if (!item) throw new Error(`Capability not found: ${id}`);
          return item;
        })
      : listCapabilities(store).filter(
          (item) => (item.kind === "skill" || item.kind === "instruction") && Boolean(item.sourcePath)
        );

    const results: CapabilitySyncResult[] = [];
    const now = new Date().toISOString();
    let changed = false;
    for (const item of targets) {
      const result: CapabilitySyncResult = {
        id: item.id,
        kind: item.kind,
        name: item.name,
        status: "unchanged",
        changes: [],
        warnings: []
      };
      results.push(result);
      if ((item.kind !== "skill" && item.kind !== "instruction") || !item.sourcePath) {
        result.status = "unlinked";
        result.error =
          item.kind === "skill" || item.kind === "instruction"
            ? "No source path; link one with: caps catalog edit <capability> --source <path>"
            : `Only skills and instructions can be synced, not ${item.kind}.`;
        continue;
      }
      result.sourcePath = item.sourcePath;
      let snapshot;
      try {
        snapshot = await readCapabilitySource(item.kind, item.sourcePath);
      } catch (err) {
        const missing = isNotFound(err);
        result.status = missing ? "missing" : "failed";
        const detail = errorMessage(err);
        result.error = !missing
          ? detail
          : detail.startsWith("No SKILL.md")
            ? "SKILL.md not found in the source directory"
            : "Source path does not exist";
        continue;
      }
      result.warnings = snapshot.warnings;
      result.changes = diffSnapshot(item, snapshot, snapshot.files ? "SKILL.md" : "content");
      if (!result.changes.length) continue;
      result.status = "updated";
      if (options.dryRun) continue;
      item.content = snapshot.content;
      if (item.kind === "skill" && snapshot.files) item.files = snapshot.files;
      item.updatedAt = now;
      markProfilesPending(store, item.id);
      changed = true;
    }
    if (changed) {
      const updated = results.filter((result) => result.status === "updated").length;
      await writeProfileStore(this.ctx, store, `sync ${updated} capabilit${updated === 1 ? "y" : "ies"} from source`);
    }
    return results;
  }

  async scanImport(projectPath?: string): Promise<ImportCandidate[]> {
    this.importCandidates.clear();
    return this.scanSources(projectPath ? [path.resolve(projectPath)] : [], true, true);
  }

  async scanFolder(folderPath: string, includeGlobal = true): Promise<ImportCandidate[]> {
    const root = path.resolve(requiredValue(folderPath, "Scan folder"));
    let stat;
    try {
      stat = await fs.stat(root);
    } catch {
      throw new Error(`Scan folder does not exist: ${root}`);
    }
    if (!stat.isDirectory()) throw new Error(`Scan path is not a directory: ${root}`);

    const children = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => path.join(root, entry.name));
    this.importCandidates.clear();
    return this.scanSources([root, ...children], includeGlobal, false);
  }

  private async scanSources(
    projectPaths: string[],
    includeGlobal: boolean,
    includeInstalledPlugins: boolean
  ): Promise<ImportCandidate[]> {
    const candidates: Array<Omit<ImportCandidate, "scope">> = [];
    const globalIds = new Set<string>();
    const pushGlobal = (candidate: Omit<ImportCandidate, "scope">) => {
      globalIds.add(candidate.id);
      candidates.push(candidate);
    };
    let installedPlugins: InstalledPlugin[] = [];
    if (includeInstalledPlugins) {
      installedPlugins = await this.discoverInstalledPlugins().catch(() => []);
      for (const plugin of installedPlugins) {
        pushGlobal(this.importCandidate("installed-plugin", plugin.id, plugin.installPath, { pluginId: plugin.id }));
      }
    }

    const serverLists = [];
    if (projectPaths.length) {
      for (const projectPath of projectPaths) serverLists.push(await this.mcp.listServers(projectPath));
    } else {
      serverLists.push(await this.mcp.listServers());
    }
    const allowedProjects = new Set(projectPaths.map((projectPath) => path.resolve(projectPath)));
    for (const server of serverLists.flat()) {
      if (!server.enabled) continue;
      if (!includeGlobal && !server.projectPath) continue;
      if (server.projectPath && allowedProjects.size && !allowedProjects.has(path.resolve(server.projectPath))) continue;
      const candidate = this.importCandidate("mcp", server.name, server.sourcePath, { serverId: server.id });
      if (server.projectPath) candidates.push(candidate);
      else pushGlobal(candidate);
    }

    const globalSettingsPath = path.join(claudeConfigDir(this.ctx), "settings.json");
    const settingsPaths = [
      ...(includeGlobal ? [globalSettingsPath] : []),
      ...projectPaths.flatMap((projectPath) => [
        path.join(projectPath, ".claude", "settings.json"),
        path.join(projectPath, ".claude", "settings.local.json")
      ])
    ];
    for (const settingsPath of unique(settingsPaths)) {
      const doc = await readJsonFile<Record<string, unknown>>(settingsPath, {});
      for (const [event, groups] of Object.entries(asRecord(doc.hooks))) {
        if (!Array.isArray(groups)) continue;
        groups.forEach((_group, index) => {
          const candidate = this.importCandidate("hook", `${event} hook ${index + 1}`, settingsPath, { event, index });
          if (settingsPath === globalSettingsPath) pushGlobal(candidate);
          else candidates.push(candidate);
        });
      }
    }
    const globalSkillRoots = [
      path.join(claudeConfigDir(this.ctx), "skills"),
      path.join(codexHomeDir(this.ctx), "skills"),
      path.join(this.ctx.homeDir, ".agents", "skills")
    ];
    const skillRoots = [
      ...(includeGlobal ? globalSkillRoots : []),
      ...projectPaths.flatMap((projectPath) => [
        path.join(projectPath, ".claude", "skills"),
        path.join(projectPath, ".codex", "skills"),
        path.join(projectPath, ".agents", "skills")
      ])
    ];
    for (const root of unique(skillRoots)) {
      if (!(await pathExists(root))) continue;
      for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        const skillPath = path.join(root, entry.name, "SKILL.md");
        if (entry.isDirectory() && (await pathExists(skillPath))) {
          const candidate = this.importCandidate("skill", entry.name, skillPath, { skillPath });
          if (globalSkillRoots.includes(root)) pushGlobal(candidate);
          else candidates.push(candidate);
        }
      }
    }
    // The files each tool reads on its own everywhere. Anything else global
    // (a shared ~/AGENTS.md, a dotfiles repo) shows up as one of their imports.
    const globalInstructionPaths = [
      path.join(claudeConfigDir(this.ctx), "CLAUDE.md"),
      await codexGlobalInstructionsPath(this.ctx)
    ];
    const instructionPaths = [
      ...(includeGlobal ? globalInstructionPaths : []),
      ...projectPaths.flatMap((projectPath) => [
        path.join(projectPath, "CLAUDE.md"),
        path.join(projectPath, "AGENTS.md"),
        path.join(projectPath, ".claude", "CLAUDE.md"),
        path.join(projectPath, "CLAUDE.local.md")
      ])
    ];
    for (const instructionPath of unique(instructionPaths)) {
      if (await pathExists(instructionPath)) {
        const candidate = this.importCandidate("instruction", path.basename(instructionPath), instructionPath, {
          instructionPath
        });
        if (globalInstructionPaths.includes(instructionPath)) pushGlobal(candidate);
        else candidates.push(candidate);
      }
    }
    const store = await readProfileStore(this.ctx);
    const uniqueCandidates: ImportCandidate[] = [];
    const seenFingerprints = new Set<string>();
    for (const candidate of candidates) {
      const descriptor = this.importCandidates.get(candidate.id);
      if (!descriptor) continue;
      const warnings: string[] = [];
      const preview = await this.materializeImportCapability(
        descriptor,
        installedPlugins,
        candidate.id,
        "1970-01-01T00:00:00.000Z",
        warnings
      );
      if (!preview) continue;
      const fingerprint = capabilityFingerprint(preview);
      if (seenFingerprints.has(fingerprint)) continue;
      seenFingerprints.add(fingerprint);
      const result: ImportCandidate = { ...candidate, scope: globalIds.has(candidate.id) ? "global" : "project" };
      if (warnings.length) result.warnings = warnings;
      const existing = findImportedCapability(store, descriptor, preview);
      if (existing) {
        // A renamed entry is still the same content: compare under the candidate's name.
        const same = capabilityFingerprint({ ...existing, name: preview.name } as Capability) === fingerprint;
        result.catalog = { id: existing.id, name: existing.name, status: same ? "same" : "changed" };
      } else if (preview.kind === "instruction") {
        const includer = await findIncludingInstruction(store, descriptor.sourcePath, this.ctx.homeDir);
        if (includer) result.catalog = { id: includer.id, name: includer.name, status: "included" };
      }
      if (preview.kind === "instruction") {
        result.imports = await listInstructionImports(
          preview.content,
          path.dirname(descriptor.sourcePath),
          this.ctx.homeDir
        );
      }
      uniqueCandidates.push(result);
    }
    return uniqueCandidates;
  }

  async commitCatalogImport(candidateIds: string[]): Promise<Capability[]> {
    const store = await readProfileStore(this.ctx);
    const capabilityIds = await this.importCapabilities(store, candidateIds);
    await writeProfileStore(this.ctx, store, `import ${capabilityIds.length} capabilities into catalog`);
    return capabilityIds.map((id) => maskCapability(store.capabilities[id]));
  }

  async commitImport(candidateIds: string[], profileName = "Work"): Promise<Profile> {
    const store = await readProfileStore(this.ctx);
    const capabilityIds = await this.importCapabilities(store, candidateIds);
    const existing = Object.values(store.profiles).find(
      (profile) => profile.name.toLowerCase() === profileName.toLowerCase()
    );
    const now = new Date().toISOString();
    const profile: Profile = existing && !existing.system
      ? { ...existing, capabilityIds: unique([...existing.capabilityIds, ...capabilityIds]), updatedAt: now }
      : {
          id: createId("profile"),
          name: requiredName(profileName),
          description: "Imported from the current Claude Code configuration.",
          capabilityIds: unique(capabilityIds),
          createdAt: now,
          updatedAt: now
        };
    store.profiles[profile.id] = profile;
    await writeProfileStore(this.ctx, store, `import Claude configuration into ${profile.name}`);
    return profile;
  }

  private async importCapabilities(store: ProfileStore, candidateIds: string[]): Promise<string[]> {
    const installed = await this.discoverInstalledPlugins().catch(() => []);
    const capabilityIds: string[] = [];
    for (const encoded of candidateIds) {
      const descriptor = this.importCandidates.get(encoded);
      if (!descriptor) throw new Error("Import candidate expired or was not produced by the latest scan.");
      const id = importCapabilityId(descriptor);
      let item: Capability | undefined = store.capabilities[id];
      if (!item) {
        const now = new Date().toISOString();
        const candidate = await this.materializeImportCapability(descriptor, installed, id, now);
        if (!candidate) continue;
        // An entry linked to the same source is kept as is, even when edited
        // since: importing again must not add a second copy. Sync updates it.
        item = findImportedCapability(store, descriptor, candidate);
        if (!item) {
          item = candidate;
          store.capabilities[id] = item;
        }
      }
      // Entries imported before source links existed (or reused by
      // fingerprint) pick up the link the first time they are imported again.
      const linked = descriptorSourcePath(descriptor);
      if (linked) adoptSourcePath(item, { kind: descriptor.kind, sourcePath: linked });
      capabilityIds.push(item.id);
    }
    return unique(capabilityIds);
  }

  private async materializeImportCapability(
    descriptor: ImportDescriptor,
    installed: InstalledPlugin[],
    id: string,
    now: string,
    warnings: string[] = []
  ): Promise<Capability | undefined> {
    const base = {
      id,
      description: `Imported from ${descriptor.sourcePath}`,
      createdAt: now,
      updatedAt: now
    };
    if (descriptor.kind === "installed-plugin") {
      const plugin = installed.find((entry) => entry.id === descriptor.meta.pluginId);
      if (!plugin) throw new Error(`Installed plugin is missing: ${descriptor.name}`);
      return {
        ...base,
        kind: "installed-plugin",
        name: plugin.id,
        pluginId: plugin.id,
        version: plugin.version,
        scope: plugin.scope,
        installPath: plugin.installPath
      };
    }
    if (descriptor.kind === "mcp") {
      const server = await this.mcp.getServer(String(descriptor.meta.serverId), true);
      if (!server) throw new Error(`MCP server is missing: ${descriptor.name}`);
      return {
        ...base,
        kind: "mcp",
        name: server.name,
        config: McpServerConfigSchema.parse(server.config)
      };
    }
    if (descriptor.kind === "skill") {
      const skillDir = path.resolve(path.dirname(String(descriptor.meta.skillPath)));
      const skill = await readSkillDirectory(skillDir);
      warnings.push(...skippedWarnings(skillDir, skill.skipped));
      return {
        ...base,
        kind: "skill",
        name: descriptor.name,
        content: skill.content,
        files: skill.files,
        sourcePath: skillDir
      };
    }
    if (descriptor.kind === "instruction") {
      return {
        ...base,
        kind: "instruction",
        name: `${descriptor.name} (${path.basename(path.dirname(descriptor.sourcePath))})`,
        content: await fs.readFile(String(descriptor.meta.instructionPath), "utf8"),
        sourcePath: path.resolve(String(descriptor.meta.instructionPath))
      };
    }
    if (descriptor.kind === "hook") {
      const doc = await readJsonFile<Record<string, unknown>>(descriptor.sourcePath, {});
      const groups = asRecord(doc.hooks)[String(descriptor.meta.event)];
      const group = Array.isArray(groups) ? asRecord(groups[Number(descriptor.meta.index)]) : {};
      return {
        ...base,
        kind: "hook",
        name: descriptor.name,
        event: String(descriptor.meta.event),
        matcher: typeof group.matcher === "string" ? group.matcher : undefined,
        handlers: Array.isArray(group.hooks)
          ? group.hooks.filter(isRecord).map((handler) => ({ ...handler }))
          : []
      };
    }
    return undefined;
  }

  private importCandidate(
    kind: CapabilityKind,
    name: string,
    sourcePath: string,
    meta: Record<string, unknown>
  ): Omit<ImportCandidate, "scope"> {
    const descriptor = { kind, name, sourcePath, meta };
    const id = `import-candidate-${hash(JSON.stringify(descriptor)).slice(0, 20)}`;
    this.importCandidates.set(id, descriptor);
    return { id, kind, name, sourcePath };
  }

  private async writeRuntime(projectPath: string, compiled: CompiledProfile): Promise<void> {
    const runtimeDir = this.projectRuntimeDir(projectPath);
    await ensureDir(runtimeDir);
    await writePrivateJson(path.join(runtimeDir, "mcp.json"), compiled.mcpConfig);
    await writePrivateJson(path.join(runtimeDir, "base-settings.json"), await this.sanitizedUserSettings());
    if (compiled.syntheticPluginDir) {
      await fs.rm(compiled.syntheticPluginDir, { recursive: true, force: true });
      await ensureDir(path.join(compiled.syntheticPluginDir, ".claude-plugin"));
      await writePrivateJson(path.join(compiled.syntheticPluginDir, ".claude-plugin", "plugin.json"), {
        name: "profile-skills",
        version: "1.0.0",
        description: `Generated skills for ${compiled.profile.name}`
      });
      const store = await readProfileStore(this.ctx);
      for (const id of compiled.effectiveCapabilityIds) {
        const item = store.capabilities[id];
        if (!item || item.kind !== "skill") continue;
        const skillRoot = path.join(compiled.syntheticPluginDir, "skills", safeName(item.name));
        await ensureDir(skillRoot);
        await fs.writeFile(path.join(skillRoot, "SKILL.md"), item.content, { mode: 0o600 });
        for (const [relativePath, content] of Object.entries(item.files ?? {})) {
          const target = safeChild(skillRoot, relativePath);
          await ensureDir(path.dirname(target));
          await fs.writeFile(target, content, { mode: 0o600 });
        }
      }
    }
  }

  private async sanitizedUserSettings(): Promise<Record<string, unknown>> {
    const source = await readJsonFile<Record<string, unknown>>(
      path.join(claudeConfigDir(this.ctx), "settings.json"),
      {}
    );
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (!PROFILE_KEYS.has(key)) result[key] = value;
    }
    if (isRecord(result.env)) {
      const env = { ...result.env };
      delete env.ENABLE_CLAUDEAI_MCP_SERVERS;
      result.env = env;
    }
    return result;
  }

  private async assignmentStatuses(store: ProfileStore): Promise<ProjectAssignment[]> {
    const result: ProjectAssignment[] = [];
    for (const assignment of Object.values(store.assignments)) {
      const currentHash = await this.projectHash(assignment.projectPath, assignment.codexInstructions);
      let state: ProjectAssignment["state"] =
        assignment.state === "pending" ? "pending" : currentHash === assignment.appliedHash ? "applied" : "drifted";
      // A file the instructions import changed: Claude follows the import
      // live, but Codex holds an inlined copy that is now out of date.
      if (state === "applied" && assignment.codexInstructions && (await this.importsChanged(assignment.projectPath))) {
        state = "pending";
      }
      result.push({ ...assignment, state });
    }
    return result.sort((left, right) => left.projectPath.localeCompare(right.projectPath));
  }

  private async importsChanged(projectPath: string): Promise<boolean> {
    const claude = await readTextIfExists(projectInstructionsPath(projectPath));
    const codex = await readTextIfExists(projectCodexInstructionsPath(projectPath));
    if (claude === undefined || codex === undefined) return false;
    return codexCopyIsStale(claude, codex, projectPath, this.ctx.homeDir, {
      alreadyLoaded: await codexAlreadyLoaded(this.ctx)
    }).catch(() => false);
  }

  /**
   * The files behind an instruction that can be edited in place: its linked
   * source file and every file pulled in through absolute or `~` imports.
   */
  async listInstructionSourceFiles(id: string): Promise<InstructionSourceFile[]> {
    const store = await readProfileStore(this.ctx);
    const item = store.capabilities[id];
    if (!item || item.kind !== "instruction") throw new Error("Instruction not found.");
    const files = new Map<string, InstructionSourceFile>();
    const add = async (filePath: string, role: InstructionSourceFile["role"]) => {
      if (files.has(filePath)) return;
      const content = await readTextIfExists(filePath).catch(() => undefined);
      files.set(filePath, { path: filePath, role, exists: content !== undefined, content: content ?? "" });
    };
    if (item.sourcePath) {
      const source = path.resolve(item.sourcePath);
      await add(source, "source");
      const text = files.get(source)!.content;
      for (const found of await listInstructionImports(text, path.dirname(source), this.ctx.homeDir)) {
        await add(found.path, "import");
      }
    }
    for (const found of await listInstructionImports(item.content, this.ctx.homeDir, this.ctx.homeDir, {
      absoluteOnly: true
    })) {
      await add(found.path, "import");
    }
    return [...files.values()];
  }

  /** Write one of `listInstructionSourceFiles`; the linked source re-syncs the snapshot. */
  async writeInstructionSourceFile(id: string, filePath: string, content: string): Promise<{ synced: boolean }> {
    const target = path.resolve(filePath);
    const entry = (await this.listInstructionSourceFiles(id)).find((file) => file.path === target);
    if (!entry) throw new Error("That file is not a source or import of this instruction.");
    await writeTextFileSafe(this.ctx, target, content, `edit instruction source ${target}`);
    if (entry.role !== "source") return { synced: false };
    const [result] = await this.syncCapabilities([id]);
    return { synced: result?.status === "updated" };
  }

  /**
   * Fingerprint of the managed project files. `withCodex` is false for
   * assignments applied before Capsule wrote AGENTS.override.md, so their
   * stored hash still matches and they do not show up as drifted.
   */
  private async projectHash(projectPath: string, withCodex = false): Promise<string> {
    const settings = await readTextIfExists(projectSettingsPath(projectPath));
    const instructions = await readTextIfExists(projectInstructionsPath(projectPath));
    const parts = [settings ?? null, instructions ?? null];
    if (withCodex) parts.push((await readTextIfExists(projectCodexInstructionsPath(projectPath))) ?? null);
    return hash(JSON.stringify(parts));
  }

  private projectRuntimeDir(projectPath: string): string {
    return path.join(runtimeRoot(this.ctx), hash(path.resolve(projectPath)).slice(0, 24));
  }

  private async customPluginRoot(capabilityId: string): Promise<string> {
    const item = (await readProfileStore(this.ctx)).capabilities[capabilityId];
    if (!item || item.kind !== "custom-plugin") throw new Error("Custom plugin not found.");
    await this.assertCustomPluginPath(item.rootPath);
    return item.rootPath;
  }

  private async assertCustomPluginPath(rootPath: string): Promise<void> {
    const root = path.resolve(customPluginsRoot(this.ctx));
    const resolved = path.resolve(rootPath);
    if (!resolved.startsWith(`${root}${path.sep}`) || !(await pathExists(resolved))) {
      throw new Error("Custom plugin path is outside the managed catalog or no longer exists.");
    }
  }

  private async hasActiveSession(projectPath: string): Promise<boolean> {
    const sessionsDir = path.join(this.projectRuntimeDir(projectPath), "sessions");
    if (!(await pathExists(sessionsDir))) return false;
    const names = await fs.readdir(sessionsDir);
    for (const name of names.filter((value) => value.endsWith(".pid"))) {
      const sessionPath = path.join(sessionsDir, name);
      const text = await readTextIfExists(sessionPath);
      const pid = Number(text?.trim());
      if (!Number.isInteger(pid) || pid <= 1) {
        await fs.rm(sessionPath, { force: true });
        continue;
      }
      try {
        process.kill(pid, 0);
      } catch {
        await fs.rm(sessionPath, { force: true });
        continue;
      }
      if (await isLaunchRunner(pid, path.join(this.projectRuntimeDir(projectPath), "launch.cjs"))) return true;
      // PID was reused by an unrelated process (e.g. after a reboot): the pid file is stale.
      await fs.rm(sessionPath, { force: true });
    }
    return false;
  }

  private async writeLaunchRunner(
    runtimeDir: string,
    projectPath: string,
    claudeArgs: string[],
    binary: string
  ): Promise<string> {
    const runnerPath = path.join(runtimeDir, "launch.cjs");
    const sessionsDir = path.join(runtimeDir, "sessions");
    await ensureDir(sessionsDir);
    const sessionPath = path.join(sessionsDir, `${createId("session")}.pid`);
    const payload = JSON.stringify({ projectPath, claudeArgs, sessionPath, binary });
    const source = [
      "#!/usr/bin/env node",
      '"use strict";',
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      `const payload = ${payload};`,
      'fs.writeFileSync(payload.sessionPath, String(process.pid), { mode: 0o600 });',
      'const child = spawn(payload.binary, payload.claudeArgs, { cwd: payload.projectPath, stdio: "inherit", env: process.env });',
      'const cleanup = () => { try { fs.rmSync(payload.sessionPath, { force: true }); } catch {} };',
      'child.on("exit", (code, signal) => { cleanup(); if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });',
      'child.on("error", (error) => { cleanup(); console.error(error.message); process.exit(1); });',
      '["SIGINT", "SIGTERM", "SIGHUP"].forEach((signal) => process.on(signal, () => child.kill(signal)));',
      ""
    ].join("\n");
    await fs.writeFile(runnerPath, source, { mode: 0o700 });
    return runnerPath;
  }
}

/**
 * True when `pid` is our launch runner. A pid file outlives a reboot, and the OS may
 * hand its number to an unrelated process, so liveness alone is not enough. When the
 * command line cannot be read (no `ps`, e.g. Windows), assume it is ours, as before.
 */
async function isLaunchRunner(pid: number, runnerPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "command=", "-p", String(pid)]);
    return stdout.includes(runnerPath);
  } catch {
    return true;
  }
}

function validateCapabilityInput(
  input: CapabilityInput,
  meta: { id: string; createdAt: string; updatedAt: string }
): Capability {
  const kind = CapabilityKindSchema.parse(input.kind);
  const base = {
    ...meta,
    kind,
    name: requiredName(input.name),
    description: cleanOptional(input.description)
  };
  switch (kind) {
    case "mcp":
      return { ...base, kind, config: McpServerConfigSchema.parse(input.config) };
    case "installed-plugin":
      return {
        ...base,
        kind,
        pluginId: requiredName(input.pluginId ?? input.name),
        installPath: requiredValue(input.installPath ?? "", "Plugin install path"),
        version: cleanOptional(input.version),
        scope: cleanOptional(input.scope)
      };
    case "custom-plugin":
      return { ...base, kind, rootPath: requiredValue(input.rootPath ?? "", "Custom plugin path") };
    case "skill":
      return {
        ...base,
        kind,
        content: input.content ?? "",
        files: input.files ?? {},
        sourcePath: cleanSourcePath(input.sourcePath)
      };
    case "hook":
      return {
        ...base,
        kind,
        event: requiredName(input.event ?? ""),
        matcher: cleanOptional(input.matcher),
        handlers: (input.handlers ?? []).map((handler) => HookHandlerSchema.parse(handler))
      };
    case "instruction":
      return { ...base, kind, content: input.content ?? "", sourcePath: cleanSourcePath(input.sourcePath) };
  }
}

function cleanSourcePath(value: string | null | undefined): string | undefined {
  const clean = cleanOptional(value ?? undefined);
  return clean ? path.resolve(clean) : undefined;
}

/** Where an import descriptor's snapshot can be refreshed from, if anywhere. */
function importCapabilityId(descriptor: ImportDescriptor): string {
  return `import-${hash(JSON.stringify(descriptor)).slice(0, 20)}`;
}

/** The catalog entry an import candidate already corresponds to, if any. */
function findImportedCapability(
  store: ProfileStore,
  descriptor: ImportDescriptor,
  candidate: Capability
): Capability | undefined {
  const byId = store.capabilities[importCapabilityId(descriptor)];
  if (byId) return byId;
  const fingerprint = capabilityFingerprint(candidate);
  const byContent = Object.values(store.capabilities).find((item) => capabilityFingerprint(item) === fingerprint);
  if (byContent) return byContent;
  const linked = descriptorSourcePath(descriptor);
  if (!linked) return undefined;
  return Object.values(store.capabilities).find(
    (item) =>
      item.kind === descriptor.kind &&
      (item.kind === "skill" || item.kind === "instruction") &&
      Boolean(item.sourcePath) &&
      path.resolve(item.sourcePath!) === linked
  );
}

/** A catalog instruction that already @imports this file (by realpath, so symlinks count). */
async function findIncludingInstruction(
  store: ProfileStore,
  filePath: string,
  homeDir: string
): Promise<Capability | undefined> {
  const real = async (value: string) => fs.realpath(value).catch(() => path.resolve(value));
  const target = await real(filePath);
  for (const item of Object.values(store.capabilities)) {
    if (item.kind !== "instruction") continue;
    const baseDir = item.sourcePath ? path.dirname(item.sourcePath) : homeDir;
    for (const entry of await listInstructionImports(item.content, baseDir, homeDir)) {
      if (entry.exists && (await real(entry.path)) === target) return item;
    }
  }
  return undefined;
}

function descriptorSourcePath(descriptor: ImportDescriptor): string | undefined {
  if (descriptor.kind === "skill") return path.resolve(path.dirname(String(descriptor.meta.skillPath)));
  if (descriptor.kind === "instruction") return path.resolve(String(descriptor.meta.instructionPath));
  return undefined;
}

/**
 * Copy a source link onto a catalog entry that has none. Used when a new or
 * edited capability collapses into an equivalent existing one, so the link the
 * user just asked for is not silently dropped. Returns whether it changed.
 */
function adoptSourcePath(target: Capability, from: { kind: CapabilityKind; sourcePath?: string | null }): boolean {
  if (target.kind !== "skill" && target.kind !== "instruction") return false;
  if (from.kind !== target.kind || !from.sourcePath || target.sourcePath) return false;
  target.sourcePath = from.sourcePath;
  return true;
}

/** Lists what a fresh source snapshot changes compared with the stored one. */
function diffSnapshot(
  current: { content: string; files?: Record<string, string> },
  next: { content: string; files?: Record<string, string> },
  contentLabel: string
): string[] {
  const changes: string[] = [];
  if (current.content !== next.content) changes.push(contentLabel);
  if (!next.files) return changes;
  const before = current.files ?? {};
  for (const [filePath, content] of Object.entries(next.files)) {
    if (!(filePath in before)) changes.push(`+${filePath}`);
    else if (before[filePath] !== content) changes.push(`~${filePath}`);
  }
  for (const filePath of Object.keys(before)) {
    if (!(filePath in next.files)) changes.push(`-${filePath}`);
  }
  return changes;
}

function capabilityToInput(current: Capability, patch: Partial<CapabilityInput>): CapabilityInput {
  // Unset fields keep their current value; only explicit values patch.
  const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  return { ...current, ...defined, kind: current.kind, name: patch.name ?? current.name } as CapabilityInput;
}

/** Marks assignments pending for every profile that applies `capabilityId`,
 *  including profiles that only inherit it from a parent. */
function markProfilesPending(store: ProfileStore, capabilityId: string): void {
  const profileIds = new Set(
    Object.values(store.profiles)
      .filter((profile) =>
        effectiveCapabilityIds(store.profiles, profile.id, { strict: false }).includes(capabilityId)
      )
      .map((profile) => profile.id)
  );
  markAssignmentsPending(store, profileIds);
}

function markAssignmentsPending(store: ProfileStore, profileIds: Set<string>): void {
  for (const assignment of Object.values(store.assignments)) {
    if (profileIds.has(assignment.profileId)) assignment.state = "pending";
  }
}

function replaceCapabilityReferences(store: ProfileStore, fromId: string, toId: string): void {
  for (const profile of Object.values(store.profiles)) {
    if (!profile.capabilityIds.includes(fromId)) continue;
    profile.capabilityIds = unique(
      profile.capabilityIds.map((capabilityId) => capabilityId === fromId ? toId : capabilityId)
    );
    markAssignmentsPending(store, selfAndDescendants(store.profiles, profile.id));
  }
}

/** Sets or clears a profile's parents. An empty list removes the field so a
 *  profile without parents keeps the pre-inheritance shape on disk. */
function setExtends(profile: Profile, parents: string[] | undefined): void {
  const clean = unique((parents ?? []).map((id) => id.trim()).filter(Boolean));
  if (clean.length) profile.extends = clean;
  else delete profile.extends;
}

function summarizeProfile(store: ProfileStore, profile: Profile): ProfileSummary {
  return {
    ...profile,
    extends: profile.extends ?? [],
    // Lenient: listing must keep working on a damaged store so it can be fixed.
    effectiveCapabilityIds: effectiveCapabilityIds(store.profiles, profile.id, { strict: false })
  };
}

function validateReferences(store: ProfileStore, ids: string[]): void {
  const missing = ids.filter((id) => !store.capabilities[id]);
  if (missing.length) throw new Error(`Unknown capability references: ${missing.join(", ")}`);
}

function assertUniqueProfileName(store: ProfileStore, name: string, exceptId?: string): void {
  const duplicate = Object.values(store.profiles).find(
    (profile) => profile.id !== exceptId && profile.name.toLowerCase() === name.toLowerCase()
  );
  if (duplicate) throw new Error(`A profile named "${name}" already exists.`);
}

function maskCapability(item: Capability): Capability {
  if (item.kind !== "mcp") return item;
  return { ...item, config: asRecord(maskSecrets(item.config)) };
}

function maskSecrets(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => maskSecrets(item));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([childKey, childValue]) => {
      const secret = /token|secret|password|api[_-]?key|authorization/i.test(childKey || key);
      return [childKey, secret && typeof childValue === "string" ? "••••••••" : maskSecrets(childValue, childKey)];
    })
  );
}

function isInstalledPlugin(value: unknown): value is InstalledPlugin {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.installPath === "string" &&
    typeof value.enabled === "boolean"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function requiredName(value: string): string {
  const clean = value.trim();
  if (!clean || clean.length > 120) throw new Error("Name must contain 1 to 120 characters.");
  return clean;
}

function requiredValue(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || clean.length > 4096) throw new Error(`${label} is required.`);
  return clean;
}

function cleanOptional(value: string | undefined): string | undefined {
  const clean = value?.trim();
  return clean || undefined;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Merge a plugin's bundled `.mcp.json` servers into the compiled MCP config.
 *
 * Plugins ship their own servers, but Capsule launches with `--strict-mcp-config`,
 * which makes Claude Code ignore every MCP source except the one we hand it. Without
 * this merge the plugin's agents and skills load while its servers are silently
 * dropped, so its tools never surface. `${CLAUDE_PLUGIN_ROOT}` is expanded here
 * because that substitution is normally done by the plugin loader we bypass.
 */
async function mergeBundledMcpServers(
  pluginRoot: string,
  pluginName: string,
  mcpServers: Record<string, Record<string, unknown>>,
  warnings: string[]
): Promise<void> {
  const manifestPath = path.join(pluginRoot, ".mcp.json");
  type McpManifest = { mcpServers?: Record<string, unknown> };
  const manifest = await readJsonFile<McpManifest>(manifestPath, {}).catch<McpManifest>(() => ({}));
  const bundled = manifest.mcpServers;
  if (!bundled || typeof bundled !== "object") return;

  for (const [name, rawConfig] of Object.entries(bundled)) {
    if (!rawConfig || typeof rawConfig !== "object") continue;
    if (mcpServers[name]) {
      warnings.push(
        `Plugin "${pluginName}" bundles an MCP server named "${name}", which is already defined by another ` +
          `capability. Kept the existing one.`
      );
      continue;
    }
    mcpServers[name] = expandPluginRoot(rawConfig, pluginRoot) as Record<string, unknown>;
  }
}

/**
 * True when `installPath` lives inside the plugin cache Claude owns, where
 * directories are version-pinned and superseded versions are left behind. Only
 * those paths may be re-pointed at the installed version during a compile.
 */
function isManagedPluginPath(ctx: RuntimeContext, installPath: string): boolean {
  const cacheRoot = path.join(claudeConfigDir(ctx), "plugins", "cache");
  const relative = path.relative(cacheRoot, path.resolve(installPath));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function expandPluginRoot(value: unknown, pluginRoot: string): unknown {
  if (typeof value === "string") return value.split("${CLAUDE_PLUGIN_ROOT}").join(pluginRoot);
  if (Array.isArray(value)) return value.map((entry) => expandPluginRoot(entry, pluginRoot));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, expandPluginRoot(entry, pluginRoot)])
    );
  }
  return value;
}

function projectSettingsPath(projectPath: string): string {
  return path.join(projectPath, ".claude", "settings.local.json");
}

async function existingCodexGlobal(ctx: RuntimeContext): Promise<string | undefined> {
  const globalPath = await codexGlobalInstructionsPath(ctx);
  return (await pathExists(globalPath)) ? globalPath : undefined;
}

function projectInstructionsPath(projectPath: string): string {
  return path.join(projectPath, "CLAUDE.local.md");
}

/** Codex reads this ahead of, and instead of, the project's own AGENTS.md. */
function projectCodexInstructionsPath(projectPath: string): string {
  return path.join(projectPath, "AGENTS.override.md");
}

function safeName(value: string): string {
  const clean = value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
  if (!clean) throw new Error(`Invalid skill name: ${value}`);
  return clean;
}

function safeChild(root: string, relativePath: string): string {
  if (path.isAbsolute(relativePath) || relativePath.includes("\0")) throw new Error("Invalid skill asset path.");
  const target = path.resolve(root, relativePath);
  const resolvedRoot = path.resolve(root);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error("Skill asset escapes its directory.");
  return target;
}

async function writePrivateJson(filePath: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(filePath));
  const temp = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, filePath);
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function appleScriptQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function commandOutput(err: unknown): string {
  if (!isRecord(err)) return "";
  return [err.stdout, err.stderr].filter((value) => typeof value === "string").join("\n").trim();
}

/** Each agent CLI spells "skip every confirmation" differently. */
function yoloFlagFor(target: LaunchTarget): string {
  return target === "codex" ? "--dangerously-bypass-approvals-and-sandbox" : "--dangerously-skip-permissions";
}
