# Moguya MCP tool playbook

Companion to the `moguya` skill. The 16 tool names and their JSON Schemas come from `server/agent/tools.mjs` in the Moguya checkout (DSH 0.3.0-rc.4, bundle 1.0.0). `tools/list` is always authoritative at runtime.

**DSH naming:** prefix every raw name with `mcp__moguya__`. For example raw `moguya_edit_image` → DSH `mcp__moguya__moguya_edit_image`. This file uses raw names for readability.

## Result conventions

- **Success:** one text block (usually Chinese), optional MCP `image` blocks (base64), and `structuredContent` with machine-readable fields (`ok`, IDs, paths, etc.). Image blocks are returned by `moguya_create_image` (always), `moguya_edit_image` (default; `includeImage: false` omits it), and `moguya_get_project` only when `includeImage: true` (default `false`). `moguya_import_image` returns project/layer metadata only — no image block. `includeImage` does not change `structuredContent`.
- **Expected tool failure:** MCP `isError: true` with a readable message in the text block and, when available, a machine-readable `code` in `structuredContent` — for example `hardware_mismatch`. No images are attached to errors.
- **Bad arguments:** returned as a JSON-RPC `invalid_params` error (`参数校验失败（<tool>）：…`) because inputs are validated against the tool schema (unknown properties are rejected). Fix the arguments; do not retry unchanged.
- **Unhandled exception:** `isError: true` with `工具执行失败：…` and `code: "internal_error"`.
- Treat only a non-error result as evidence. Read the returned IDs/paths and report them; never invent a `projectId` or file path.

The gateway also exposes read-only MCP resources (`moguya://status`, `moguya://hardware`, `moguya://plugins`, `moguya://projects`, `moguya://agent-manifest`) when the client supports resources. They are not required for normal work.

## Tool reference

### State and discovery

#### `moguya_status` — no arguments (`{}`)

Overview only; never starts a service. **Call it first** in a new task, especially when the gateway or paths may be misconfigured. Returns `appVersion`, `rootDir`/`repoRoot`, `dataDir`, `pluginsRoot`, `mcpUrl`, `webUrl` (the configured URL even when not running), `webRunning`, `webStartedByAgent`, a `hardware` summary, `counts` (`plugins`, `installed`, `projects`), `nextSteps`, and optional `pluginWarnings`.

#### `moguya_hardware` — `{ refresh?: boolean }`

Local GPU/VRAM snapshot and each plugin's quantization fit. `refresh: true` bypasses the ~60 s probe cache. Use before choosing or installing a local plugin, and trust this result over the table in the skill (the machine's GPU can change). Returns the snapshot (`primary`, `gpus`, `vramGb`, `summary`, `source`, `warnings`, ...) plus `plugins: [{id, name, hardwareFit}]` where each `hardwareFit` carries `status`, `quantization`, `minVramGb`, `recommendedVramGb`, `gpu`, and a human-readable `message`.

**Only installation is gated by VRAM fit.** `moguya_install_plugin` enforces the `insufficient` acknowledgement gate; `moguya_create_image` / `moguya_edit_image` do not refuse an already-installed plugin because the fit is `insufficient` — expect the run to fail or be very slow on unsupported hardware, and tell the user so before trying.

Fit values: `recommended` (≥ recommended VRAM), `tight` (≥ minimum, < recommended; may offload/be slower), `insufficient` (< minimum; no matching quantization), `unknown` (no declared requirement, or VRAM could not be read — not a match).

#### `moguya_list_plugins` — no arguments (`{}`)

Discovered plugins. Use it to pick a real `pluginId` and check whether it is enabled / installed / usable. Returns `count`, `installedCount`, `hardwareSummary`, optional `warnings`, and `plugins[]` rows with `id`, `name`, `version`, `tags`, `type`, `capability`, `capabilityLabel`, `order`, `enabled`, `installed`, `quantization`, `hardwareFit`, `installStatus` (missing count/bytes summary), and `description`.

#### `moguya_get_plugin` — `{ pluginId: string, includeWorkflow?: boolean }`

