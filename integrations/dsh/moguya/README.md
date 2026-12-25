# Moguya image editor — DeepSeek Harness bundle

`@local/moguya` 1.0.0 · Host + configuration bundle for DeepSeek Harness (DSH) 0.3.0-rc.4.

This bundle connects the local [Moguya](../../../README.md) image editor (蘑菇鸭) to DSH. It adds a discoverable **Moguya image editor** entry in Plugins, registers the bundled `moguya` skill, and launches the Moguya MCP gateway over stdio so agents can inspect hardware/plugins/projects, create and edit images, and scaffold/validate/install image plugins.

## What it adds

| Row / resource | Kind | Effect |
| --- | --- | --- |
| Bundle `@local/moguya` | Bundle | Shows **Moguya image editor** / **蘑菇鸭图片编辑器** in Plugins with an original duck-in-a-photo-frame icon and localized description. |
| `moguya-mcp` | `@deepseek-ai/dsh-mcp-client` row | Starts the Moguya MCP gateway over **stdio** and registers its tools as `mcp__moguya__<rawName>`. |
| `moguya-agent-skill` | `@local/moguya` Host row | Registers the bundled `moguya` skill on `ctx.skills` (soft dependency; skipped if no skill service is mounted). |
| `skills/moguya/` | Bundled skill + references | The agent playbook: tool routing, safety gates, mask format, plugin-authoring workflow and troubleshooting. |

Tools exposed (raw MCP name → DSH tool name):

| Raw name | DSH name | Purpose |
| --- | --- | --- |
| `moguya_status` | `mcp__moguya__moguya_status` | App/data/plugin/hardware overview and how to open the UI. |
| `moguya_hardware` | `mcp__moguya__moguya_hardware` | GPU/VRAM snapshot and per-plugin hardware fit. |
| `moguya_list_plugins` | `mcp__moguya__moguya_list_plugins` | Discovered plugins, readiness, install and hardware state. |
| `moguya_get_plugin` | `mcp__moguya__moguya_get_plugin` | One plugin's manifest, install plan and current status. |
| `moguya_install_plugin` | `mcp__moguya__moguya_install_plugin` | Start model/workflow/custom-node installation after consent. |
| `moguya_plugin_install_status` | `mcp__moguya__moguya_plugin_install_status` | Poll an install job's progress and errors. |
| `moguya_plugin_scaffold` | `mcp__moguya__moguya_plugin_scaffold` | Scaffold a new plugin under `plugins/<id>/`. |
| `moguya_plugin_write_file` | `mcp__moguya__moguya_plugin_write_file` | Write a whitelisted plugin file inside `plugins/<id>/`. |
| `moguya_plugin_validate` | `mcp__moguya__moguya_plugin_validate` | Validate a plugin's manifest, workflow and entry before running it. |
| `moguya_list_projects` | `mcp__moguya__moguya_list_projects` | List Moguya projects. |
| `moguya_get_project` | `mcp__moguya__moguya_get_project` | Read a project's layers, canvas and editor link. |
| `moguya_import_image` | `mcp__moguya__moguya_import_image` | Import a local image path or data URL into a project. |
| `moguya_create_image` | `mcp__moguya__moguya_create_image` | Generate an image through a text-to-image plugin. |
| `moguya_edit_image` | `mcp__moguya__moguya_edit_image` | Edit a project layer or local image through a plugin. |
| `moguya_start_web` | `mcp__moguya__moguya_start_web` | Start the local Moguya Web UI on demand. |
| `moguya_open_app` | `mcp__moguya__moguya_open_app` | Open the Moguya desktop app, optionally at a project. |

Exact arguments, result shapes and worked examples live in the skill references (`skills/moguya/references/tool-playbook.md`).

## Requirements

