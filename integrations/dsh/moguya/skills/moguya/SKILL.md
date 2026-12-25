---
name: moguya
description: Operate the local Moguya (蘑菇鸭) image editor through its MCP tools — inspect GPU, plugin and project state; generate, import and edit images; and scaffold, validate and install image plugins. Use for Moguya image work, watermark or object removal, inpainting, photo restoration, or plugin authoring.
whenToUse: The user mentions Moguya or 蘑菇鸭, asks to generate or edit an image, remove a watermark or object, restore or clean up a photo, inspect or manage Moguya projects or plugins, or add a new Moguya image plugin.
---

# Moguya image editor

Moguya is a local-first image editor (Electron desktop app + local Web mode). Image AI comes from plugins that call a **local ComfyUI** server (or an OpenAI-compatible API); inference does not run inside Moguya. This DSH MCP server is named `moguya`, so every raw tool is called as `mcp__moguya__<rawName>` — for example `mcp__moguya__moguya_status`. Raw names without the prefix are not DSH tools.

## Rules

1. **Orient with read-only calls first.** Call `mcp__moguya__moguya_status`, `mcp__moguya__moguya_hardware`, and `mcp__moguya__moguya_list_plugins` (plus `moguya_list_projects` / `moguya_get_project` when a project is involved). Never guess a plugin ID, layer ID, install state, or file path.
2. **Only tool results are evidence.** Do not claim an image, project, plugin, or download exists unless a successful tool result confirms it (`projectId`, `objectId`, `openUrl`, file path, or image content). A tool error (`isError: true`) is a failure: report the message; never invent a result.
3. **No silent downloads or hardware acknowledgements.** Before installing, tell the user what is missing, the total size, license limits, and the hardware fit, then get explicit consent. When the fit is `insufficient`, `moguya_install_plugin` returns code `hardware_mismatch` unless called with `acknowledgeHardwareWarning: true`. Explain the mismatch, get the user's consent, only then retry with the flag. Never pass the flag pre-emptively.
4. **Expect minutes.** Generation and editing can take seconds to several minutes; RealRestorer can take about 30 minutes. DSH's timeout for these tools is 1900 s. Do not blindly retry a long job; inspect the error and install/ComfyUI state first. Use `includeImage: false` when you only need IDs and paths.
5. **Prefer non-destructive edits.** For a project target, `moguya_edit_image` `mode` defaults to `replace`, which overwrites the selected layer. Use `new-layer` to keep the original layer, or `new-project` for a separate project. Use `replace` only when the user wants that layer modified. Standalone image inputs (`imagePath`/data/base64) are saved as a new project by default (`saveProject: false` to skip saving); `mode` does not apply to them.
6. **Stay local and private.** Do not expose the loopback Web UI or gateway to untrusted networks. Do not print API keys or tokens.

## Choose a plugin

Read live state first (`moguya_list_plugins` / `moguya_get_plugin`); IDs, readiness and hardware fit come from the tool, not from memory. Built-in plugins:

| Task | `pluginId` | Mask and notes |
| --- | --- | --- |
| Generate from text | `qwen-image-2.1-text-to-image` (default for `moguya_create_image`) | No mask. Min 12 GB VRAM. |
| Remove a watermark/object, optional precise region | `qwen-image-2.1-remove-object` | Mask optional. Min 12 GB. |
| Lightweight masked inpainting | `sd15-inpainting` | Mask **required**. Min 4 GB — the low-VRAM option. |
| High-quality masked inpainting | `flux1-fill-dev` | Mask **required**. Min 16 GB, non-commercial. |
| Natural-language whole-image edit | `qwen-image-2.1-prompt-edit` | No mask. Min 12 GB. |
| Outpaint / extend canvas | `qwen-image-2.1-outpaint` | No mask. Min 12 GB. Expects a composed gray-canvas input; see the playbook before using it via MCP. |
| Photo restore / deblur / denoise | `realrestorer` | No mask. Min 24 GB, non-commercial research. |
| Cut out subject → transparent RGBA PNG | `qwen-image-2.1-matting` | Mask optional. **No mask = automatic background removal** (Qwen-Image 2.1 native alpha, no extra segmentation model). **With mask: white = subject to KEEP**; host draws a red outline around the painted subject and asks the model to keep only it. Min 12 GB; 25-step official path, newer ComfyUI with `SaveImageAdvanced` required. |

