# Authoring a Moguya image plugin

This reference accompanies the `moguya` skill. It summarizes the contract and the tool sequence; the **authoritative contract** is `plugins/README.md` in the Moguya checkout (on this machine: `D:/DEV/moguya/plugins/README.md`). Read it with the file-read tool, plus at least one built-in plugin's files, before writing a plugin.

## 1. Read first

Read, in this order:

1. `plugins/README.md` — manifest fields, plugin types, mask rules, workflow placeholders, install plan, `execute(ctx)` contract.
2. One or two existing plugins, for example:
   - `plugins/qwen-image-2.1-prompt-edit/plugin.json`, `index.mjs`, `workflows/qwen-image-2.1-prompt-edit.api.json` (prompt-only edit, no mask);
   - `plugins/sd15-inpainting/` (mask-required inpainting with `{{mask_name}}`);
   - `plugins/qwen-image-2.1-remove-object/` (`maskOutline` + optional mask + LoRA);
   - `plugins/realrestorer/` (`install.customNodes`, prompt presets).

Do not invent fields, model URLs, sizes or hashes. If the user supplies a workflow, inspect it; if it relies on custom nodes, the install plan must deliver those node files.

## 2. What a plugin is

```text
plugins/<id>/
  plugin.json                  # manifest: discovery, UI, defaults, hardware, install plan
  index.mjs                    # entry exporting execute(ctx)
  workflows/<id>.api.json      # ComfyUI API-format workflow (for local-comfyui)
  README.md                    # optional human notes (scaffold writes one)
```

- `<id>` must match `^[a-z0-9][a-z0-9.-]{0,63}$` and equal the directory name. Never overwrite or delete a built-in plugin directory.
- `type` is fixed to `llm`, `comfyui`, or `local-comfyui`; `providers` must be `["llm"]` or `["comfyui"]` matching the type. Built-ins are `local-comfyui` with `providers: ["comfyui"]`.
- A plugin is a **specific model/workflow tool**, not a generic feature name. Set `capability`, `capabilityLabel`, `tags`, `keywords` and `defaults` accordingly.
- `engines` must be compatible with the running app; built-ins use `{"app":">=0.1.0 <0.3.0","pluginApi":1}` (host 0.2.x). Keep the engine fields emitted by the scaffold unless you have verified another range.
- `hardware` declares the quantization/precision and VRAM requirement. Use it honestly; do not declare a lower requirement just to avoid the acknowledgement gate.
  ```json
  "hardware": {
    "quantization": "int8",
    "label": "INT8 (model + text encoder)",
    "minVramGb": 12,
    "recommendedVramGb": 16,
    "notes": "Why this quantization and requirement."
  }
  ```
  `quantization` values: `int8`, `bf16`, `fp16`, `fp8`, `mixed`, `unknown`. Fit is computed as `recommended` (>= recommended), `tight` (>= min, < recommended), `insufficient` (< min), or `unknown` (no spec / no VRAM reading).
- `ui`: choose entry points (`imageLayerTool`, `projectEntry`, `generation` for text-to-image, `outpaint` for canvas outpaint, `hideAdvancedParams`, `promptPresets`, ...). Copy the pattern from a comparable built-in.
- `source` and `install.notes` must state the real license/usage limits (FLUX and RealRestorer are non-commercial/research-only).

### Mask contracts

- Mask files are opaque PNGs with **black background, white strokes**; white is the region to edit/remove. The host converts/validates them.
- Plain masked inpainting (SD 1.5, FLUX): `"maskRequiredFor": ["comfyui"]`, no `maskOutline`; the workflow loads `{{mask_name}}` (plus `{{image_name}}`). The host uploads both.
- Qwen remove-object: `"maskRequiredFor": []` plus `maskOutline`; the host draws a red outline around the white mask on `ctx.image` and clears `ctx.mask`; **do not** put `{{mask_name}}` in that workflow. Prompt suffix/preserve text comes from `maskOutline`.
- Prompt-only edits, outpaint, RealRestorer: `"maskRequiredFor": []`, no mask placeholders; do not forward `ctx.mask`.

