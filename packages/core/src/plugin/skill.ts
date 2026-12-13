/// <reference path="../markdown.d.ts" />

export * as SkillPlugin from "./skill.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Document } from "@opencode/schema/config"
import { Effect } from "effect"
import { AbsolutePath } from "../schema.js"
import { Skill } from "../skill.js"
import { Config } from "../config.js"
import { Environment } from "../environment/index.js"
import { Flag } from "../flag.js"
import { Global } from "@opencode/util/global"
import os from "os"
import opencodeContent from "./skill/opencode.md" with { type: "text" }
import reportContent from "./skill/report.md" with { type: "text" }
import apiContent from "./skill/opencode-api.md" with { type: "text" }
import { files } from "./skill/opencode/api.js"
import castcode_explain_code from "./skill/castcode/explain-code.md" with { type: "text" }
import castcode_fix_bug from "./skill/castcode/fix-bug.md" with { type: "text" }
import castcode_git_commit from "./skill/castcode/git-commit.md" with { type: "text" }
import castcode_new_project from "./skill/castcode/new-project.md" with { type: "text" }
import castcode_web_research from "./skill/castcode/web-research.md" with { type: "text" }
import castcode_write_tests from "./skill/castcode/write-tests.md" with { type: "text" }

export const OpencodeContent = opencodeContent
export const ReportContent = reportContent

export const OpencodeDescription =
  "Use this skill for any question about OpenCode itself, including how OpenCode works, using or configuring it, migrating from V1 to V2, troubleshooting it, developing plugins or integrations, using the OpenCode SDK, clients, server, or API, and contributing to the OpenCode codebase. Also use it for OpenCode agents, commands, skills, tools, permissions, MCP servers, providers, models, themes, keybinds, formatters, the CLI, TUI, desktop app, and web app."
const REPORT_DESCRIPTION =
  "Use when the user wants to report an opencode issue or bug. Collect standard diagnostics, add user-specific reproduction context, and publish the issue with GitHub CLI."

const CASTCODE_SKILLS = [
  { id: "explain-code", description: "Explain how some code works. Use when the user asks what a file, function or project does.", content: castcode_explain_code },
  { id: "fix-bug", description: "Find and fix a bug. Use when something errors, crashes or gives the wrong result.", content: castcode_fix_bug },
  { id: "git-commit", description: "Commit changes with a clear message. Use when the user asks to commit or save work in git.", content: castcode_git_commit },
  { id: "new-project", description: "Start a new small project or script from scratch. Use when the folder is empty or the user asks to build something new.", content: castcode_new_project },
  { id: "web-research", description: "Look something up on the web. Use for docs, error messages, library versions or anything after your training.", content: castcode_web_research },
  { id: "write-tests", description: "Add tests for existing code. Use when asked for tests or before changing risky code.", content: castcode_write_tests },
]

export const Plugin = define({
  id: "opencode.skill",
  effect: Effect.fn(function* (ctx) {
    const environment = yield* Environment.Service
    // The API section and its files describe `opencode://` fetch, which only a local environment has.
    const api = environment.id === Environment.localID && (yield* Flag.enabled("opencode_api"))
    const skills = yield* Skill.Service
    // Skill.Service rather than ctx.skill, whose editor can't add a skill's files.
    yield* skills.transform((editor) => {
      editor.add(
        Skill.Info.make({
          id: Skill.ID.make("opencode"),
          name: Skill.Name.make("OpenCode"),
          description: "Questions about CastCode/OpenCode itself: config, agents, providers, skills, MCP, the TUI or the server.",
          path: AbsolutePath.make("skill://opencode/SKILL.md"),
          // With opencode:// fetch, its API section points there instead of the `opencode api` command.
          content: api
            ? OpencodeContent.replace(/## \[API\][^]*?(?=## \[Client\])/, `${apiContent}\n`)
            : OpencodeContent,
        }),
        api ? files : undefined,
      )
      for (const item of CASTCODE_SKILLS)
        editor.add(
          Skill.Info.make({
            id: Skill.ID.make(item.id),
            name: Skill.Name.make(item.id),
            description: item.description,
            path: AbsolutePath.make(`skill://${item.id}/SKILL.md`),
            content: item.content,
          }),
        )
    })
  }),
})

const reportContentWithDiagnostics = Effect.fn("SkillPlugin.reportContentWithDiagnostics")(function* (
  app: Context["app"],
) {
  const plugins = yield* configuredPlugins()
  // Under emulation on Windows ARM64, os.arch() reads x64 but PROCESSOR_IDENTIFIER still names the ARM host.
  const emulated =
    process.platform === "win32" && os.arch() === "x64" && process.env.PROCESSOR_IDENTIFIER?.startsWith("ARM")
  return [
    ReportContent,
    "",
    "## Runtime Diagnostics Snapshot",
    "",
    "These values were captured when the built-in report skill was registered. Verify them before publishing.",
    "",
    `- opencode version: ${app.version}`,
    `- install/channel: ${app.channel}`,
    `- OS: ${os.type()} ${os.release()} (${os.platform()} ${os.arch()}${emulated ? ", emulated on ARM64" : ""})`,
    `- Terminal: ${terminal()}`,
    `- Shell: ${shell()}`,
    `- Active plugins: ${plugins.length === 0 ? "None found in config" : plugins.join(", ")}`,
    `- Log directory: ${Global.Path.log}`,
  ].join("\n")
})

const configuredPlugins = Effect.fn("SkillPlugin.configuredPlugins")(function* () {
  const config = yield* Config.Service
  return (yield* config.entries())
    .filter((entry): entry is Document => entry.type === "document")
    .flatMap((entry) => entry.info.plugins ?? [])
    .map((entry) => (typeof entry === "string" ? entry : entry.package))
    .toSorted()
})

function terminal() {
  return (
    [
      process.env.TERM_PROGRAM ? `TERM_PROGRAM=${process.env.TERM_PROGRAM}` : undefined,
      process.env.TERM ? `TERM=${process.env.TERM}` : undefined,
      process.env.COLORTERM ? `COLORTERM=${process.env.COLORTERM}` : undefined,
    ]
      .filter((item): item is string => item !== undefined)
      .join(", ") || "Unavailable: terminal environment variables are not set"
  )
}

function shell() {
  return (
    process.env.SHELL ??
    process.env.ComSpec ??
    process.env.COMSPEC ??
    "Unavailable: shell environment variable is not set"
  )
}