Complete metadata for one plugin: `name`, `version`, `description`, `tags`, `type`, `capability`, `enabled`, `installed`, `installStatus`, `defaults`, `ui`, `compatibility`, `hardware` + `hardwareFit`, `workflow` (node count, class names, placeholders), and `install` (`models` count/bytes/items, `customNodes` packs, `workflow`, `methods`, `notes`). `includeWorkflow: true` (default `false`) adds the raw ComfyUI API workflow as `structuredContent.workflowRaw` plus `workflowPath` — it can be large, so request it only when you need to inspect or adapt the workflow.

### Install models / custom nodes

#### `moguya_install_plugin` — `{ pluginId: string, acknowledgeHardwareWarning?: boolean }`

Starts a background install job for the plugin's missing models, workflow and custom-node files. Requires the local ComfyUI install directory to be configured in Moguya's settings (`moguya_get_plugin` / `moguya_status` show the state); if configuration is missing the tool returns a readable error and does not download.

- **Must** be preceded by `moguya_hardware` and explicit user consent: downloads range from a few hundred MB to tens of GB. Tell the user the size, destination, license terms and VRAM fit.
- If the fit is `insufficient`, calling without acknowledgement returns `isError` with `code: "hardware_mismatch"` (and hardware detail). Explain the mismatch; retry with `acknowledgeHardwareWarning: true` **only after the user explicitly agrees** to try anyway.
- `acknowledgeHardwareWarning: true` is never a default; do not pass it "to save time", for `tight`/`unknown` fits, or without consent. It is only meaningful for `insufficient`.
- If nothing is missing or a job is already running, the result says so (already installed / already running).
- Installation is asynchronous: poll `moguya_plugin_install_status`. It never starts or restarts ComfyUI.

Success returns `started`, `alreadyInstalled`, `alreadyRunning`, `job` (or `null`), `hardwareFit`, `installStatus`; `acknowledgedHardwareWarning: true` is included only when an `insufficient` fit was acknowledged. An already-complete plugin returns `alreadyInstalled: true`, `started: false`, `job: null`, and downloads nothing. Failure codes include `hardware_mismatch` (with `acknowledgeRequired: true`, `hardwareFit`, `hardware`), `cannot_install` (missing URLs/workflow template in the install plan), `install_check_failed`, and `install_failed`.

#### `moguya_plugin_install_status` — `{ pluginId: string }`

Detailed install state. Poll until the job state is done or error; only then claim completion. Installation errors are reported in the job (and can persist as missing items); surface the real error text. Normal return: `installed`, `checkOk: true`, `installStatus` (missing count/bytes, install dir, error), `missing[]` (up to 40 items with id/kind/name/sizeBytes/required/missingReason), and `job` (or `null`) with `state`, `phase`, `percent`, `doneBytes`, `totalBytes`, `current`, `error`, timestamps. If the install check itself cannot run (for example no ComfyUI install directory is configured), the call still succeeds (`isError` is false) with `checkOk: false`, `installed: false`, `missing: []`, `error`, `installStatus`, and possibly `job`: this is **not** an installed state and not a transport failure — report `error` / `installStatus.error` and fix the configuration. Only an unknown plugin (`plugin_not_found`) or an invalid id returns `isError`.

### Authoring plugins

#### `moguya_plugin_scaffold` — required `{ id, name, description }`

Optional: `tags` (string[]), `capability` (default `custom`), `capabilityLabel` (defaults from capability/name), `order` (1–9999; omitted → max + 1), `hardware` (`{quantization, label?, minVramGb?, recommendedVramGb?, notes?}`), `workflow` (object **or** JSON string, replaces the default passthrough), `prompt` (default prompt for `defaults.prompt`).

Creates `plugins/<id>/` as a **local-comfyui** skeleton: `plugin.json` (including `install.workflow` and hardware declaration), `index.mjs` (calls `provider.runWorkflow`), `workflows/<id>.api.json` (default `LoadImage → SaveImage` passthrough unless `workflow` is supplied), and `README.md`; then validates automatically. `id` must match `^[a-z0-9][a-z0-9.-]{0,63}$` and the directory must not already exist — built-in plugins cannot be overwritten (`plugin_exists`). The skeleton's `install.workflow` means it is not ready to run until that workflow is installed (or you edit the manifest's install plan). Success returns `pluginId`, `order`, `files[]` (relative paths written), `customWorkflow`, `nextSteps`, and a compact `validation`. If the automatic validation fails, the files were still written and the call returns `isError: true` with `written: true`; fix and validate again.