### Workflow placeholders

The host resolves `{{image_name}}`, `{{mask_name}}`, `{{prompt}}`, `{{negative_prompt}}`, `{{checkpoint}}` (only when the workflow contains it), `{{seed}}`, `{{steps}}`, `{{cfg}}`, `{{denoise}}`, `{{filename_prefix}}`, `{{width}}`, `{{height}}`. Unknown placeholders are errors; `{{mask_name}}` without a mask is refused. A string that is exactly one placeholder keeps its numeric type.

### `execute(ctx)`

`index.mjs` exports `execute(ctx)` (and usually `export const id = '<id>'`). `ctx` provides `pluginId`, `defaults`, `workflowTemplate`, `image`, `mask`, `prompt`, `negativePrompt`, `options`, and the selected `provider` (`{kind, type, id, displayName, runWorkflow, ...}`).

- Validate `provider`/prompt, then call `provider.runWorkflow({...})`; return `{ image: '<data:image/...>' }` (the host converts to PNG and applies `preserveSize`).
- **Never** import `node:fs`, `node:child_process`, or call `fetch` from plugin code; only the injected provider is available. Do not embed weights or run local inference in the plugin.
- Foreground/background plugins use the same contract; text-to-image passes `targetWidth`/`targetHeight` to `provider.runWorkflow`.

### Install plan (`local-comfyui`)

Only declare what is real and downloadable:

- `install.models[]`: `{ id, name, required, path, url, sizeBytes, sha256, kind?, note?, location? }` — `path` relative to the ComfyUI install dir, no absolute paths or `..`; `sizeBytes`/`sha256` must be accurate for the actual file.
- `install.customNodes[]`: `{ id, name, required, repo, commit, target, note, files: [{ id, name, path, url, sizeBytes, sha256 }] }`; target under `custom_nodes/` inside the install dir.
- `install.workflow`: `{ id, name, source, target, note }` — `source` is a file inside the plugin directory, `target` under `user/default/workflows/moguya/`.
- `install.notes[]`, `install.methods[]`: license/VRAM/ComfyUI-version/restart notes and installation guidance.
- Adding custom nodes or models usually requires restarting ComfyUI before a run succeeds.
- The scaffold always declares `install.workflow`, so even the passthrough skeleton is considered "not installed" until that workflow is copied (via `moguya_install_plugin`) or you deliberately adjust its install plan. It still needs ComfyUI running, and any models its workflow loads must be present.

## 3. Tool sequence

1. **Scaffold** — `mcp__moguya__moguya_plugin_scaffold` (raw name `moguya_plugin_scaffold`):
   - Required: `id`, `name`, `description`.
   - Optional: `tags` (string array), `capability` (default `custom`), `capabilityLabel`, `order` (1–9999), `hardware` object, `workflow` (API workflow object or JSON string replacing the default passthrough), `prompt` (default prompt).
   - Creates `plugins/<id>/` with `plugin.json` (including `install.workflow` and `hardware`), `index.mjs`, `workflows/<id>.api.json` and `README.md`; refuses an existing directory, so built-ins cannot be overwritten. It validates automatically after scaffolding.
   - Check the result before continuing; report the created files. Because `install.workflow` is declared, the skeleton needs the workflow installed before it can run (or you must edit the install plan).
2. **Write files** — `moguya_plugin_write_file`:
   - `{ pluginId, path, content }`; `path` is relative to `plugins/<id>/`; content ≤ 5 MB.
   - Allowed extensions: `.json`, `.mjs`, `.js`, `.cjs`, `.md`, `.txt`, `.yaml`, `.yml`, `.svg`. `..`, absolute paths, `node_modules` and symlink escapes are rejected; JSON is parsed before writing. Files can be overwritten to iterate.
   - Typical writes: `plugin.json`, `index.mjs`, `workflows/<id>.api.json`, `README.md`.
   - Each write auto-validates the plugin. If validation fails, the call returns `isError: true`; consult `structuredContent.written` to see whether the file was written, then fix the content and write again.
