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

1. **Antigravity CLI sign-in (Google AI Pro / Ultra, Workspace, Enterprise)** —
   run `agy login` (or `agy login --no-browser` on a headless machine) once on
   the node. Antigravity caches credentials in your OS keyring and reuses them
   across headless and ACP runs.
2. **Google AI Ultra subscription OAuth in Bivy** — under **Keys & OAuth →
   Google** (or `bivy provider login`), sign in with your Google AI Ultra plan
   (`google-ai-ultra`). Because Google approves each application's Desktop app
   OAuth client separately, set `BIVY_GOOGLE_AI_ULTRA_CLIENT_ID` and
   `BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET` on your node for Bivy-owned OAuth, or
   sign in through Pi (`bivy run pi` → `/login`) and let Bivy fold the session
   into its encrypted vault. Grants use RFC 9449 DPoP-bound refresh tokens and
   expire after 7 days.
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