#### `moguya_plugin_write_file` — required `{ pluginId, path, content }`

Write or overwrite a file **inside** the existing plugin directory `plugins/<pluginId>/`. `path` is relative (for example `workflows/<id>.api.json`, `index.mjs`, `plugin.json`, `README.md`).

- Allowed extensions: `.json`, `.mjs`, `.js`, `.cjs`, `.md`, `.txt`, `.yaml`, `.yml`, `.svg`. Content ≤ 5 MB.
- Rejects absolute paths, `..`, `node_modules` and symlink escapes; no delete/execute/remote-fetch.
- JSON content is parsed before writing.
- After writing, the plugin is validated automatically. Success returns `written: true`, `path`, `bytes`, and a compact `validation`. If post-write validation fails, the result is `isError: true` with `written: true` — the file is already saved; fix and rewrite it. Pre-write failures (`invalid_json`, `content_too_large`, `path_escape`, `extension_not_allowed`, ...) do not write and may carry `written: false` or omit the field. A failed validation is not success.

#### `moguya_plugin_validate` — `{ pluginId: string }`

Checks that `plugins/<pluginId>/` is discoverable by `listPlugins`: `plugin.json`, entry file, workflow JSON parsing, node structure, placeholders, version compatibility and hardware fit, plus warnings. It does **not** require models/workflow to be installed and does not run inference. Success returns `discovered: true`, `warnings`, `compatibility`, `hardwareFit`, a `workflow` summary, and a `plugin` summary (including whether it is installed); errors return `isError: true` with `error`/`code`/`warnings` and no plugin summary validation. Fix every error and re-run before installing/testing.

### Projects and images

#### `moguya_list_projects` — no arguments (`{}`)

Lists projects newest-updated first. It does not read large images. Use it to find an existing `projectId` when the user refers to a project by name. Returns `count`, `total`, `webUrl`, and `projects[]` (first 200; the text lists the first 30) with `id`, `name`, `docWidth`, `docHeight`, `docBytes`, `createdAt`, `updatedAt`, `coverUrl`, `coverPath`, and `openUrl`.

#### `moguya_get_project` — `{ projectId: string, objectId?: string, includeImage?: boolean }`

Read-only. Returns `projectId`, `name`, `docWidth`, `docHeight`, `docBackgroundColor`, `docBytes`, `objectCount`, `imageCount`, `objects[]` (up to 300; each has `id`, `type`, `x`, `y`, `width`, `height`, plus image details such as `srcKind`, `naturalW`, `naturalH`), `selectedObjectId`, `cover`, and `openUrl`; `objectsTruncated` appears if there were more than 300. `objectId` picks one image layer; when omitted, the topmost image layer (last in the objects array) is selected. `includeImage: true` adds that layer as an MCP image block plus an `image` summary (`objectId`, `mimeType`, `width`, `height`, `bytes`, `format`); the default (`false`) returns only the summary. Asking for an `objectId` that is missing/not an image, or `includeImage:true` in a project with no image layers, is an error (`object_not_found`, `object_not_image`, `no_image_layer`). Use this before editing a layer so you pass a real `objectId`, and after an edit if you need to confirm saved state.

#### `moguya_import_image` — exactly one of `imagePath` | `imageDataUrl` | `imageBase64`

Optional: `mimeType` (for `imageBase64`; auto-detected by sharp when omitted), `projectName` (default `导入图片`), `projectId` (append to an existing project instead of creating one).

