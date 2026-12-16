// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// Antigravity CLI (`agy`) authentication bridge.
//
// Drives `agy login --no-browser` through Bivy's standard AuthInteraction
// contract (auth_url + manual_code paste-back) so users can sign in with their
// Google AI Pro, Google AI Ultra, Workspace, or personal Google Account right
// from the Bivy app — without needing a deployment-registered Google AI Ultra
// Desktop OAuth client. `agy` itself owns its OAuth client and token storage;
// Bivy never touches or duplicates `agy`'s internal tokens.

import { execFile as execFileCb, spawn as spawnProcess, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AuthInteraction } from "./oauth/model-oauth.js";

const execFile = promisify(execFileCb);

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const STATUS_TIMEOUT_MS = 5_000;
const STATUS_CACHE_TTL_MS = 5_000;
const MAX_CAPTURE_BYTES = 64 * 1024;
// `agy login --no-browser` prints https://accounts.google.com/o/oauth2/auth?...
const GOOGLE_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+/;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export interface AntigravityCliDeps {
  /** Override the `agy` binary path (used in tests). */
  command?: string;
  /** Override PATH lookup (used in tests). */
  env?: NodeJS.ProcessEnv;
  /** Override home directory for fallback binary paths (used in tests). */
  home?: string;
  /** Override process spawn (used in tests). */
  spawn?: typeof spawnProcess;
  /** Override execFile for `--status` / `logout` (used in tests). */
  execFile?: (cmd: string, args: string[], opts: { timeout: number; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>;
  /** Override login timeout in ms (used in tests). */
  timeoutMs?: number;
}

let statusCache: { command: string; ok: boolean; at: number } | undefined;

/** Clear the short-lived `agy login --status` cache (call after login/logout). */
export function invalidateAntigravityAuthCache(): void {
  statusCache = undefined;
}

function isExecutable(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Locate the `agy` CLI binary on PATH or common user install locations. */
export function resolveAntigravityCommand(deps: Pick<AntigravityCliDeps, "command" | "env" | "home"> = {}): string | undefined {
  if (deps.command !== undefined) return deps.command.trim() || undefined;
  const env = deps.env ?? process.env;
  const override = env.BIVY_ANTIGRAVITY_CMD?.trim();
  if (override) return isExecutable(override) ? override : undefined;

  const pathVar = env.PATH ?? "";
  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  for (const dir of pathVar.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const full = path.join(trimmed, name);
      if (isExecutable(full)) return full;
    }
  }

  const home = deps.home ?? os.homedir();
  const extraDirs = [
    env.BIVY_AGENT_BIN_DIR?.trim(),
    path.join(home, ".local", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ].filter((d): d is string => Boolean(d));

  for (const dir of extraDirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutable(full)) return full;
    }
  }
  return undefined;
}

/** Check whether `agy` currently has a signed-in session (`agy login --status`). */
export async function checkAntigravityAuthStatus(
  deps: AntigravityCliDeps & { force?: boolean } = {},
): Promise<boolean> {
  const command = resolveAntigravityCommand(deps);
  if (!command) return false;

  const useCache = !deps.force && !deps.execFile && deps.command === undefined;
  if (useCache && statusCache && statusCache.command === command && Date.now() - statusCache.at < STATUS_CACHE_TTL_MS) {
    return statusCache.ok;
  }

  const run = deps.execFile ?? ((cmd: string, args: string[], opts: { timeout: number; env: NodeJS.ProcessEnv }) => execFile(cmd, args, opts));
  const env = { ...(deps.env ?? process.env), NO_COLOR: "1", TERM: "dumb" };
  let ok = false;
  try {
    await run(command, ["login", "--status"], { timeout: STATUS_TIMEOUT_MS, env });
    ok = true;
  } catch {
    ok = false;
  }
  if (useCache) statusCache = { command, ok, at: Date.now() };
  return ok;
}

/** Best-effort `agy logout` when the user resets/disconnects Google in Bivy. */
export async function logoutAntigravityCli(deps: AntigravityCliDeps = {}): Promise<void> {
  invalidateAntigravityAuthCache();
  const command = resolveAntigravityCommand(deps);
  if (!command) return;
  const run = deps.execFile ?? ((cmd: string, args: string[], opts: { timeout: number; env: NodeJS.ProcessEnv }) => execFile(cmd, args, opts));
  const env = { ...(deps.env ?? process.env), NO_COLOR: "1", TERM: "dumb" };
  try {
    await run(command, ["logout"], { timeout: STATUS_TIMEOUT_MS, env });
  } catch {
    // Best-effort: `agy` may already be signed out or unavailable.
  }
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function appendBounded(buffer: string, chunk: string): string {
  const next = buffer + chunk;
  return next.length > MAX_CAPTURE_BYTES ? next.slice(next.length - MAX_CAPTURE_BYTES) : next;
}

function extractFailureMessage(stderr: string, stdout: string, code: number | null): string {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("Open this URL") && !line.startsWith("Paste the authorization code") && !GOOGLE_AUTH_URL_RE.test(line));
  const last = lines[lines.length - 1];
  if (last) return last.replace(/^Error:\s*/i, "");
  return `Antigravity CLI login failed${code !== null ? ` (exit ${code})` : ""}`;
}

/**
 * Drive `agy login --no-browser` through Bivy's AuthInteraction so users can
 * complete Google sign-in (Google AI Pro, Ultra, Workspace, or personal account)
 * directly from the Bivy app on any device.
 */
export async function loginAntigravityCli(interaction: AuthInteraction, deps: AntigravityCliDeps = {}): Promise<void> {
  const command = resolveAntigravityCommand(deps);
  if (!command) {
    throw new Error(
      "Antigravity CLI (`agy`) is not installed on this machine. Install it (`curl -fsSL https://antigravity.google/cli/install.sh | bash`) or configure BIVY_GOOGLE_AI_ULTRA_CLIENT_ID and BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET.",
    );
  }
  if (interaction.signal?.aborted) throw new Error("Login cancelled");

  const spawn = deps.spawn ?? spawnProcess;
  const env = { ...(deps.env ?? process.env), NO_COLOR: "1", TERM: "dumb" };
  const timeoutMs = deps.timeoutMs ?? LOGIN_TIMEOUT_MS;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let prompted = false;
    let stdout = "";
    let stderr = "";
    let child: ChildProcess;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      interaction.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };

    const killChild = () => {
      try {
        if (child && !child.killed && child.exitCode === null) child.kill("SIGTERM");
      } catch {
        // Ignore kill races on already-exited processes.
      }
    };

    const onAbort = () => {
      killChild();
      finish(new Error("Login cancelled"));
    };

    const timer = setTimeout(() => {
      killChild();
      finish(new Error("Antigravity CLI login timed out. Try signing in again."));
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawn(command, ["login", "--no-browser"], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    interaction.signal?.addEventListener("abort", onAbort, { once: true });

    const maybeHandleUrl = (combined: string) => {
      if (prompted || settled) return;
      const match = combined.match(GOOGLE_AUTH_URL_RE);
      if (!match) return;
      prompted = true;
      const url = match[0];
      interaction.notify({
        type: "auth_url",
        url,
        instructions: "Continue with Google in your browser. Copy the authorization code (or full callback URL) and paste it back here.",
      });
      const promptPromise = interaction.prompt({
        type: "manual_code",
        message: "Paste the authorization code or callback URL:",
        signal: interaction.signal,
      });
      promptPromise.then(
        (raw) => {
          if (settled) return;
          const submitted = raw.trim();
          if (!submitted) {
            killChild();
            finish(new Error("Authorization code is required"));
            return;
          }
          interaction.notify({ type: "progress", message: "Finishing Antigravity sign-in…" });
          try {
            child.stdin?.write(`${submitted}\n`);
          } catch {
            // If stdin already closed, the child exit handler will surface the result.
          }
        },
        (error: unknown) => {
          if (settled) return;
          killChild();
          finish(error instanceof Error ? error : new Error(String(error)));
        },
      );
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = appendBounded(stdout, stripAnsi(String(chunk)));
      maybeHandleUrl(stdout);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = appendBounded(stderr, stripAnsi(String(chunk)));
      maybeHandleUrl(stderr);
    });
    child.on("error", (error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code === 0) {
        invalidateAntigravityAuthCache();
        finish();
        return;
      }
      finish(new Error(extractFailureMessage(stderr, stdout, code)));
    });
  });
}
