#!/usr/bin/env node

import path from "node:path";
import { stdout } from "node:process";
import { createRuntimeContext, migrateLegacyAppDir } from "./paths";
import { ProfileManager } from "./profileManager";
import { formatProfileList, resolveProfile, runLaunch } from "./cli/launchFlow";
import { LaunchTargetSchema, type LaunchTarget } from "./types";

export { formatProfileList, resolveProfile };

export interface ProfileCliOptions {
  profile?: string;
  projectPath: string;
  confirmOwnership: boolean;
  force: boolean;
  listProfiles: boolean;
  namesOnly: boolean;
  help: boolean;
  target: LaunchTarget;
  yolo: boolean;
  claudeArgs: string[];
}

export function parseProfileCliArgs(argv: string[], cwd = process.cwd()): ProfileCliOptions {
  const options: ProfileCliOptions = {
    profile: undefined,
    projectPath: cwd,
    confirmOwnership: false,
    force: false,
    listProfiles: false,
    namesOnly: false,
    help: false,
    target: "claude",
    yolo: false,
    claudeArgs: []
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") {
      options.claudeArgs.push(...argv.slice(index + 1));
      break;
    }
    if (argument === "-p" || argument === "--profile") {
      options.profile = requiredArgument(argv[++index], argument);
    } else if (argument.startsWith("--profile=")) {
      options.profile = requiredArgument(argument.slice("--profile=".length), "--profile");
    } else if (argument === "-C" || argument === "--project") {
      options.projectPath = requiredArgument(argv[++index], argument);
    } else if (argument.startsWith("--project=")) {
      options.projectPath = requiredArgument(argument.slice("--project=".length), "--project");
    } else if (argument === "-y" || argument === "--yes") {
      options.confirmOwnership = true;
    } else if (argument === "-f" || argument === "--force") {
      options.force = true;
    } else if (argument === "-l" || argument === "--list-profiles") {
      options.listProfiles = true;
    } else if (argument === "--names-only") {
      options.listProfiles = true;
      options.namesOnly = true;
    } else if (argument === "-t" || argument === "--target") {
      options.target = parseTarget(requiredArgument(argv[++index], argument));
    } else if (argument.startsWith("--target=")) {
      options.target = parseTarget(requiredArgument(argument.slice("--target=".length), "--target"));
    } else if (argument === "--yolo") {
      options.yolo = true;
    } else if (argument === "-h" || argument === "--help") {
      options.help = true;
    } else {
      options.claudeArgs.push(argument);
    }
  }
  options.projectPath = path.resolve(cwd, options.projectPath);
  return options;
}

export interface ProfileCliMode {
  /** Binary name shown in help output. */
  name?: string;
  /** Resume the project's most recent session instead of starting a new one. */
  resumeLast?: boolean;
}

/** Arguments that make each agent CLI continue its most recent session in the
 *  current directory, without showing a picker. */
export function resumeLastArgs(target: LaunchTarget): string[] {
  return target === "codex" ? ["resume", "--last"] : ["--continue"];
}

export async function runProfileCli(argv: string[], mode: ProfileCliMode = {}): Promise<number> {
  const options = parseProfileCliArgs(argv);
  if (options.help) {
    stdout.write(helpText(mode));
    return 0;
  }

  const ctx = createRuntimeContext({ cwd: options.projectPath });
  await migrateLegacyAppDir(ctx);
  const manager = new ProfileManager(ctx);
  if (options.listProfiles) {
    const overview = await manager.getOverview(options.projectPath);
    if (options.namesOnly) {
      for (const profile of overview.profiles) stdout.write(`${profile.name}\n`);
    } else {
      stdout.write(formatProfileList(overview.profiles, overview.capabilities));
    }
    return 0;
  }

  return runLaunch(manager, {
    profile: options.profile,
    projectPath: options.projectPath,
    confirmOwnership: options.confirmOwnership,
    force: options.force,
    target: options.target,
    yolo: options.yolo,
    claudeArgs: mode.resumeLast ? [...resumeLastArgs(options.target), ...options.claudeArgs] : options.claudeArgs
  });
}

function parseTarget(value: string): LaunchTarget {
  const parsed = LaunchTargetSchema.safeParse(value.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(`Unknown target: ${value}. Supported targets: ${LaunchTargetSchema.options.join(", ")}`);
  }
  return parsed.data;
}

function requiredArgument(value: string | undefined, flag: string): string {
  if (!value?.trim()) throw new Error(`${flag} requires a value.`);
  return value;
}

function helpText(mode: ProfileCliMode = {}): string {
  const name = mode.name ?? "cx";
  const summary = mode.resumeLast
    ? `Starts Claude Code (or Codex, with --target codex) in the current directory
and resumes the most recent session there. Same options as cx.`
    : "Starts Claude Code (or Codex, with --target codex) in the current directory.";
  return `Usage: ${name} [options] [-- agent CLI arguments]

${summary}

Without -p, the project's assigned profile is used; a project with no
assigned profile launches with its own existing setup, untouched.
The full manager CLI is available as caps.

Options:
  -p, --profile <name>  Profile name or id (default: the project's assigned
                        profile, or none)
  -C, --project <path>  Project directory (default: current directory)
  -t, --target <name>   Agent CLI to start: claude (default) or codex
      --yolo            Skip all permission/approval prompts in the launched
                        CLI. Passes --dangerously-skip-permissions to Claude
                        and --dangerously-bypass-approvals-and-sandbox to
                        Codex. Not allowed with the vanilla profile.
  -l, --list-profiles   List available profiles
  -y, --yes             Confirm adoption of existing local Claude and Codex files
  -f, --force           Overwrite drifted managed files
  -h, --help            Show this help

Examples:
  ${name}
  ${name} -p personal
  ${name} --profile "Work"
  ${name} --yolo
  ${name} -t codex --yolo
  ${mode.resumeLast ? `${name} -p personal -C /path/to/project` : `${name} -p personal -C /path/to/project -- --resume`}
`;
}

if (require.main === module) {
  runProfileCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`cx: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