- `imagePath` must be an **absolute** local path readable by the gateway process; PNG/JPEG/WebP/GIF, ≤ 40 MB. Remote URLs are rejected.
- Without `projectId`: creates a new project whose canvas equals the image size (transparent background) and generates a cover. With `projectId`: appends the image as a new top image layer at the origin; the canvas expands to fit; a supplied `projectName` renames that project.
- Exactly one source is required; passing two or none is an error. Prefer `imagePath` when the file is already on the gateway host. `imageBase64` is raw base64 (a data URL there is also tolerated); `mimeType` is optional and auto-detected.
- Returns `mode` (`new-project` or `append`), `projectId`, the new layer's `objectId`, `docWidth`, `docHeight`, `docBytes`, `coverSaved`, `image: {mimeType, width, height, bytes}`, and `openUrl`. It does **not** return an image content block — use `moguya_get_project` with `includeImage:true` or `moguya_open_app` when the user wants to view it.

#### `moguya_create_image` — `{ prompt: string, pluginId?: string, width?: integer, height?: integer, aspectRatio?: string, resolution?: string, projectName?: string, seed?: integer }`

Text-to-image into a **new project**. Defaults: `pluginId` = `qwen-image-2.1-text-to-image`; `resolution` = `1K` (long edge 1024 px), `aspectRatio` = `1:1`; `projectName` derived from the prompt; seed random if omitted (0–4294967295). Sizes: `1K`/`2K`/`3K` = long edge 1024/2048/3072; ratios `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`. Explicit `width`/`height` (32–8192, aligned to 32) take precedence; if only one is given, the other is derived from the ratio.

The chosen plugin must be installed, enabled, and locally runnable (ComfyUI running) — check `moguya_hardware` / `moguya_list_plugins` first. A missing plugin/install/ComfyUI returns an error telling you what to fix; never retry blindly or claim a result. Generation may take minutes. Returns the result image block plus `mode: "new-project"`, `pluginId`, `prompt`, `request: {width, height}`, `image: {mimeType, width, height}`, `projectId`, `objectId`, `docWidth`, `docHeight`, `docBytes`, `coverSaved`, `openUrl`, `provider: {kind, id}`, and `durationMs` when available. If generation succeeds but saving fails, the error code is `project_save_failed` (the image is not returned in errors).

#### `moguya_edit_image` — `{ pluginId: string, … }`

Runs a plugin on a project layer or a standalone image and saves the result. Fields (all validated; unknown fields are rejected):

| Field | Type | Meaning |
| --- | --- | --- |
| `pluginId` | string, required | Plugin to run (e.g. `realrestorer`, `qwen-image-2.1-matting`, `qwen-image-2.1-remove-object`, `sd15-inpainting`, `flux1-fill-dev`, `qwen-image-2.1-prompt-edit`). |
| `prompt` | string | Edit instruction; omitted/empty → plugin or configured default prompt. Some plugins (e.g. mask-only inpainters) accept no prompt. |
| `negativePrompt` | string | Optional negative prompt. |
| `projectId` | string | Target project. **Exactly one** source among `projectId`, `imagePath`, `imageDataUrl`, `imageBase64`. |
| `objectId` | string | Image layer to edit inside `projectId`; omitted → topmost image layer. |
| `imagePath` | string | Standalone input: absolute local path (PNG/JPEG/WebP/GIF, ≤ 40 MB). |
| `imageDataUrl` | string | Standalone input: data URL. |
| `imageBase64` | string | Standalone input: pure base64 (plus optional `mimeType`). |
| `maskPath` | string | Optional mask: absolute local path (≤ 20 MB; PNG/JPEG/WebP/GIF) — **black background, white strokes**. White = area to edit/remove for inpainting & remove-object, but **subject to KEEP for `qwen-image-2.1-matting`**. |
| `maskDataUrl` | string | Optional mask as a data URL (≤ 20 MB). Prefer `maskPath` for large masks. Pass at most one of `maskPath` / `maskDataUrl`; both together is an error. |
| `mode` | `replace` \| `new-layer` \| `new-project` | For a project target: `replace` (default) overwrites the target layer; `new-layer` keeps the original and adds the result layer; `new-project` saves the result as a new project. Standalone image inputs are always saved as a new project unless `saveProject: false`; `mode` is then irrelevant. |
| `projectName` | string | Name of the new project; with an existing project and `replace`/`new-layer` it renames that project (default: the existing name). |
| `saveProject` | boolean, default `true` | Standalone image inputs only: `false` returns the result image without saving a project. |
| `options` | object | Overrides: `steps` (1–200), `cfg` (0–50), `denoise` (0–1), `seed` (0–4294967295), `preserveSize` (default `true`), `timeoutMs` (1000–3600000; local ComfyUI default 1,800,000). No other option keys are accepted. This DSH bundle's outer tool timeout is 1,900,000 ms, so a larger `timeoutMs` is still cut off by DSH first. |
| `includeImage` | boolean, default `true` | `false` returns only text + structured data (saves tokens when you only need IDs). |