All built-ins are `local-comfyui` plugins: they need a running local ComfyUI plus their installed models, workflow and (for RealRestorer) custom nodes. A plugin that is listed is not necessarily enabled, installed, or usable on this GPU.

Hardware fit values: `recommended` (meets recommended VRAM), `tight` (meets minimum but below recommended; slower / may offload), `insufficient` (below minimum; install requires explicit acknowledgement), `unknown` (no declared requirement, or VRAM could not be detected — do not treat as matched). Trust `moguya_hardware` at runtime: on the 8 GB RTX 5060 Laptop authoring machine the five Qwen plugins (including matting), FLUX and RealRestorer report `insufficient`; only SD 1.5 is `recommended`. Only **installation** is gated on VRAM fit — running an already-installed plugin via create/edit is not blocked by the server, but on `insufficient` hardware expect failure or very slow runs, and tell the user before trying.

## Core workflows

- **Generate an image**: `moguya_status` → `moguya_hardware` → `moguya_list_plugins` (check the text-to-image plugin) → `moguya_create_image` with `prompt`, optional `pluginId`, `width`/`height` or `resolution` (`1K`/`2K`/`3K`, long edge 1024/2048/3072) + `aspectRatio` (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`), `projectName`, and `seed`. Defaults are 1K / 1:1 (1024×1024). Report the returned `projectId` / `openUrl`; call `moguya_get_project` if you need to confirm what was saved.
- **Edit a local image**: check the plugin is ready → `moguya_edit_image` with `imagePath` (absolute path on the MCP host), `imageDataUrl`, or `imageBase64`, plus `pluginId`, `prompt`, and a mask when required. Standalone image inputs are saved as a new project by default (`saveProject: false` returns only the image); `projectName` names the new project.
- **Edit an existing project layer**: `moguya_get_project` → pick the image layer's `objectId` → `moguya_edit_image` with `projectId`, `objectId`, `pluginId`, `prompt`, optional `maskPath`, and the chosen `mode` (`replace`, `new-layer`, or `new-project`).
- **Cut out a subject (transparent PNG)**: `qwen-image-2.1-matting` with just an image returns an RGBA PNG (no mask = auto background removal). For a specific/ambiguous subject, paint a black-background white mask covering the **whole subject** and pass `maskPath`; white means **keep**, not remove. The result keeps real alpha; report that the output is transparent and mention if the download/install is needed.
- **Import only**: `moguya_import_image` with `imagePath` or `imageDataUrl` (also `imageBase64`), optional `projectName`; pass `projectId` to append to an existing project.
- **Show the result**: `moguya_start_web` returns/starts the local Web UI; `moguya_open_app` returns the project deep link and, with `open: true`, requests the default browser. Check `opened: true` before saying a browser opened; if false, give the user the URL. A Web UI started by a stdio gateway call closes when that gateway exits — run `pnpm start:web` separately for a persistent UI.

## Masks

- Format: **opaque PNG with a black background and white painted strokes**. For inpainting/object removal, white marks the area to edit/remove; for **`qwen-image-2.1-matting`, white marks the subject to keep** (the host draws a red outline around the painted subject and asks the model to keep only it). Do not use colored or inverted masks.
- Pass `maskPath` (absolute path readable by the MCP process) or `maskDataUrl` (`data:image/png;base64,...`). Prefer `maskPath` for large masks to keep tool arguments small.
- `sd15-inpainting` and `flux1-fill-dev` **require** a mask. `qwen-image-2.1-remove-object` and `qwen-image-2.1-matting` accept an optional mask; the host draws the white region as a red outline and appends instructions. For remove-object the mask is the region to remove; for matting the mask is the subject to keep and the prompt clauses say "keep only the subject outlined in red". `qwen-image-2.1-prompt-edit`, `qwen-image-2.1-outpaint` and `realrestorer` take no mask.
- For object removal, describe only the target ("Remove the watermark at the bottom right."); broad lists such as "watermark, text, logo" can over-erase. If the prompt is vague or the mask covers the wrong area, fix that before retrying.

## Installing plugin models

1. `moguya_get_plugin {pluginId}` — read the install plan (missing items, size, license), hardware requirement and current fit.
2. Explain to the user: files/size, license and hardware implications; get explicit consent. Do not download multi-GB models unprompted.
3. `moguya_install_plugin {pluginId}`. If it returns `hardware_mismatch`, stop and explain; after the user explicitly agrees to proceed on insufficient hardware, retry with `acknowledgeHardwareWarning: true`.
4. Poll `moguya_plugin_install_status {pluginId}` and report real progress until the job is done or errors. If it returns `ok:true` but `checkOk:false`, the install check itself failed (often no ComfyUI install directory configured) — report its `error`, fix the configuration, and do not treat the plugin as installed. Installation does not start or restart ComfyUI; custom nodes or new models may need a ComfyUI restart before they work.
5. Do not report a plugin as installed until the status/get-plugin result says the install is complete.

## Authoring a plugin

1. Read `plugins/README.md` first (use the read tool on the Moguya checkout at `D:/DEV/moguya`, or ask the user for the checkout path); then read one existing plugin's `plugin.json`, `index.mjs` and workflow (for example `plugins/qwen-image-2.1-prompt-edit/` or `plugins/realrestorer/`). This contract is mandatory.
2. `moguya_plugin_scaffold` with `id`, `name`, `description`, optional `tags`, `hardware`, `workflow` — creates `plugins/<id>/plugin.json`, `index.mjs`, a workflow and `README.md`. Existing directories are refused, so built-ins are protected. The skeleton declares `install.workflow`, so it needs that workflow installed before it can run (or you edit the install plan); the default passthrough workflow only proves plumbing, not a real image model.
3. `moguya_plugin_write_file {pluginId, path, content}` for whitelisted files inside `plugins/<id>/` (`.json`, `.mjs`, `.js`, `.cjs`, `.md`, `.txt`, `.yaml`, `.yml`, `.svg`; ≤ 5 MB). No arbitrary paths; `..`, absolute paths, `node_modules` and symlink escapes are refused, and JSON is parsed before writing. Every write auto-validates; a validation failure is an error result (`structuredContent.written` tells you whether the file was written).
4. `moguya_plugin_validate {pluginId}` — fix every reported error; check the returned `hardwareFit`. Validation does not run inference.
5. Models/custom nodes: declare real `sizeBytes`/`sha256` in the plugin's `install` plan (never invent them), state the license, then install after consent as above. Test the plugin with `moguya_edit_image` once it is installed and local ComfyUI is running.
6. Plugins only call the injected `provider` (`comfyui` / `llm`); they must not use `fetch`, read files, or spawn processes. Plugins run as local Node code with the app's permissions — review generated code before running it.

Full argument tables, result details, and examples: `references/tool-playbook.md`. Detailed authoring flow and manifest requirements: `references/plugin-authoring.md`.

## If `mcp__moguya__*` tools are missing

- MCP tools and this skill come from the bundle's rows once they are active. **Open a new session** after installing/enabling the bundle if the tools are not already present; an existing session may keep its old tool list.
- In DSH, check **Plugins** for **Moguya image editor** (enabled) and that the `moguya-mcp` row is active. This machine's `desktop` profile already has the bundle installed; do not hand-edit profile files or duplicate the row.
- From the Moguya checkout, self-test the gateway: `pnpm moguya:mcp:stdio` (or `node scripts/moguya-mcp-stdio.mjs`); stdout must be JSON-RPC only, logs go to stderr. `pnpm moguya:mcp` starts the Streamable HTTP gateway at `http://127.0.0.1:4399/mcp` (plus the Web UI) for other DSH installs; discovery is at `http://127.0.0.1:4399/.well-known/moguya-agent.json`.
- For this machine: checkout `D:/DEV/moguya`, Node ≥ 22 at `C:/Program Files/nodejs/node.exe`, bundle `D:/DEV/moguya/integrations/dsh/moguya`. First setup: `git clone https://github.com/adisonshadow/moguya.git`, `pnpm install`, `pnpm build:web`. The stdio config starts the gateway on demand, so no daemon is required.
- Missing script/checkout: the bundle's `failOnStartupError: false` lets DSH start and still registers this skill, but the tools stay absent until the checkout/script is restored and the MCP row reloads.