- **DSH** `0.3.0-rc.4` (declared `engines.dsh: ">=0.3.0-rc.4 <0.4.0-0"`). The bundle has no runtime dependencies and no build step.
- **Node.js ≥ 22** at `C:/Program Files/nodejs/node.exe` (verified: v24.20.0 on the authoring machine).
- **Moguya checkout** at `D:/DEV/moguya`, including `scripts/moguya-mcp-stdio.mjs` and `server/agent/**`.
- **Local ComfyUI** running and reachable for image generation/editing, with the selected plugin's models, workflow and (for RealRestorer) custom nodes installed. `qwen-image-2.1-matting` additionally requires a recent ComfyUI with Qwen-Image 2.1 native RGBA VAE support and the built-in `SaveImageAdvanced` node; it needs no custom nodes and shares the other Qwen plugins' 3 base models.
- A GPU that fits the selected plugin's quantization. On the authoring machine (8 GB RTX 5060 Laptop) the five Qwen-Image 2.1 plugins (including matting), FLUX.1 Fill Dev and RealRestorer report `insufficient`; SD 1.5 is the low-VRAM option. Always trust the live `moguya_hardware` result.

The bundle does not download or bundle models, does not start ComfyUI, and stores no credentials. Moguya data defaults to `D:/DEV/moguya/.moguya-data` (`MOGUYA_DATA_DIR` overrides it for other setups).

## Install

The bundle is designed to be installed from this directory with DSH's Plugin Manager. On the authoring machine it is installed in the `desktop` profile through `plugin_manager` `install_bundle`; do not hand-edit the profile's `package.json`, `cordis.patch.yml`, or `node_modules`.

1. In DSH, open **Plugins → Add plugin** and choose the local directory `D:/DEV/moguya/integrations/dsh/moguya` (or use `plugin_manager` `action: install_bundle` with that absolute path).
2. Confirm **Moguya image editor** appears in Plugins and the two rows `moguya-mcp` and `moguya-agent-skill` are active.
3. Open a **new session** as the reliable check. DSH applies the bundle live (HMR): in the authoring session the MCP tools and the `moguya` skill became available immediately after `install_bundle`, but existing sessions may keep their old tool list.
4. In a session with the refreshed tool list, check that the `moguya` skill is listed and that `mcp__moguya__moguya_status` is callable. A blank `moguya` namespace after install usually means the stdio gateway could not start — see Troubleshooting.

To pick up later edits to this installed directory, **toggle the relevant row off and on** (for a skill/text edit, `include:moguya-agent-skill`; for the MCP row, `include:moguya-mcp`) from Plugin Manager or with `plugin_manager set_plugin`. In the authoring profile, `set_plugin` with `enabled: true` alone returned `changed: false` and did **not** refresh the already-loaded skill body; toggling off then on re-registered it with the current SKILL.md and left no profile override. `install_bundle` on an already-installed spec returns `already-installed` and reloads nothing. If a new bundle version or path is involved, install the updated directory the same way. Do not hand-edit the profile.

## Configuration reference

`cordis.patch.yml` inserts:

```yaml
- insert:
    - id: moguya-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: moguya
        transport: stdio
        command: 'C:/Program Files/nodejs/node.exe'
        args:
          - 'D:/DEV/moguya/scripts/moguya-mcp-stdio.mjs'
        cwd: 'D:/DEV/moguya'
        toolLoading: eager
        failOnStartupError: false
        startupTimeoutMs: 30000
        toolCallTimeoutMs: 1900000
        reconnect:
          enabled: true
    - id: moguya-agent-skill
      name: '@local/moguya'
      config: {}
```

- **stdio, on demand**: DSH spawns the gateway as a child process; there is no daemon and no listening port. The process's standard output is MCP JSON-RPC only; logs go to stderr. `cwd` is set to the repo root, and the stdio script also resolves the repo from its own file URL.
- **`failOnStartupError: false`**: if the checkout or script is missing, DSH still starts; the `moguya` skill stays registered but the `mcp__moguya__*` tools are absent and a startup error is logged. Fix the path/script and reload rather than duplicating rows.
- **`startupTimeoutMs: 30000`**: bounds negotiation and initial tool discovery (two MCP stdio probes/connections happen: a DSH negotiation probe and the serving connection).
- **`toolCallTimeoutMs: 1900000`** (≈31.7 min): image generation/editing can take minutes (RealRestorer allows up to ~30 min). Do not lower this near the MCP client's 60 s default.
- **`toolLoading: eager`**: all 16 tools are immediately callable; no `mcp__moguya__load_tools` step.
- **`reconnect.enabled: true`**: the client restarts a crashed stdio child and re-syncs tools (default backoff/attempts).
- **Environment**: the MCP client passes a scrubbed parent environment plus any `env` map. This bundle sets no `env`; the gateway needs none. `MOGUYA_DATA_DIR`, `MOGUYA_PLUGINS_DIR`, `MOGUYA_WEB_PORT` / `MOGUYA_WEB_URL` and `MOGUYA_AGENT_TOKEN` (HTTP only) are optional gateway variables. Do not put API keys in the bundle; Moguya keeps model/ComfyUI settings in its own data dir.