- **Masks:** `sd15-inpainting` and `flux1-fill-dev` require a mask; `qwen-image-2.1-remove-object` takes an optional mask (host red-outlines the white area and adds preservation text); `qwen-image-2.1-matting` takes an optional mask where white = the subject to keep (host draws a red outline around the painted subject and asks the model to keep only that subject; omit the mask for automatic background removal); `qwen-image-2.1-prompt-edit`, `qwen-image-2.1-outpaint` and `realrestorer` use no mask. Do not send a mask to a plugin that does not use one. The mask is validated as an image (PNG/JPEG/WebP/GIF, ≤ 20 MB); use an opaque PNG with black background and white strokes — other colors/formats may be rejected or misread.
- **Source handling:** with `projectId`, the input is the selected/topmost image layer (the layer's rendered image, not the whole canvas). With `imagePath`/base64, use `mode: "new-project"` semantics or `saveProject: false`.
- **Non-destructive default:** on a project, `mode` defaults to `replace`. Pass `mode: "new-layer"` or `"new-project"` unless the user asked to overwrite the layer; tell the user which mode you used.
- **Options:** `preserveSize` defaults to `true`, so the result is scaled back to the input size; a plugin may ignore options it does not use.
- **Output:** the result image block (unless `includeImage: false`) plus `pluginId`, `provider: {kind, id}`, `image: {mimeType, width, height}`, `mode`, `saved`, and optional `durationMs`. Saved results add `projectId`, `objectId`, `openUrl`, `docWidth`, `docHeight`, `docBytes`, `coverSaved`; `new-project` from a project target also adds `sourceProjectId`. With `replace`, the layer keeps its position and display size; `new-layer` appends the result at the target layer's `x`/`y`/`width`/`height`; `new-project` creates a project containing only the result. A standalone input with `saveProject: false` returns `mode: "standalone"`, `saved: false` and no project fields. A failed run returns `isError: true` and no image (often `code: "plugin_run_failed"` with a readable `error` and `hints[]`). For `qwen-image-2.1-matting`, the result is an RGBA PNG with real transparency; say so in your reply (do not claim transparency for other plugins).

**Outpaint caveat:** `qwen-image-2.1-outpaint` expects an input image that already includes the gray outpaint area (the Web UI composes that canvas around the original). `moguya_edit_image` accepts no width/height target and does not compose that canvas for you, so the plugin is not a "just give it a prompt" operation over MCP. Prefer `qwen-image-2.1-prompt-edit` for whole-image edits, or prepare a padded/gray-canvas image first and verify the plugin contract if the user explicitly wants outpaint.

### Web UI and app links

#### `moguya_start_web` — `{ port?: integer }`

Ensures the local Moguya Web UI is running: reuses an instance on the same data dir or starts one on `127.0.0.1` (default 4173; `port: 0` picks a free port; range 0–65535). Does **not** open a browser. Returns `url`, `port`, `started` (started by this call), `alreadyRunning`, and `webRunning`. A Web UI started by this call is owned by the gateway process and closes when that process exits — in DSH stdio it is tied to the current MCP child. For a UI that should outlive the agent gateway, start `pnpm start:web` separately. Use `moguya_start_web` when the user only needs a URL.

#### `moguya_open_app` — `{ projectId?: string, open?: boolean }`

Ensures the Web UI is running and returns the URL — a project deep link (`#/image-editor?project=<id>`) when `projectId` is given, otherwise the project list. `open: false` (default) only returns the link. `open: true` requests the system default browser, taking foreground focus — pass it **only when the user explicitly asked to open the app**. On stdio this is the only browser-opening path; it starts the Web UI if needed. Returns `url`, `opened`, `webStarted`, optional `projectId`/`projectName`, and `openError` when the browser could not be launched. **`ok: true` does not guarantee the browser opened**: check `opened`; if it is false, give the user the `url` and mention `openError`. Never claim a browser was opened unless `opened: true`.

## Recipes

### A. Orient before any work

```json
mcp__moguya__moguya_status {}
mcp__moguya__moguya_hardware {}
mcp__moguya__moguya_list_plugins {}
```

Report the hardware fit, which plugins are installed/enabled, and what the requested job still needs. Do not start a multi-GB download from this step.

### B. Generate a 16:9 image

1. Confirm `qwen-image-2.1-text-to-image` is installed/enabled and fits, and that ComfyUI is reachable (the plugin's status / `moguya_status`). If it is missing, follow the install flow first — with user consent.
2. Call:

```json
mcp__moguya__moguya_create_image {
  "prompt": "A snow-covered mountain at sunrise, soft mist over a lake, photorealistic",
  "aspectRatio": "16:9",
  "resolution": "1K",
  "projectName": "Snow mountain sunrise",
  "seed": 42
}
```

3. Read the returned `projectId` and `openUrl` and describe the result. If the call errors, report the error text and what it implies (not installed / ComfyUI not running / GPU / timeout). A generation can take minutes — do not re-issue it speculatively.

### C. Remove a watermark from an existing project layer

1. `moguya_get_project { "projectId": "img_…" }` → choose the image layer `objectId` (omit it to use the topmost image layer).
2. If you have a precise region, create an opaque PNG mask: black background, white filled strokes over the watermark only (same aspect as the source). Save it and pass its absolute path as `maskPath`. Otherwise omit the mask and rely on a precise prompt.
3. Call (non-destructive):

```json
mcp__moguya__moguya_edit_image {
  "pluginId": "qwen-image-2.1-remove-object",
  "projectId": "img_…",
  "objectId": "obj_…",
  "prompt": "Remove the watermark at the bottom right and reconstruct the background naturally.",
  "maskPath": "D:/work/masks/watermark-mask.png",
  "mode": "new-layer"
}
```

Use `mode: "replace"` only if the user asked to overwrite that layer. With a mask, the host draws a red outline over the white region and appends "keep everything outside the red outline unchanged" instructions automatically; keep the prompt specific to the target object (broad lists can erase other text/logos). On this 8 GB machine the Qwen plugin reports `insufficient`; if it is not installed, explain and get consent before installing (the models are ~16.6 GiB). If a mask-required plugin is chosen instead, a missing mask is an error.

### D. One-off edit of a local file (restore a photo)

```json
mcp__moguya__moguya_edit_image {
  "pluginId": "realrestorer",
  "imagePath": "D:/photos/old.jpg",
  "prompt": "Please remove the reflection from the image.",
  "projectName": "Photo de-reflection",
  "includeImage": true
}
```

Standalone input → saved as a new project by default (`saveProject: false` only returns the image). RealRestorer needs 24 GB minimum VRAM (40 GB recommended); on this 8 GB machine it is `insufficient`. If it is not installed, do not download its ~38.9 GiB without explicit consent; the user may still ask to use an existing installation, but expect failure/slowness on unsupported hardware. Its default `options.timeoutMs` is 1,800,000 (30 min); DSH's outer 1,900,000 ms limit still applies.

### D2. Cut out a subject to a transparent PNG (Qwen-Image 2.1 native RGBA)

Auto (no mask — recommended first try):

```json
mcp__moguya__moguya_edit_image {
  "pluginId": "qwen-image-2.1-matting",
  "imagePath": "D:/photos/product.jpg",
  "projectName": "Product cutout",
  "includeImage": true
}
```

Paint-guided (white = the subject to KEEP, not to remove): create a black PNG the same aspect as the source, paint white over the **whole subject**, save it, then:

```json
mcp__moguya__moguya_edit_image {
  "pluginId": "qwen-image-2.1-matting",
  "imagePath": "D:/photos/group.jpg",
  "maskPath": "D:/work/masks/subject.png",
  "prompt": "Remove the background, and output a PNG image",
  "projectName": "Group cutout",
  "mode": "new-layer"
}
```

The host turns the painted subject into a red outline and appends "keep only the subject outlined in red…" instructions; the mask itself is not uploaded. The model outputs a real RGBA PNG (native alpha from Qwen-Image 2.1's 4-channel VAE). No extra segmentation model is needed. Default prompt is `Remove the background, and output a PNG image`, 25 steps, `timeoutMs` 1,200,000 (20 min); VRAM min 12 GB / recommended 16 GB (8 GB is `insufficient`). Requires a recent ComfyUI with `SaveImageAdvanced`; it shares the other Qwen plugins' 3 base models and only adds its workflow (4 install items total). Do not promise perfect hair/translucent edges — this is generative matting.

### E. Import an image and inspect it

```json
mcp__moguya__moguya_import_image { "imagePath": "D:/photos/input.png", "projectName": "Input for retouch" }
mcp__moguya__moguya_get_project { "projectId": "<returned projectId>", "includeImage": false }
```

`moguya_import_image` returns a new `projectId`; pass `projectId` instead of `projectName` to append the image as a top layer of an existing project. Read the returned IDs instead of guessing the project ID format (projects are `img_…`).

### F. Install a plugin's models with consent

1. `moguya_get_plugin { "pluginId": "sd15-inpainting" }` → read install items/sizes, license notes, hardware fit. On this machine SD 1.5 (`fp16`, 4 GB min) is the only built-in with a matching fit.
2. Tell the user: total download size (~3.97 GiB for SD 1.5; Qwen ~16.6 GiB; FLUX ~27.3 GiB; RealRestorer ~38.9 GiB), target (the ComfyUI install dir, e.g. `models/…`, `custom_nodes/…`, `user/default/workflows/moguya/`), licenses, and VRAM requirement. Ask for explicit approval.
3. `moguya_install_plugin { "pluginId": "sd15-inpainting" }`.
   - If the result is `isError` with `code: "hardware_mismatch"`: stop, explain the VRAM gap, and only after the user explicitly agrees to proceed, call again with `"acknowledgeHardwareWarning": true`.
   - Other errors (no install dir configured, invalid plan, missing missing-file metadata) need fixing configuration first — do not ack and retry blindly.
4. Poll `moguya_plugin_install_status { "pluginId": "sd15-inpainting" }` until the job is done or error; report actual progress/errors. Installation does not restart ComfyUI — restart it if new models/custom nodes need loading.
5. Verify with `moguya_list_plugins` / `moguya_get_plugin` before telling the user it is ready to use.

### G. Author a plugin, then test it

Short form; full detail in `references/plugin-authoring.md`.

1. Read `plugins/README.md` and an existing plugin.
2. `moguya_plugin_scaffold { "id": "my-plugin", "name": "My plugin", "description": "…", "tags": ["…"], "hardware": { "quantization": "fp16", "minVramGb": 8, "recommendedVramGb": 12 } }`.
3. `moguya_plugin_write_file` for `workflows/<id>.api.json`, `index.mjs`, `plugin.json`, `README.md`; it validates after each write. A post-write validation failure is `isError: true` with `written: true` — the file is saved, so fix and rewrite it. Fix until writes validate.
4. `moguya_plugin_validate { "pluginId": "my-plugin" }` → all checks pass.
5. If the plugin declares install items: read the plan, explain size/license/VRAM and get consent; `moguya_install_plugin`; poll status.
6. Confirm enabled/ready in `moguya_list_plugins`, then run `moguya_edit_image` with a real image and report the actual result. The scaffold's passthrough workflow only proves plumbing; it is not a real image model.

### H. Open Moguya for the user

```json
mcp__moguya__moguya_open_app { "projectId": "img_…", "open": true }
```

Use `open: true` only when the user asked to open the UI; otherwise call `moguya_start_web` / `moguya_open_app` with `open: false` and return the URL. Check `opened: true` before claiming a browser opened — `ok: true` only means the URL was produced; when `opened` is false, give the user the URL and report `openError`.

## Failure handling by symptom

| Symptom / message area | What it usually means | What to do |
| --- | --- | --- |
| `code: "hardware_mismatch"` | GPU VRAM is below the plugin's minimum and `acknowledgeHardwareWarning` was not true. | Explain the mismatch with the returned hardware detail; only after the user explicitly agrees, retry with `acknowledgeHardwareWarning: true`. Otherwise suggest a fitting plugin (e.g. SD 1.5 on 8 GB) or stop. |
| Plugin not found / disabled / not installed | The `pluginId` is wrong or the plugin is not ready. | `moguya_list_plugins` / `moguya_get_plugin`; install (with consent) or enable; re-check. |
| `install_status` returns `ok:true` with `checkOk:false` | The status query succeeded, but the install check could not run (commonly no ComfyUI install directory configured, or an invalid install plan). | Report `error` / `installStatus.error`; fix configuration or the plugin manifest, then poll again. This is neither "installed" nor an MCP transport failure. |
| ComfyUI errors / connection refused | Local ComfyUI is not running or not configured. | Ask the user to start ComfyUI (default `http://127.0.0.1:8188`), check settings in the Web UI; a custom node/model install may need a ComfyUI restart. |
| Error says the selected plugin requires a mask | `sd15-inpainting` / `flux1-fill-dev` need a mask. | Create a black-background, white-stroke PNG mask covering the target; pass `maskPath` or `maskDataUrl`. |
| Invalid image / unsupported format / too large | Input is not PNG/JPEG/WebP/GIF, unreadable, or exceeds 40 MB (images) / 20 MB (masks). | Use a supported local file or data URL; downscale/compress if needed. |
| Timeout / `plugin_run_failed` mentioning 超时 | Generation exceeded the tool timeout (default 30 min for local ComfyUI; DSH's outer client timeout is 1900 s). | Do not blindly retry. Check `moguya_status` / plugin install state and ComfyUI; `options.timeoutMs` can be increased only up to DSH's 1900 s cap; simplify the job or tell the user it timed out. |
| Missing `mcp__moguya__*` tools | Tools are only discovered in sessions started after the MCP row is active; the stdio gateway may have failed to start. | New session; check the bundle/row; test `pnpm moguya:mcp:stdio`; see the main skill's troubleshooting. |
| `参数校验失败（<tool>）` | Arguments violate the tool schema (unknown field, wrong type, missing required). | Fix the arguments from this reference; do not retry identically. |

Errors from this gateway are generally written in Chinese (for example hardware warnings); relay their meaning accurately to the user rather than translating away specifics like sizes and VRAM numbers.

### Common machine-readable codes

`code` appears in `structuredContent` on `isError` results when available; bad arguments arrive as a JSON-RPC `invalid_params` error whose `data.code` is `invalid_params`. Do not match codes you have not observed — read the text too.

- Hardware / install: `hardware_mismatch` (with `acknowledgeRequired`), `cannot_install`, `install_check_failed` (from `moguya_install_plugin`; `moguya_plugin_install_status` reports a failed check as `ok:true` + `checkOk:false` instead), `install_failed`.
- Plugin lookup / run: `plugin_not_found`, `plugin_invalid`, `provider_not_configured`, `plugin_run_failed` (with `hints`), `invalid_plugin_result`, `settings_read_failed`.
- Project / image: `project_not_found`, `object_not_found`, `object_not_image`, `no_image_layer`, `target_image_missing`, `target_image_invalid`, `invalid_image`, `invalid_mask`, `missing_image`, `project_save_failed`, `projects_read_failed`.
- Authoring: `plugin_exists`, `invalid_workflow`, `invalid_json`, `invalid_params`, `invalid_plugin_id`, `invalid_path`, `path_escape`, `extension_not_allowed`, `content_too_large`, `symlink_not_allowed`, `write_failed`, `scaffold_failed`.
- UI: `web_start_failed`, `invalid_port`.
