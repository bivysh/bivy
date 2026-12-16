// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
/** JSON Schema for editor integration and non-TypeScript plugin tooling. */
export const PLUGIN_MANIFEST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://bivy.sh/schemas/plugin/v1alpha1.json",
  title: "Bivy plugin manifest",
  description: "A declarative Bivy plugin manifest: agents, chat widgets, tools, themes, guides, skills, composer actions and panels.",
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "metadata", "contributes"],
  properties: {
    apiVersion: { const: "bivy.sh/v1alpha1" },
    kind: { const: "Plugin" },
    metadata: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name", "version"],
      properties: {
        id: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$", maxLength: 48 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        version: {
          type: "string",
          maxLength: 64,
          pattern: "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$",
        },
        description: { type: "string", minLength: 1, maxLength: 500 },
        homepage: { type: "string", format: "uri", maxLength: 1000 },
      },
    },
    requires: {
      type: "object",
      additionalProperties: false,
      required: ["bivy"],
      properties: {
        bivy: { type: "string", minLength: 1, maxLength: 120 },
      },
    },
    contributes: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        agents: { type: "array", maxItems: 20, items: { $ref: "#/$defs/agent" } },
        widgets: { type: "array", maxItems: 20, items: { $ref: "#/$defs/widget" } },
        tools: { type: "array", maxItems: 50, items: { $ref: "#/$defs/tool" } },
        themes: { type: "array", maxItems: 20, items: { $ref: "#/$defs/theme" } },
        guides: { type: "array", maxItems: 20, items: { $ref: "#/$defs/guide" } },
        skills: { type: "array", maxItems: 50, items: { $ref: "#/$defs/skill" } },
        actions: { type: "array", maxItems: 20, items: { $ref: "#/$defs/action" } },
        panels: { type: "array", maxItems: 5, items: { $ref: "#/$defs/panel" } },
      },
    },
  },
  $defs: {
    relativeFile: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      pattern: "^(?!/)(?!.*(^|/)\\.\\.(/|$))[^\\\\]+$",
    },
    widget: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name", "entry"],
      properties: {
        id: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
        name: { type: "string", minLength: 1, maxLength: 120 },
        description: { type: "string", minLength: 1, maxLength: 500 },
        entry: { allOf: [{ $ref: "#/$defs/relativeFile" }, { pattern: "\\.html?$" }] },
      },
    },
    tool: {
      type: "object",
      additionalProperties: false,
      required: ["name", "description", "command"],
      properties: {
        name: { type: "string", pattern: "^[a-z][a-z0-9_]{1,63}$" },
        description: { type: "string", minLength: 1, maxLength: 1000 },
        input: {
          type: "object",
          maxProperties: 32,
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            required: ["type"],
            properties: {
              type: { enum: ["string", "number", "boolean", "array", "object"] },
              description: { type: "string", maxLength: 500 },
              required: { type: "boolean" },
            },
          },
        },
        command: { type: "string", minLength: 1, maxLength: 500 },
        args: { $ref: "#/$defs/stringArgs" },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 300 },
        widgets: { type: "boolean" },
      },
    },
    theme: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name", "colors"],
      properties: {
        id: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
        name: { type: "string", minLength: 1, maxLength: 120 },
        mode: { enum: ["light", "dark"] },
        colors: {
          type: "object",
          additionalProperties: false,
          required: ["background", "foreground"],
          properties: Object.fromEntries(["background", "foreground", "accent", "selection", "muted", "red", "green", "yellow", "blue", "magenta", "cyan", "orange"].map((key) => [key, { type: "string", pattern: "^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$" }])),
        },
      },
    },
    guide: {
      type: "object",
      additionalProperties: false,
      required: ["topic", "file"],
      properties: {
        topic: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
        file: { allOf: [{ $ref: "#/$defs/relativeFile" }, { pattern: "\\.md$" }] },
      },
    },
    skill: {
      type: "object",
      additionalProperties: false,
      required: ["name", "file"],
      properties: {
        name: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
        file: { allOf: [{ $ref: "#/$defs/relativeFile" }, { pattern: "/SKILL\\.md$" }] },
      },
    },
    action: {
      type: "object",
      additionalProperties: false,
      required: ["id", "label", "prompt"],
      properties: {
        id: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
        label: { type: "string", minLength: 1, maxLength: 40 },
        description: { type: "string", minLength: 1, maxLength: 200 },
        prompt: { type: "string", minLength: 1, maxLength: 4000 },
        send: { type: "boolean" },
      },
    },
    panel: {
      type: "object",
      additionalProperties: false,
      required: ["id", "title", "widget"],
      properties: {
        id: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
        title: { type: "string", minLength: 1, maxLength: 40 },
        widget: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
        data: { type: "object" },
      },
    },
    stringArgs: {
      type: "array",
      maxItems: 100,
      items: { type: "string", maxLength: 4096 },
    },
    agent: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name", "adapter"],
      properties: {
        id: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$", maxLength: 48 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        description: { type: "string", minLength: 1, maxLength: 500 },
        hidden: { type: "boolean" },
        authOwner: { enum: ["agent", "bivy", "mixed"] },
        adapter: {
          oneOf: [
            { $ref: "#/$defs/processAdapter" },
            { $ref: "#/$defs/acpAdapter" },
          ],
        },
      },
    },
    processAdapter: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "command"],
      properties: {
        kind: { const: "process" },
        command: { type: "string", minLength: 1, maxLength: 500 },
        args: { $ref: "#/$defs/stringArgs" },
        promptMode: { enum: ["argv", "stdin"] },
        structured: {
          type: "object",
          additionalProperties: false,
          required: ["args", "parser"],
          properties: {
            args: { $ref: "#/$defs/stringArgs" },
            parser: {
              enum: [
                "bivy-protocol",
                "claude-stream-json",
                "codex-json",
                "goose-stream-json",
                "gemini-json",
                "antigravity-stream-json",
                "generic-stream-json",
                "generic-json"
              ],
            },
          },
        },
        resume: {
          type: "object",
          additionalProperties: false,
          required: ["args"],
          properties: {
            args: { $ref: "#/$defs/stringArgs" },
            newArgs: { $ref: "#/$defs/stringArgs" },
          },
        },
        model: {
          type: "object",
          additionalProperties: false,
          required: ["flag", "choices"],
          properties: {
            flag: { type: "string", minLength: 1, maxLength: 120 },
            insertAt: { type: "integer", minimum: 0, maximum: 20 },
            choices: {
              type: "array",
              minItems: 1,
              maxItems: 100,
              items: { $ref: "#/$defs/model" },
            },
          },
        },
      },
    },
    acpAdapter: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "command"],
      properties: {
        kind: { const: "acp" },
        command: { type: "string", minLength: 1, maxLength: 500 },
        args: { $ref: "#/$defs/stringArgs" },
      },
    },
    model: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 300 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        provider: { type: "string", minLength: 1, maxLength: 120 },
      },
    },
  },
} as const;
