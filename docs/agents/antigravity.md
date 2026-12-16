# Antigravity

Google's Antigravity coding agent (`agy` CLI), run headlessly under Bivy with
structured NDJSON streaming (`--output-format stream-json`), or driven over its
native ACP server (`agy acp`).

- **Runtime id:** `antigravity` (alias `agy`) · **Tier:** Supported · **In picker:** Yes

## Install

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

Verify with `agy --version`.

## Authentication

**Auth owner: mixed.** You can authenticate Antigravity and Gemini 4 models in
three ways:

1. **Antigravity CLI sign-in from the Bivy app or shell (Google AI Pro / Ultra,
   Workspace, Enterprise)** — click **Sign in with Google** under **Providers &
   credentials → Google** (or during **Connect your AI**). When no deployment
   Google AI Ultra Desktop OAuth client is configured, Bivy drives
   `agy login --no-browser` directly on the node, surfaces the Google sign-in
   URL in the app, and completes login when you paste the authorization code or
   callback URL back. You can also run `agy login` (or `agy login --no-browser`)
   in a terminal; Bivy detects the session via `agy login --status`.
2. **Google AI Ultra subscription OAuth in Bivy** — when a deployment sets
   `BIVY_GOOGLE_AI_ULTRA_CLIENT_ID` and `BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET`,
   **Sign in with Google** uses Bivy's native Google AI Ultra DPoP OAuth flow
   (RFC 9449, 7-day grant) and syncs the credential into Bivy's encrypted vault
   (also usable by Pi). Alternatively, sign in through Pi (`bivy run pi` →
   `/login`) and let Bivy fold the session into its vault.
3. **Gemini API key** — add a Google Gemini API key under **Keys & OAuth →
   Google Gemini**. Bivy forwards it as `GEMINI_API_KEY` (set
   `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` to
   route `agy` directly to the Gemini Developer API).

## Models

Wired to Antigravity's `--model` flag:

| id | name |
| --- | --- |
| `gemini-4-neon` | Gemini 4 Neon |
| `gemini-4-carbon` | Gemini 4 Carbon |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen |
| `gemini-pro-orchestrator-neon` | Orchestrator (Neon) |
| `gemini-pro-orchestrator` | Orchestrator (Carbon) |

Override the list per node with `BIVY_ANTIGRAVITY_MODELS`.

## Reasoning effort

**Yes.** Wired to `--effort <low|medium|high|xhigh>` (default `medium`). Override
with `BIVY_ANTIGRAVITY_THINKING`.

## Resume

**Yes.** Headless runs capture `conversation_id` from the `init` / `result`
events and continue via `--conversation <id>` while re-deriving sandbox flags
from the session's tier (`--mode plan`, `--mode accept-edits --sandbox`, or
`--dangerously-skip-permissions`). Terminal hand-off reopens `agy --conversation <id>`.

## ACP promotion (per-tool approvals)

Antigravity CLI ships a native [Agent Client Protocol](https://agentclientprotocol.com)
server (`agy acp`), so it can be driven through Bivy's governed `ProtocolRuntime`
for per-tool Approve/Deny cards and native `session/load` resume:

```bash
BIVY_ANTIGRAVITY_ACP=1 bivy run antigravity   # this agent, via ACP
BIVY_PREFER_ACP=1 …                           # every ACP-capable agent, via ACP
```

Declared as data (`acp: { args: ["acp"], helpToken: "acp" }`); opt-in until
release-certified. See [acp.md](acp.md).

## Run it

Pick Antigravity in the agent picker, or:

```bash
bivy run antigravity
```
