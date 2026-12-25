/**
 * MCP 工具契约（名称 / 描述 / JSON Schema）。
 *
 * 这是工具名的唯一来源：mcpCore 的 tools/list、agent/moguya-agent.json 的发现清单、
 * DSH bundle 的 `mcp__moguya__<name>` 都以这里的 name 为准，不要随意改名。
 *
 * 所有 inputSchema 都是自包含的 JSON Schema（type:object + properties + required + additionalProperties:false），
 * 便于模型/客户端校验；网关里还会再做一次严格校验与业务校验。
 */

const boolean = (description) => ({ type: 'boolean', description });
const string = (description) => ({ type: 'string', description });
const integer = (description) => ({ type: 'integer', description });
const number = (description) => ({ type: 'number', description });

const emptyObjectSchema = Object.freeze({
  type: 'object',
  properties: {},
  additionalProperties: false,
});

export const TOOLS = Object.freeze([
  {
    name: 'moguya_status',
    description:
      '查看蘑菇鸭总体状态：版本、仓库/数据/插件目录、MCP 与 Web 地址、显卡摘要、插件与项目数量、下一步建议。开始任何蘑菇鸭任务时先调用；不会启动服务。',
    inputSchema: emptyObjectSchema,
  },
  {
    name: 'moguya_hardware',
    description:
      '检测本机显卡/显存，并列出每个插件的量化适配判定（recommended / tight / insufficient / unknown）。安装或运行本地插件前先调用；refresh=true 强制重新探测（默认使用约 60 秒缓存）。',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { ...boolean('true 时忽略缓存重新探测显卡；默认 false'), default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_list_plugins',
    description:
      '列出蘑菇鸭已发现的图像插件：id、名称、标签、类型、启用状态、是否已安装、量化/显存需求、显卡适配、安装缺失摘要与简短描述。先用它选择 pluginId。',
    inputSchema: emptyObjectSchema,
  },
  {
    name: 'moguya_get_plugin',
    description:
      '查看单个插件的完整元数据：描述、默认参数、UI 能力、hardware/hardwareFit、安装状态、工作流节点数与类名、模型/自定义节点/方法/注意事项摘要。includeWorkflow=true 才返回原始工作流 JSON（可能较大）。',
    inputSchema: {
      type: 'object',
      properties: {
        pluginId: { ...string('插件 id，例如 qwen-image-2.1-remove-object'), minLength: 1 },
        includeWorkflow: {
          ...boolean('true 时在 structuredContent.workflowRaw 返回原始 ComfyUI API 工作流（默认 false，仅返回摘要）'),
          default: false,
        },
      },
      required: ['pluginId'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_install_plugin',
    description:
      '安装本地 ComfyUI 插件缺失的模型/工作流/自定义节点并启动后台任务。会下载数 GB～数十 GB 文件：必须先调用 moguya_hardware 检查适配、向用户说明下载体积与位置并取得明确同意后才能调用；显存不足（insufficient）时还需再次向用户确认后传 acknowledgeHardwareWarning:true。未确认时会返回 isError + code:"hardware_mismatch"。用 moguya_plugin_install_status 轮询进度。',
    inputSchema: {
      type: 'object',
      properties: {
        pluginId: { ...string('要安装的插件 id'), minLength: 1 },
        acknowledgeHardwareWarning: {
          ...boolean('仅在已向用户说明“本机显存低于插件最低要求”且用户明确同意后传 true；其他情况不要传或传 false'),
          default: false,
        },
      },
      required: ['pluginId'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_plugin_install_status',
    description:
      '查看插件的安装状态（缺失模型/自定义节点/工作流、缺失字节数、安装目录）以及当前/最近一次安装任务的进度与错误。安装后轮询直到 state=done 或 error。',
    inputSchema: {
      type: 'object',
      properties: {
        pluginId: { ...string('插件 id'), minLength: 1 },
      },
      required: ['pluginId'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_plugin_scaffold',
    description:
      '在 plugins/<id>/ 创建新的 local-comfyui 插件骨架：plugin.json（含 install.workflow、显存声明）、index.mjs（调用 provider.runWorkflow）、工作流（默认 LoadImage→SaveImage 透传，可传自定义 ComfyUI API 工作流）与 README，并自动校验。id 必须匹配 ^[a-z0-9][a-z0-9.-]{0,63}$ 且目录不存在；不会覆盖已有插件。骨架含 install.workflow：运行前需先安装工作流（或按 README 调整 install）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { ...string('新插件目录名/id：小写字母/数字/点/连字符，1–64 位，如 my-restorer'), minLength: 1 },
        name: { ...string('展示名称，如 “我的修复插件”'), minLength: 1 },
        description: { ...string('插件用途说明（中文/英文均可）'), minLength: 1 },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '额外标签（capabilityLabel 会自动包含，无需重复）',
        },
        capability: { ...string("能力标识，如 image_edit / remove_watermark / draw；默认 'custom'") },
        capabilityLabel: { ...string('能力展示名（也用于标签），默认取 capability 或 name') },
        order: { ...integer('列表排序权重（越小越靠前）；省略时自动取现有最大 order + 1'), minimum: 1, maximum: 9999 },
        hardware: {
          type: 'object',
          description: '可选：写入 plugin.json 的 hardware（量化/精度与最低/推荐显存），用于安装前显存匹配',
          properties: {
            quantization: { ...string('量化/精度标识，如 int8、fp16、bf16、fp8、mixed、unknown') },
            label: { ...string('展示用名称，如 “INT8（扩散模型 + 文本编码器）”）') },
            minVramGb: { ...number('可运行的最低总显存（GB）'), minimum: 0 },
            recommendedVramGb: { ...number('推荐的显存（GB）'), minimum: 0 },
            notes: { ...string('显存/量化说明') },
          },
          additionalProperties: false,
        },
        workflow: {
          description:
            '可选：ComfyUI API 格式工作流（对象，或 JSON 字符串）。省略时写入 LoadImage→SaveImage 透传骨架。可使用 {{image_name}} {{mask_name}} {{prompt}} {{negative_prompt}} {{width}} {{height}} {{seed}} {{steps}} {{cfg}} {{denoise}} {{checkpoint}} {{filename_prefix}} 占位符。',
          anyOf: [{ type: 'object' }, { type: 'string' }],
        },
        prompt: { ...string('默认提示词（defaults.prompt），省略时用骨架默认值') },
      },
      required: ['id', 'name', 'description'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_plugin_write_file',
    description:
      '在已有插件目录 plugins/<pluginId>/ 内写入或覆盖文件（用于替换真实工作流、修改 index.mjs、plugin.json、README）。仅允许相对路径与扩展名 .json/.mjs/.js/.cjs/.md/.txt/.yaml/.yml/.svg；拒绝绝对路径、..、node_modules、符号链接越界；JSON 先解析校验再写；写后自动校验插件，校验失败返回 isError（文件已写入或未写入见 structuredContent.written）。不提供删除/执行/远程抓取。',
    inputSchema: {
      type: 'object',
      properties: {
        pluginId: { ...string('已存在的插件 id'), minLength: 1 },
        path: { ...string('相对插件目录的路径，如 workflows/<id>.api.json、index.mjs、plugin.json'), minLength: 1 },
        content: { ...string('完整 UTF-8 文件内容（≤ 5MB）；JSON 会先解析校验'), minLength: 0 },
      },
      required: ['pluginId', 'path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_plugin_validate',
    description:
      '校验 plugins/<pluginId>/ 是否可被 listPlugins 发现：plugin.json / 入口文件 / 工作流 JSON 解析、节点结构、占位符、版本兼容与硬件适配，并返回警告；不要求已安装模型或工作流。用于脚手架/写文件后的自检。',
    inputSchema: {
      type: 'object',
      properties: {
        pluginId: { ...string('要校验的插件 id'), minLength: 1 },
      },
      required: ['pluginId'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_list_projects',
    description:
      '列出蘑菇鸭图片项目：id、名称、画布宽高、文档字节数、创建/更新时间、封面与打开链接（Web 已知地址）。按更新时间倒序；不读取大图内容。',
    inputSchema: emptyObjectSchema,
  },
  {
    name: 'moguya_get_project',
    description:
      '读取项目的文档摘要与图层列表（id、类型、位置/尺寸、src 类型）；includeImage=true 时额外返回选中/最上层图片图层的 MCP image 内容块。objectId 可指定图层。只读，不修改项目。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { ...string('项目 id（形如 img_...）'), minLength: 1 },
        includeImage: {
          ...boolean('true 时返回选中/最上层图片图层的图像内容（默认 false，仅摘要）'),
          default: false,
        },
        objectId: { ...string('可选：指定图片图层 id；省略时取最上层（对象数组最后一个）图片图层') },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_import_image',
    description:
      '把本地图片（imagePath，必须绝对路径）或 base64/data URL 图片导入蘑菇鸭（PNG/JPEG/WebP/GIF，≤40MB，不接受远程 URL）。传 projectId 时追加为新图片图层（置顶、位于原点，画布按需扩展）；否则新建项目（画布=图片尺寸、透明背景）并生成封面。每次调用必须且只能提供 imagePath / imageDataUrl / imageBase64 之一。',
    inputSchema: {
      type: 'object',
      properties: {
        imagePath: { ...string('本机已存在的图片绝对路径（PNG/JPEG/WebP/GIF，≤40MB）') },
        imageDataUrl: { ...string('图片 data URL：data:image/png;base64,...') },
        imageBase64: { ...string('纯 base64 图片数据（不含 data: 前缀）；mimeType 可省略，由 sharp 识别') },
        mimeType: { ...string('imageBase64 的 MIME（image/png、image/jpeg、image/webp、image/gif）；省略时自动识别') },
        projectName: { ...string('新建项目时的名称（默认“导入图片”）') },
        projectId: { ...string('可选：追加到已有项目；省略时新建项目') },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_create_image',
    description:
      '文生图：默认使用 qwen-image-2.1-text-to-image 插件生成新图并保存为新项目，返回图片内容块与 projectId/openUrl。插件必须已安装、本地 ComfyUI 已启动并配置好；多 GB 模型下载须先征得用户同意（moguya_install_plugin）。尺寸：resolution=1K/2K/3K 表示长边 1024/2048/3072，配合 aspectRatio；也可显式传 width/height（按 32 对齐）。生成可能耗时数分钟。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { ...string('画面描述（提示词）；必填且非空'), minLength: 1 },
        pluginId: { ...string('文生图插件 id；默认 qwen-image-2.1-text-to-image') },
        width: { ...integer('显式输出宽度（像素，32–8192，按 32 对齐）；与 height 一起给出时优先于 resolution/aspectRatio'), minimum: 32, maximum: 8192 },
        height: { ...integer('显式输出高度（像素，32–8192，按 32 对齐）；只给一个时按比例推导另一个'), minimum: 32, maximum: 8192 },
        aspectRatio: {
          type: 'string',
          enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
          description: '输出宽高比（默认 1:1）；长边由 resolution 决定',
          default: '1:1',
        },
        resolution: {
          type: 'string',
          enum: ['1K', '2K', '3K'],
          description: '长边档位：1K=1024、2K=2048、3K=3072（默认 1K）',
          default: '1K',
        },
        projectName: { ...string('保存的新项目名称；默认由提示词生成') },
        seed: { ...integer('随机种子（0–4294967295）；省略时由 ComfyUI 随机'), minimum: 0, maximum: 4294967295 },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_edit_image',
    description:
      '用蘑菇鸭插件编辑图片并保存：可编辑项目图层（projectId + 可选 objectId，mode 默认 replace；也支持 new-layer/new-project），或编辑本地/内联图片（imagePath/imageDataUrl/imageBase64，默认保存为新项目，saveProject:false 则只返回结果）。先调用 moguya_list_plugins；本地 ComfyUI 插件须已安装、本地 ComfyUI 已启动并配置好。遮罩为黑底白笔触 PNG（白色=需要处理），可传 maskPath/maskDataUrl；部分插件必须提供遮罩。默认返回结果图片内容块（includeImage:false 可关闭）。生成可能耗时数分钟。',
    inputSchema: {
      type: 'object',
      properties: {
        pluginId: { ...string('要运行的图像插件 id'), minLength: 1 },
        prompt: { ...string('编辑/生成提示词；省略时使用插件或配置的默认提示词') },
        negativePrompt: { ...string('可选：负面提示词') },
        projectId: { ...string('目标项目 id；与图片输入三选一（不能同时给 projectId 和 imagePath/imageDataUrl/imageBase64）') },
        objectId: { ...string('可选：指定要编辑的图片图层 id；省略时用最上层图片图层') },
        imagePath: { ...string('独立图片输入：本机绝对路径（PNG/JPEG/WebP/GIF，≤40MB）') },
        imageDataUrl: { ...string('独立图片输入：data URL') },
        imageBase64: { ...string('独立图片输入：纯 base64（mimeType 可省略）') },
        mimeType: { ...string('imageBase64 的 MIME；省略时自动识别') },
        maskPath: { ...string('可选：黑底白笔触遮罩的本地绝对路径（PNG/JPEG/WebP/GIF，≤20MB）') },
        maskDataUrl: { ...string('可选：黑底白笔触遮罩的 data URL（PNG/JPEG/WebP/GIF，≤20MB）') },
        mode: {
          type: 'string',
          enum: ['replace', 'new-layer', 'new-project'],
          description: '项目目标的保存方式：replace=替换目标图层（默认）；new-layer=保留原图层并追加结果图层；new-project=把结果保存为新项目。独立图片输入始终按 new-project 处理（saveProject:false 时不保存）。',
        },
        projectName: { ...string('新项目名称；或对现有项目重命名（mode=replace/new-layer 时可选）') },
        saveProject: {
          ...boolean('仅独立图片输入有效：true（默认）保存为新项目；false 只返回图片不落盘'),
          default: true,
        },
        options: {
          type: 'object',
          description: '可选：覆盖插件默认参数。默认 preserveSize=true；本地 ComfyUI 默认 timeoutMs=1800000（30 分钟）',
          properties: {
            steps: { ...integer('采样步数'), minimum: 1, maximum: 200 },
            cfg: { ...number('CFG/引导强度'), minimum: 0, maximum: 50 },
            denoise: { ...number('重绘强度（0–1）'), minimum: 0, maximum: 1 },
            seed: { ...integer('随机种子（0–4294967295）'), minimum: 0, maximum: 4294967295 },
            preserveSize: { ...boolean('是否把结果缩回输入图尺寸（默认 true）'), default: true },
            timeoutMs: { ...integer('本次运行超时（毫秒）；本地 ComfyUI 默认 1800000'), minimum: 1000, maximum: 3600000 },
          },
          additionalProperties: false,
        },
        includeImage: {
          ...boolean('true（默认）时在结果中返回 MCP image 内容块；false 仅返回文本/结构化结果'),
          default: true,
        },
      },
      required: ['pluginId'],
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_start_web',
    description:
      '确保蘑菇鸭本地 Web UI 正在运行：先探测已运行的实例（同一数据目录则复用），否则在 127.0.0.1 上启动（默认 4173；port=0 自动选空闲端口）。不会打开浏览器。返回 url/started/port。',
    inputSchema: {
      type: 'object',
      properties: {
        port: { ...integer('要使用的 127.0.0.1 端口；省略时用 MOGUYA_WEB_PORT / MOGUYA_WEB_URL / 4173；0=自动选择空闲端口'), minimum: 0, maximum: 65535 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'moguya_open_app',
    description:
      '确保蘑菇鸭 Web UI 已启动并返回打开链接（有 projectId 时为 #/image-editor?project=<id> 深链）。open=true 会用系统默认浏览器打开（会切换到前台/打扰用户：仅在用户明确要求打开界面时传 true）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { ...string('可选：要打开的项目 id；省略时打开项目列表首页') },
        open: { ...boolean('true 时调用系统默认浏览器打开链接；默认 false 只返回 URL'), default: false },
      },
      additionalProperties: false,
    },
  },
]);

/** name -> tool 定义（便于 O(1) 查找）。 */
export const TOOL_BY_NAME = Object.freeze(
  Object.fromEntries(TOOLS.map((tool) => [tool.name, tool])),
);

export const TOOL_NAMES = Object.freeze(TOOLS.map((tool) => tool.name));