### Alternative: Streamable HTTP gateway (other DSH installs)

If stdio cannot be used (for example a remote Moguya host), start the gateway yourself and configure the same MCP client package over Streamable HTTP:

```bash
pnpm moguya:mcp          # HTTP gateway http://127.0.0.1:4399/mcp; starts Web UI on 4173 unless disabled
```

```yaml
- insert:
    - id: moguya-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: moguya
        transport: streamable-http
        url: http://127.0.0.1:4399/mcp
        toolLoading: eager
        failOnStartupError: false
        toolCallTimeoutMs: 1900000
        reconnect:
          enabled: true
```

For another checkout, replace both absolute paths and `cwd` in the stdio row (Node must be Node ≥ 22). Use only one `moguya` server per registration scope; a second row with the same `serverName` fails to load. The HTTP gateway also serves discovery at `http://127.0.0.1:4399/.well-known/moguya-agent.json` and `GET /health`; it is loopback-only by default and optional `MOGUYA_AGENT_TOKEN` enables a bearer token.

## Using the skill

Ask for Moguya work (for example "generate a picture of …", "remove the watermark from this image", "make a plugin for …") or load the `moguya` skill explicitly. The skill teaches the agent to:

1. Call read-only tools first (`moguya_status` → `moguya_hardware` → `moguya_list_plugins` / `moguya_list_projects`).
2. Check plugin readiness and local ComfyUI before promising a generation; never claim a file was produced without a successful tool result.
3. Explain hardware mismatches, get explicit user consent, and only then call `moguya_install_plugin` with `acknowledgeHardwareWarning: true`. No multi-GB download without approval.
4. Use the correct plugin for the job and the correct mask contract: **black background, white strokes, PNG**. For inpainting/remove-object, white = area to edit/remove; for `qwen-image-2.1-matting`, white = the subject to KEEP (host turns the painted subject into a red outline and asks the model to keep only it; omit the mask for automatic background removal). `sd15-inpainting` and `flux1-fill-dev` require a mask; `qwen-image-2.1-remove-object` and `qwen-image-2.1-matting` take an optional mask; `qwen-image-2.1-prompt-edit`, `qwen-image-2.1-outpaint` and `realrestorer` take no mask. `qwen-image-2.1-matting` returns a real RGBA transparent PNG.
5. Prefer non-destructive `mode` values (`new-layer` / `new-project`) unless the user asked to replace the layer.
6. Author plugins by reading `plugins/README.md`, then `moguya_plugin_scaffold` → `moguya_plugin_write_file` → `moguya_plugin_validate` → install → test with `moguya_edit_image`.

The skill's `resourceBase` is `skills/moguya/`, so the agent can load `references/tool-playbook.md` and `references/plugin-authoring.md` by relative path.

## Troubleshooting

- **No `mcp__moguya__*` tools in a session**: open a new session first (an existing session can retain its old tool list). Then confirm the bundle is installed and enabled, and that `moguya-mcp` is active (Plugins / `cordis_inspect`). In a terminal, smoke-test the server directly:
  ```powershell
  & 'C:\Program Files\nodejs\node.exe' 'D:\DEV\moguya\scripts\moguya-mcp-stdio.mjs'
  ```
  It should read JSON-RPC on stdin and write only JSON to stdout; stderr carries logs. Test `pnpm moguya:mcp:stdio` for the same thing. If the script or `server/agent/**` is missing, restore the Moguya checkout; the skill alone remains usable but no tools appear.
