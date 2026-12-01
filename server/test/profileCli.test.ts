import { describe, expect, it } from "vitest";
import { formatProfileList, parseProfileCliArgs, resolveProfile, resumeLastArgs } from "../src/profileCli";
import type { Capability, Profile } from "../src/types";

const profiles: Profile[] = [
  {
    id: "vanilla",
    name: "Vanilla",
    capabilityIds: [],
    system: "vanilla",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "personal",
    name: "Personal",
    capabilityIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  }
];

describe("profile CLI", () => {
  it("leaves the profile unset in the current directory", () => {
    const options = parseProfileCliArgs([], "/tmp/project");
    expect(options.profile).toBeUndefined();
    expect(options.projectPath).toBe("/tmp/project");
    expect(options.claudeArgs).toEqual([]);
  });

  it("parses profile aliases and forwards Claude arguments", () => {
    const short = parseProfileCliArgs(["-p", "personal", "--resume"], "/tmp/project");
    expect(short.profile).toBe("personal");
    expect(short.claudeArgs).toEqual(["--resume"]);

    const long = parseProfileCliArgs(
      ["--profile=Vanilla", "-C", "../other", "--", "--continue", "session-id"],
      "/tmp/project"
    );
    expect(long.profile).toBe("Vanilla");
    expect(long.projectPath).toBe("/tmp/other");
    expect(long.claudeArgs).toEqual(["--continue", "session-id"]);
  });

  it("resumes the most recent session per target", () => {
    expect(resumeLastArgs("claude")).toEqual(["--continue"]);
    expect(resumeLastArgs("codex")).toEqual(["resume", "--last"]);
  });

  it("defaults to the Claude target with yolo off", () => {
    const options = parseProfileCliArgs([], "/tmp/project");
    expect(options.target).toBe("claude");
    expect(options.yolo).toBe(false);
  });

  it("parses target aliases and the yolo flag", () => {
    const short = parseProfileCliArgs(["-t", "codex", "--yolo"], "/tmp/project");
    expect(short.target).toBe("codex");
    expect(short.yolo).toBe(true);
    expect(short.claudeArgs).toEqual([]);

    const long = parseProfileCliArgs(["--target=CODEX"], "/tmp/project");
    expect(long.target).toBe("codex");
  });

  it("rejects unknown launch targets", () => {
    expect(() => parseProfileCliArgs(["--target", "gemini"], "/tmp/project")).toThrow(
      "Unknown target: gemini"
    );
  });

  it("resolves profile names and ids case-insensitively", () => {
    expect(resolveProfile(profiles, "VANILLA").id).toBe("vanilla");
    expect(resolveProfile(profiles, "Personal").id).toBe("personal");
    expect(() => resolveProfile(profiles, "missing")).toThrow("Available profiles: Vanilla, Personal");
  });

  it("lists enabled capability names and kinds for every profile", () => {
    const capabilities: Capability[] = [
      {
        id: "mcp-docs",
        kind: "mcp",
        name: "docs",
        config: { url: "https://example.com/mcp" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      },
      {
        id: "hook-format",
        kind: "hook",
        name: "format",
        event: "PostToolUse",
        handlers: [{ type: "command", command: "npm run format" }],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      }
    ];
    const configured = profiles.map((profile) =>
      profile.id === "personal" ? { ...profile, capabilityIds: capabilities.map((item) => item.id) } : profile
    );

    const output = formatProfileList(configured, capabilities);
    expect(output).toContain("Vanilla (system)");
    expect(output).toContain("Enabled capabilities: none");
    expect(output).toContain("Enabled capabilities (2):");
    expect(output).toContain("- docs [MCP server]");
    expect(output).toContain("- format [Hook · PostToolUse]");
  });
});