3. **Validate** — `moguya_plugin_validate` `{ pluginId }`:
   - Confirms the plugin is discoverable by `listPlugins`; checks `plugin.json`, the entry file, workflow JSON parsing, node structure, placeholders, version compatibility and `hardwareFit`, returning warnings as well.
   - Fix every error and re-run. Validation does not prove that a model runs or that ComfyUI accepts the workflow.
4. **Install (the scaffold always declares at least `install.workflow`, and real plugins usually declare models/custom nodes)** — see the main skill's "Installing plugin models":
   - `moguya_get_plugin` / `moguya_install_plugin { pluginId }` to run the check; explain size/license/VRAM and get explicit user consent.
   - Insufficient VRAM → the call returns `hardware_mismatch`; only retry with `acknowledgeHardwareWarning: true` after consent.
   - Poll `moguya_plugin_install_status { pluginId }`. For a pure passthrough scaffold this is a local workflow copy, not a multi-GB download; still check the result before running.
5. **Run it** — `moguya_edit_image { pluginId, imagePath | projectId, prompt, ... }` (or `moguya_create_image` for a `ui.generation` text-to-image plugin). Use `moguya_list_plugins` first to confirm the plugin is enabled/ready; enable it in Moguya's plugin settings if it is disabled.
   - A successful result contains the new project/layer IDs and image content; verify the actual output before claiming the plugin works.
6. **Report** — created/updated plugin files, validation result, hardware fit, install status, and the test result (including errors). Never claim success without a successful tool result.

## 4. Example: prompt-only edit plugin

```text
moguya_plugin_scaffold({
  id: "my-prompt-edit",
  name: "My prompt edit",
  description: "Natural-language image edits with a custom ComfyUI workflow.",
  tags: ["提示词修图", "图像编辑"],
  hardware: { quantization: "fp16", minVramGb: 8, recommendedVramGb: 12 }
})
→ writes plugins/my-prompt-edit/{plugin.json,index.mjs,workflows/my-prompt-edit.api.json,README.md}

moguya_plugin_write_file({ pluginId: "my-prompt-edit", path: "workflows/my-prompt-edit.api.json", content: "<API-format workflow JSON>" })
moguya_plugin_write_file({ pluginId: "my-prompt-edit", path: "index.mjs", content: "<execute(ctx) using provider.runWorkflow>" })
moguya_plugin_write_file({ pluginId: "my-prompt-edit", path: "plugin.json", content: "<manifest: type local-comfyui, providers [comfyui], maskRequiredFor [], defaults, ui, hardware, install if models are needed>" })

moguya_plugin_validate({ pluginId: "my-prompt-edit" })
moguya_edit_image({ pluginId: "my-prompt-edit", imagePath: "D:/photos/input.png", prompt: "Make the sky warmer.", mode: "new-project", projectName: "Warm sky" })
```

For a masked inpaint plugin, model `plugin.json` and `index.mjs` on `plugins/sd15-inpainting/` (it requires `maskRequiredFor: ["comfyui"]`), and keep `{{image_name}}` + `{{mask_name}}` in the workflow. For an optional-mask object remover, model it on `plugins/qwen-image-2.1-remove-object/` (`maskOutline`).

## 5. Limits and safety

- Plugin code is loaded as local Node ESM with the app's permissions. The write allowlist only confines where `moguya_plugin_write_file` writes; it is **not** a runtime sandbox. Review generated code before running it and only install plugins from sources the user trusts.
- Do not fabricate model metadata. If you cannot verify `sizeBytes`/`sha256`, do not add the model to the install plan; ask the user or use the official repository metadata.
- Do not bypass hardware checks, download models without consent, or hide license restrictions (FLUX.1 Fill Dev and RealRestorer are non-commercial/research-only).
- A scaffolded passthrough workflow proves discovery/run plumbing only; it is not a useful image model. A real plugin needs a working workflow and, when required, real model/node assets.
- If validation fails or ComfyUI rejects the workflow, report the exact error and fix the manifest/workflow; do not claim the plugin works because it appears in the list.