- **Tools listed but every call fails**: the local ComfyUI is down/misconfigured, or the gateway's data dir is unreadable. Call `moguya_status` / `moguya_hardware` to separate gateway problems from generation problems.
- **Install returns `hardware_mismatch`**: expected without consent. Show the user the GPU/VRAM and requirement from the result; only retry with `acknowledgeHardwareWarning: true` after they explicitly agree (including the multi-GB download and license implications).
- **Generation fails or times out**: check plugin install status (`moguya_get_plugin` / `moguya_plugin_install_status`) and ComfyUI reachability; ComfyUI may need a restart after installing new custom nodes (RealRestorer) or models. Do not blindly retry long jobs; report the tool's error text.
- **After editing Moguya's gateway scripts** (`server/agent/**`, `scripts/moguya-mcp*.mjs`): the running DSH stdio child keeps the code it was spawned with. Open a new session (or toggle `include:moguya-mcp` off and on) so a fresh child loads the updated gateway. On this machine the gateway was finalised after the DSH child had started; the `moguya_plugin_install_status` `checkOk` behaviour was verified with a fresh stdio process against the final script.
- **Plugin row missing in Plugins**: install the directory again through Plugin Manager (not by editing profile files). Another row using `@local/moguya` or `serverName: moguya` would conflict; remove duplicates first.

## Security and limitations

- **Local-first, loopback only**: the HTTP gateway binds `127.0.0.1:4399` by default; the Web UI binds `127.0.0.1:4173` by default and has no login. Do not expose either to untrusted networks. For a tunnel/proxy, set `MOGUYA_AGENT_TOKEN` and terminate at a trusted boundary.
- **Model downloads need explicit consent**: `moguya_install_plugin` downloads multi-GB files and verifies sizes/SHA-256. Licenses differ (FLUX.1 Fill Dev and RealRestorer are non-commercial/research-only). On the 8 GB authoring GPU, Qwen/FLUX/RealRestorer are `insufficient`; the MCP server returns `code: "hardware_mismatch"` until the caller passes `acknowledgeHardwareWarning: true`, which an agent must only do after the user agrees. Only installation is VRAM-gated: create/edit do not refuse an already-installed plugin on an insufficient fit, but such a run may fail or be very slow. `moguya_plugin_install_status` reports a failed install check as `ok:true` with `checkOk:false` and an `error` (not as an installed state).
- **Generation needs external pieces**: local ComfyUI must be running; local plugins need their models/workflows/custom nodes installed. Run times range from seconds to many minutes; the bundle's 1900 s tool timeout covers the longest bundled plugin but a ComfyUI queue can still exceed it.
- **Outpaint through MCP**: `qwen-image-2.1-outpaint` expects an input image that already includes the gray outpaint canvas (the Web UI composes it around the original). `moguya_edit_image` does not compose that canvas or accept outpaint dimensions; use the Web UI or prepare the padded image first. Prefer `qwen-image-2.1-prompt-edit` for whole-image edits.
- **Plugin authoring is privileged**: scaffolded plugins live in `plugins/<id>/` and run with the app's permissions; the MCP write tools only write whitelisted files inside that directory. Review generated plugin code before installing/running it, and do not treat the write sandbox as a security sandbox for arbitrary code.
- **What was verified during bundle authoring**: `install_bundle` returned `application: "applied"`; Plugins lists `@local/moguya` as enabled; both rows are live; the `moguya` skill loads through DSH with base directory `skills/moguya/`; and `mcp__moguya__moguya_status` / `mcp__moguya__moguya_hardware` succeeded through DSH's MCP bridge in the authoring session. Tool results are the source of truth for created project IDs and file paths. Rendered Plugins UI, the icon as drawn by DSH, and an end-to-end image generation were not exercised by the bundle author. Tools become available once the MCP row is active; if an existing session does not show them, open a new session.
- **No secrets in the bundle**: no API keys, tokens or user project data are stored here. Moguya's own settings/API keys stay in its data directory.

## Layout

```text
integrations/dsh/moguya/
  package.json                 # @local/moguya, exports, files, dsh.bundle.patch, engines.dsh
  cordis.patch.yml             # moguya-mcp (MCP client) + moguya-agent-skill (Host)
  index.js                     # apply(ctx): register bundled moguya skill on ctx.skills
  skills/moguya/SKILL.md       # agent playbook (frontmatter name/description/whenToUse)
  skills/moguya/references/    # tool-playbook.md, plugin-authoring.md
  locale/en.json, locale/zh.json  # meta.title + meta.description
  icon.svg                     # original 36x36 duck-in-a-photo-frame artwork
  README.md                    # this file
```

License: MIT. Author: local.
