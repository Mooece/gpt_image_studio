const fs = require('fs');
const path = require('path');
const { normalizeBaseUrl, composePromptWithPreset } = require('./storage');
const {
  generateImagesBatch,
  createTimeoutSignal,
  getAspectHintSuffix,
  getAspectSizeForImagesApi
} = require('./apiService');
const {
  resolveAuthorizedPath,
  toolListFiles,
  toolReadFile,
  toolSearchFiles,
  loadImageForVision,
  getWorkspaceOverviewForPrompt,
  inspectFileMetadata,
  extractDocxText,
  decodeTextBuffer,
  parseWorldbookJson
} = require('./workspaceService');
const {
  discoverSkillsForSession,
  buildSkillsPromptSection,
  toolReadSkill
} = require('./skillsService');

const MAX_TOOL_ROUNDS = 12;

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_skill',
      description:
        '读取已激活的 Agent Skill 完整规范正文或该技能目录下的附加参考文件（如 references/*.md）。当系统提示词中某项技能未完全内联，或需要进一步查阅其子参考文档时调用。',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Skill 名称（来自 <available_skills> 列表）'
          },
          relative_path: {
            type: 'string',
            description: '可选：该 Skill 目录下的相对路径（例如 "references/style-guide.md"）'
          }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description:
        '列出已挂载本机工作区目录、当前会话上传的文件（世界书/文档/参考图）以及本会话已生成的图片路径。不传 directory 时返回全部可用根概览。',
      parameters: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: '可选：虚拟目录路径或别名（例如 "uploads"、"generated"、"workspace" 或挂载文件夹名）'
          },
          max_depth: {
            type: 'integer',
            description: '可选：最大递归层级 (1-5)，默认 3'
          },
          filter_ext: {
            type: 'string',
            description: '可选：扩展名过滤，逗号分隔，例如 ".json,.md,.png"'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        '读取工作区或已上传文件的内容。支持 .txt/.md/.docx/.pdf/代码，且针对 SillyTavern 世界书 .json 与内嵌角色卡 PNG 会自动结构化解析条目。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件虚拟路径或文件名，例如 "uploads/worldbook.json" 或 "Setting/角色表.md"'
          },
          start_line: {
            type: 'integer',
            description: '起始行号 (从 1 开始)，默认 1'
          },
          end_line: {
            type: 'integer',
            description: '结束行号，可选'
          },
          entry_query: {
            type: 'string',
            description: '针对世界书 JSON 的可选关键词，只读取匹配的条目'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description:
        '在所有已挂载的本机工作区目录和上传文档/世界书中全文搜索关键词（如角色名、场景、服饰、物品），优先返回匹配的世界书条目或上下文行。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词'
          },
          path: {
            type: 'string',
            description: '可选：限定在某个目录或文件内搜索'
          },
          max_results: {
            type: 'integer',
            description: '最大返回条数，默认 30'
          }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'inspect_image',
      description:
        '视觉查看某张本地工作区图片、用户上传的参考图或之前已生成的图片，以便准确分析画风、角色特征、构图后再写生图提示词或指导修改。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '图片虚拟路径，例如 "uploads/ref.png"、"generated/xxx.png" 或工作区图片路径'
          },
          focus_question: {
            type: 'string',
            description: '可选：希望重点观察的细节（如配色、服装纹饰、人物姿态）'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description:
        '调用后端生图模型（例如 gpt-image-1 / gpt-image-1.5）生成新图，或基于 1~8 张参考图进行融合、风格迁移、角色一致性绘制与局部修改。必须传入结构细致、英文或中英结合的高质量画面描述 prompt。',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description:
              '完整、具体的生图/改图提示词。应清晰描述主体外貌、服饰材质、动作表情、环境光影、构图景别、艺术风格；当传入 reference_images 时需明确说明每张参考图的用途（如参照图1角色外貌、参照图2服装等）。'
          },
          reference_images: {
            type: 'array',
            items: { type: 'string' },
            description:
              '可选：1~8 张参考图路径（来自 uploads/...、工作区目录或 generated/...）。图生图、修改上一张图或保持角色一致性时必填！'
          },
          use_user_mask: {
            type: 'boolean',
            description: '若用户本轮涂抹了局部重绘蒙版，请设为 true 并将对应底图放在 reference_images 第一项。'
          },
          aspect_ratio: {
            type: 'string',
            enum: ['auto', '1:1', '16:9', '9:16', '3:2', '2:3'],
            description: '目标画幅比例，默认跟随界面设置'
          },
          size: {
            type: 'string',
            description: '可选精确尺寸，如 "1024x1024"、"1536x1024"、"1024x1536"'
          },
          quality: {
            type: 'string',
            enum: ['auto', 'low', 'medium', 'high', 'max'],
            description: '画质档位，默认 auto'
          },
          background: {
            type: 'string',
            enum: ['auto', 'opaque', 'transparent'],
            description: '背景是否透明（仅贴纸/立绘/素材抠图时用 transparent）'
          },
          n: {
            type: 'integer',
            description: '一次生成张数 (1-8)，默认 1。当用户要求同一画面出多张备选或抽卡时直接传 2~8；若用户需要多个不同角色/不同分镜/不同视角，可在同轮发起多次 generate_image 调用（系统会自动并行执行）。'
          },
          title: {
            type: 'string',
            description: '简短的中文作品标题，便于图库归档'
          }
        },
        required: ['prompt']
      }
    }
  }
];

function formatCompactJsonArgs(args) {
  try {
    return JSON.stringify(args, null, 2);
  } catch (_) {
    return String(args || '');
  }
}

function parseJsonTolerant(rawStr) {
  if (!rawStr || typeof rawStr !== 'string') return {};
  const trimmed = rawStr.trim();
  if (!trimmed) return {};
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch (_) {
    // Strip trailing commas if model produced relaxed JSON
    try {
      const noTrailing = unfenced.replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(noTrailing);
    } catch (_) {
      return {};
    }
  }
}

function buildXmlToolPromptAppendix() {
  return [
    '\n\n## 工具调用降级协议（当前模型未开启原生 Function Calling）',
    '当你需要调用工具时，请直接在回复中输出一个或多个如下格式的 XML 块，每次调用后停止继续编造结果，等待系统返回 <tool_result> 后再继续回答：',
    '<tool_call>{"name":"工具名","arguments":{...参数对象...}}</tool_call>',
    '可用工具说明：',
    ...AGENT_TOOLS.map(
      (t) => `- ${t.function.name}: ${t.function.description} 参数: ${JSON.stringify(t.function.parameters.properties)}`
    )
  ].join('\n');
}

function extractXmlToolCallsFromText(text) {
  const calls = [];
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let match;
  let idx = 0;
  while ((match = regex.exec(String(text || ''))) !== null) {
    const parsed = parseJsonTolerant(match[1]);
    if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
      calls.push({
        id: `xmlcall_${Date.now()}_${idx++}`,
        type: 'function',
        function: {
          name: parsed.name.trim(),
          arguments: JSON.stringify(parsed.arguments || {})
        }
      });
    }
  }
  const cleanText = String(text || '').replace(regex, '').trim();
  return { calls, cleanText };
}

function buildAgentSystemPrompt({
  chatStation,
  chatModel,
  imageStation,
  imageModel,
  session,
  storage,
  maskDataUrl,
  usePromptToolFallback
}) {
  const config = storage.getConfig();
  const workspaceOverview = getWorkspaceOverviewForPrompt({ session, storage });
  const aspectHint = session.aspectHint || 'auto';

  const sections = [
    '你是 GPT Image Studio 的智能视觉创作 Agent，同时具备 Codex 式本地文件分析能力与多参考图/世界书驱动的 AI 绘本画师工作流。',
    '',
    '## 运行引擎分工',
    `- 当前对话思考引擎: ${chatStation.name} / 模型 \`${chatModel}\``,
    `- 当前生图执行引擎: ${imageStation.name} / 模型 \`${imageModel}\` (默认画幅偏好: ${aspectHint})`,
    '- 你自己不直接凭空输出图片链接，而是通过工具 `generate_image` 调用生图引擎完成出图与改图。',
    '',
    '## 核心工作准则',
    '1. **按需探索，先查后画**: 当用户提到“世界书”、“设定集”、“文件夹里的某文件”、“参考图”或本地目录内容时，务必先调用 `list_files` / `search_files` / `read_file` 获取准确原貌，或用 `inspect_image` 察看图片特征，再整理成高还原度的生图提示词。绝不臆造未读取过的文件内容。',
    '2. **尊重纯聊天请求**: 如果用户只是在和你讨论设定、修改提示词方案、拆解世界书结构，尚未要求出图，可以先用中文给出专业梳理和方案建议；一旦用户要求画出来/出图/改图，立即调用 `generate_image`。',
    '3. **连续改图与角色一致性**: 如果用户要求修改刚生成的图片或引用参考图，务必在 `generate_image` 的 `reference_images` 参数中传入对应图片路径（如 `generated/xxx.png` 或 `uploads/xxx.png`），并在 `prompt` 中清晰写明保留哪些主体特征、修改哪些细节。',
    '4. **高质量提示词编写**: 向 `generate_image` 提交的 `prompt` 应具有丰富的视觉细节（主体外貌、服饰材质、配饰、发型发色、姿态表情、场景环境、光照氛围、镜头视角与画风），尽量把世界书中的设定文字转化为可见的画面语言。',
    '5. **按需多图与多场景批量出图**: 当用户希望同一画面一次生成多张备选/抽卡（例如“画 3 张看看”、“一次出 4 张”）时，直接给 `generate_image` 传入 `n: 2~8`（系统会自动兼容仅单张出图的中转站并并发补齐）；当用户希望同时绘制多个不同角色、多个分镜或不同动作视角时，可在同一轮连续发起多个 `generate_image` 工具调用并分别起清晰的中文 `title`，系统会自动并行绘制并在紧凑画廊中汇总呈现。',
    '6. **路径安全**: 仅可使用列出的虚拟路径（如 `uploads/...`、`generated/...`、`<工作区别名>/...`）。'
  ];

  if (maskDataUrl) {
    sections.push(
      '\n⚠️ **用户本轮附带了手绘局部重绘蒙版 (Inpainting Mask)**：请务必在调用 `generate_image` 时传入 `use_user_mask: true`，并将用户附图放在 `reference_images` 的第一张，聚焦描述需要重绘区域的改动内容。'
    );
  }

  sections.push('\n## 当前工作区与会话资料清单\n' + workspaceOverview);

  const activeSkills = discoverSkillsForSession(session, config);
  const skillsSection = buildSkillsPromptSection(activeSkills);
  if (skillsSection) {
    sections.push(skillsSection);
  }

  if (config.defaultAgentSystemPrompt && String(config.defaultAgentSystemPrompt).trim()) {
    sections.push('\n## 用户全局自定义指令\n' + String(config.defaultAgentSystemPrompt).trim());
  }
  if (session.customSystemPrompt && String(session.customSystemPrompt).trim()) {
    sections.push('\n## 本会话专属设定指令\n' + String(session.customSystemPrompt).trim());
  }

  if (usePromptToolFallback) {
    sections.push(buildXmlToolPromptAppendix());
  }

  return sections.join('\n');
}

function summarizeInlineDocumentForTurn(filePath, displayName) {
  try {
    const meta = inspectFileMetadata(filePath, displayName);
    const ext = path.extname(filePath).toLowerCase();
    let excerpt = '';
    let truncated = false;

    if (ext === '.docx') {
      const txt = extractDocxText(filePath);
      excerpt = txt.slice(0, 6000);
      truncated = txt.length > 6000;
    } else if (ext === '.json') {
      const raw = decodeTextBuffer(fs.readFileSync(filePath));
      const wb = parseWorldbookJson(raw);
      if (wb.isWorldbook) {
        if (raw.length <= 8000) {
          excerpt = (wb.characterSummary ? wb.characterSummary + '\n\n' : '') +
            wb.entries.map((e) => `#${e.index} [${e.title}] (${e.keys.join(',')})\n${e.content}`).join('\n\n');
        } else {
          excerpt = `世界书 "${wb.title}" 共 ${wb.entries.length} 条条目。目录前15项：\n` +
            wb.entries.slice(0, 15).map((e) => `- #${e.index} ${e.title} [${e.keys.slice(0, 4).join(',')}] (${e.content.length}字)`).join('\n');
          truncated = true;
        }
      } else {
        excerpt = raw.slice(0, 5000);
        truncated = raw.length > 5000;
      }
    } else if (meta.kind !== 'image' && meta.sizeBytes <= 5 * 1024 * 1024) {
      const txt = decodeTextBuffer(fs.readFileSync(filePath));
      excerpt = txt.slice(0, 5500);
      truncated = txt.length > 5500;
    }

    return {
      vPath: `uploads/${path.basename(filePath)}`,
      meta,
      excerpt,
      truncated
    };
  } catch (err) {
    return {
      vPath: `uploads/${path.basename(filePath)}`,
      meta: { name: displayName, kind: 'document' },
      excerpt: `(预览提取失败: ${err.message}，请使用 read_file 读取)`,
      truncated: true
    };
  }
}

function buildAgentMessages({
  systemPrompt,
  session,
  currentUserMsg,
  visionAllowed
}) {
  const messages = [{ role: 'system', content: systemPrompt }];
  const maxTurns = Math.max(2, Number(session.contextTurns) || 10);
  const priorMessages = (session.messages || [])
    .filter(
      (m) =>
        m.id !== currentUserMsg.id &&
        !m.isError &&
        !(m.isStopped && !m.text && !(Array.isArray(m.images) && m.images.length > 0))
    )
    .slice(-(maxTurns * 2));

  // Identify the most recent prior turn that has images so vision model keeps fresh context without bloating tokens
  let latestPriorImgMsgId = '';
  for (let i = priorMessages.length - 1; i >= 0; i--) {
    const pm = priorMessages[i];
    if (
      (pm.role === 'user' && Array.isArray(pm.attachments) && pm.attachments.some((a) => a.kind === 'image' || !a.kind)) ||
      (pm.role === 'assistant' && Array.isArray(pm.images) && pm.images.length > 0)
    ) {
      latestPriorImgMsgId = pm.id;
      break;
    }
  }

  for (const m of priorMessages) {
    if (m.role === 'user') {
      const manifestLines = [];
      for (const att of m.attachments || []) {
        const vPath = att.filePath ? `uploads/${path.basename(att.filePath)}` : att.name;
        manifestLines.push(`[本轮附带文件: ${vPath} (${att.name || path.basename(vPath)})]`);
      }
      const textBody = [m.text || '', manifestLines.length ? '\n' + manifestLines.join('\n') : '']
        .filter(Boolean)
        .join('');
      messages.push({ role: 'user', content: textBody || '（发送了附件）' });
    } else if (m.role === 'assistant') {
      const genDigest =
        Array.isArray(m.images) && m.images.length > 0
          ? '\n\n[本轮已生成图像记录:\n' +
            m.images
              .map(
                (im) =>
                  `- generated/${path.basename(im.filePath || '')}${
                    im.genPrompt ? ` (当时生图提示词: ${im.genPrompt.slice(0, 140)})` : ''
                  }`
              )
              .join('\n') +
            ']'
          : '';
      const combined = `${m.text || ''}${genDigest}`.trim() || '已完成本轮操作。';

      if (visionAllowed && m.id === latestPriorImgMsgId && Array.isArray(m.images) && m.images.length > 0) {
        messages.push({ role: 'assistant', content: combined });
      } else {
        messages.push({ role: 'assistant', content: combined });
      }
    }
  }

  // Build current user message (with inline small doc previews & resized reference image previews)
  const curAttachments = Array.isArray(currentUserMsg.attachments) ? currentUserMsg.attachments : [];
  const docNotes = [];
  const imageParts = [];
  let inlineDocCount = 0;

  for (const att of curAttachments) {
    if (!att.filePath || !fs.existsSync(att.filePath)) continue;
    const isImg =
      att.kind === 'image' ||
      /\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(att.filePath);

    if (isImg) {
      const vPath = `uploads/${path.basename(att.filePath)}`;
      docNotes.push(`[用户本轮上传参考图: ${vPath} (原名: ${att.name || path.basename(att.filePath)})]`);
      if (visionAllowed && imageParts.length < 4) {
        try {
          const loaded = loadImageForVision(att.filePath, 1024);
          imageParts.push({
            type: 'image_url',
            image_url: { url: loaded.dataUrl }
          });
        } catch (_) {}
      }
    } else {
      inlineDocCount++;
      if (inlineDocCount <= 2) {
        const summary = summarizeInlineDocumentForTurn(att.filePath, att.name || path.basename(att.filePath));
        docNotes.push(
          `[用户本轮上传文档: ${summary.vPath} (原名: ${att.name})]\n` +
            `内容摘要${summary.truncated ? '（较长，仅展示前段，请用 read_file / search_files 查看完整内容）' : ''}：\n${summary.excerpt}`
        );
      } else {
        docNotes.push(`[用户本轮上传文档: uploads/${path.basename(att.filePath)} (原名: ${att.name}) — 请用 read_file/search_files 读取]`);
      }
    }
  }

  const combinedUserText = [
    String(currentUserMsg.text || '').trim() || '请查看我上传的资料并进行处理。',
    docNotes.length ? '\n\n' + docNotes.join('\n\n') : ''
  ]
    .filter(Boolean)
    .join('');

  if (imageParts.length > 0 && visionAllowed) {
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: combinedUserText }, ...imageParts]
    });
  } else {
    messages.push({
      role: 'user',
      content: combinedUserText
    });
  }

  return messages;
}

function stripImagesFromMessagesForTextFallback(messages) {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const textParts = msg.content
      .map((p) => {
        if (p.type === 'text') return p.text;
        if (p.type === 'image_url') return '[图片预览已省略：当前聊天模型不支持直接看图，请根据路径将其传递给 generate_image 或依据文件说明创作]';
        return '';
      })
      .filter(Boolean);
    return {
      ...msg,
      content: textParts.join('\n')
    };
  });
}

async function callChatCompletionStreaming({
  station,
  model,
  messages,
  tools,
  signal,
  onDeltaReasoning,
  onDeltaText
}) {
  const baseUrl = normalizeBaseUrl(station.url);
  const key = String(station.key || '').trim();
  const endpoint = `${baseUrl}/v1/chat/completions`;

  const body = {
    model,
    messages,
    stream: true
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json'
    },
    body: JSON.stringify(body),
    signal
  });

  if (!response.ok) {
    const errBody = await response.text();
    let errJson = null;
    try {
      errJson = JSON.parse(errBody);
    } catch (_) {}
    const errMsg =
      errJson?.error?.message || errJson?.message || errBody.slice(0, 350) || `HTTP ${response.status}`;
    const err = new Error(`聊天模型请求失败 (${response.status}): ${errMsg}`);
    err.status = response.status;
    err.rawBody = errBody;
    throw err;
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  let fullText = '';
  let fullReasoning = '';
  const toolCallMap = new Map();

  // Inline <think>...</think> state machine for models that embed CoT inside delta.content
  let inThinkTag = false;
  let thinkCarry = '';

  const ingestContentPiece = (piece) => {
    if (!piece) return;
    thinkCarry += piece;
    while (thinkCarry.length > 0) {
      if (!inThinkTag) {
        const startIdx = thinkCarry.indexOf('<think>');
        if (startIdx === -1) {
          // Keep trailing partial "<thin" across chunk boundaries
          const partialMatch = thinkCarry.match(/<t(?:h(?:i(?:n(?:k)?)?)?)?$/i);
          const safeLen = partialMatch ? thinkCarry.length - partialMatch[0].length : thinkCarry.length;
          if (safeLen > 0) {
            const visible = thinkCarry.slice(0, safeLen);
            fullText += visible;
            onDeltaText?.(visible, fullText);
            thinkCarry = thinkCarry.slice(safeLen);
          }
          break;
        }
        const before = thinkCarry.slice(0, startIdx);
        if (before) {
          fullText += before;
          onDeltaText?.(before, fullText);
        }
        thinkCarry = thinkCarry.slice(startIdx + 7);
        inThinkTag = true;
      } else {
        const endIdx = thinkCarry.indexOf('</think>');
        if (endIdx === -1) {
          const partialMatch = thinkCarry.match(/<\/t(?:h(?:i(?:n(?:k)?)?)?)?$/i);
          const safeLen = partialMatch ? thinkCarry.length - partialMatch[0].length : thinkCarry.length;
          if (safeLen > 0) {
            const reasonChunk = thinkCarry.slice(0, safeLen);
            fullReasoning += reasonChunk;
            onDeltaReasoning?.(reasonChunk, fullReasoning);
            thinkCarry = thinkCarry.slice(safeLen);
          }
          break;
        }
        const rBefore = thinkCarry.slice(0, endIdx);
        if (rBefore) {
          fullReasoning += rBefore;
          onDeltaReasoning?.(rBefore, fullReasoning);
        }
        thinkCarry = thinkCarry.slice(endIdx + 8);
        inThinkTag = false;
      }
    }
  };

  const flushThinkCarry = () => {
    if (!thinkCarry) return;
    if (inThinkTag) {
      fullReasoning += thinkCarry;
      onDeltaReasoning?.(thinkCarry, fullReasoning);
    } else {
      fullText += thinkCarry;
      onDeltaText?.(thinkCarry, fullText);
    }
    thinkCarry = '';
  };

  if (contentType.includes('text/event-stream') && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        try {
          const parsed = JSON.parse(payload);
          const choice = parsed?.choices?.[0];
          const delta = choice?.delta || choice?.message || {};

          const reasonChunk = delta.reasoning_content ?? delta.reasoning ?? '';
          if (typeof reasonChunk === 'string' && reasonChunk) {
            fullReasoning += reasonChunk;
            onDeltaReasoning?.(reasonChunk, fullReasoning);
          }

          if (typeof delta.content === 'string' && delta.content) {
            ingestContentPiece(delta.content);
          } else if (Array.isArray(delta.content)) {
            for (const part of delta.content) {
              if (typeof part === 'string') ingestContentPiece(part);
              else if (part?.type === 'text' && part.text) ingestContentPiece(part.text);
            }
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = Number.isInteger(tc.index) ? tc.index : toolCallMap.size;
              if (!toolCallMap.has(idx)) {
                toolCallMap.set(idx, {
                  id: tc.id || `call_${Date.now()}_${idx}`,
                  type: 'function',
                  function: { name: '', arguments: '' }
                });
              }
              const target = toolCallMap.get(idx);
              if (tc.id) target.id = tc.id;
              if (tc.function?.name) target.function.name += tc.function.name;
              if (typeof tc.function?.arguments === 'string') {
                target.function.arguments += tc.function.arguments;
              }
            }
          }
        } catch (_) {}
      }
    }
    flushThinkCarry();
  } else {
    const rawText = await response.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch (_) {
      throw new Error(`聊天接口返回了非 JSON 内容: ${rawText.slice(0, 200)}`);
    }
    const msg = json?.choices?.[0]?.message || {};
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
      fullReasoning = msg.reasoning_content;
      onDeltaReasoning?.(fullReasoning, fullReasoning);
    }
    if (typeof msg.content === 'string' && msg.content) {
      ingestContentPiece(msg.content);
      flushThinkCarry();
    } else if (Array.isArray(msg.content)) {
      const joined = msg.content.map((p) => (typeof p === 'string' ? p : p.text || '')).join('');
      ingestContentPiece(joined);
      flushThinkCarry();
    }
    if (Array.isArray(msg.tool_calls)) {
      msg.tool_calls.forEach((tc, idx) => {
        toolCallMap.set(idx, {
          id: tc.id || `call_${Date.now()}_${idx}`,
          type: 'function',
          function: {
            name: tc.function?.name || '',
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments || {})
          }
        });
      });
    }
  }

  const toolCalls = Array.from(toolCallMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => v.function.name);

  return {
    text: fullText.trim(),
    reasoning: fullReasoning.trim(),
    toolCalls
  };
}

function createThinkTagStreamParser(onDeltaText, onDeltaReasoning) {
  let fullText = '';
  let fullReasoning = '';
  let inThinkTag = false;
  let thinkCarry = '';

  const ingestContentPiece = (piece) => {
    if (!piece) return;
    thinkCarry += piece;
    while (thinkCarry.length > 0) {
      if (!inThinkTag) {
        const startIdx = thinkCarry.indexOf('<think>');
        if (startIdx === -1) {
          const partialMatch = thinkCarry.match(/<t(?:h(?:i(?:n(?:k)?)?)?)?$/i);
          const safeLen = partialMatch ? thinkCarry.length - partialMatch[0].length : thinkCarry.length;
          if (safeLen > 0) {
            const visible = thinkCarry.slice(0, safeLen);
            fullText += visible;
            onDeltaText?.(visible, fullText);
            thinkCarry = thinkCarry.slice(safeLen);
          }
          break;
        }
        const before = thinkCarry.slice(0, startIdx);
        if (before) {
          fullText += before;
          onDeltaText?.(before, fullText);
        }
        thinkCarry = thinkCarry.slice(startIdx + 7);
        inThinkTag = true;
      } else {
        const endIdx = thinkCarry.indexOf('</think>');
        if (endIdx === -1) {
          const partialMatch = thinkCarry.match(/<\/t(?:h(?:i(?:n(?:k)?)?)?)?$/i);
          const safeLen = partialMatch ? thinkCarry.length - partialMatch[0].length : thinkCarry.length;
          if (safeLen > 0) {
            const reasonChunk = thinkCarry.slice(0, safeLen);
            fullReasoning += reasonChunk;
            onDeltaReasoning?.(reasonChunk, fullReasoning);
            thinkCarry = thinkCarry.slice(safeLen);
          }
          break;
        }
        const rBefore = thinkCarry.slice(0, endIdx);
        if (rBefore) {
          fullReasoning += rBefore;
          onDeltaReasoning?.(rBefore, fullReasoning);
        }
        thinkCarry = thinkCarry.slice(endIdx + 8);
        inThinkTag = false;
      }
    }
  };

  const flushThinkCarry = () => {
    if (!thinkCarry) return;
    if (inThinkTag) {
      fullReasoning += thinkCarry;
      onDeltaReasoning?.(thinkCarry, fullReasoning);
    } else {
      fullText += thinkCarry;
      onDeltaText?.(thinkCarry, fullText);
    }
    thinkCarry = '';
  };

  const appendReasoningDirect = (chunk) => {
    if (!chunk) return;
    fullReasoning += chunk;
    onDeltaReasoning?.(chunk, fullReasoning);
  };

  return {
    ingestContentPiece,
    flushThinkCarry,
    appendReasoningDirect,
    getFullText: () => fullText,
    getFullReasoning: () => fullReasoning
  };
}

function convertToolsToResponsesFormat(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  return tools.map((t) => ({
    type: 'function',
    name: t.function?.name || t.name,
    description: t.function?.description || t.description || '',
    parameters: t.function?.parameters || t.parameters || { type: 'object', properties: {} }
  }));
}

function convertMessagesToResponsesInput(apiMessages) {
  const instructionsParts = [];
  const input = [];

  for (const msg of apiMessages || []) {
    if (!msg) continue;
    if (msg.role === 'system') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        instructionsParts.push(msg.content.trim());
      }
      continue;
    }

    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: msg.content }]
        });
      } else if (Array.isArray(msg.content)) {
        const parts = [];
        for (const p of msg.content) {
          if (typeof p === 'string') {
            parts.push({ type: 'input_text', text: p });
          } else if (p?.type === 'text') {
            parts.push({ type: 'input_text', text: String(p.text || '') });
          } else if (p?.type === 'image_url') {
            const urlStr = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url || '';
            if (urlStr) {
              parts.push({ type: 'input_image', image_url: urlStr });
            }
          }
        }
        if (parts.length > 0) {
          input.push({ type: 'message', role: 'user', content: parts });
        }
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: msg.content }]
        });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          input.push({
            type: 'function_call',
            call_id: tc.id || `call_${Date.now()}`,
            name: tc.function?.name || '',
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments || {})
          });
        }
      }
      continue;
    }

    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.tool_call_id || '',
        output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || {})
      });
    }
  }

  return {
    instructions: instructionsParts.join('\n\n'),
    input
  };
}

async function callResponsesApiStreaming({
  station,
  model,
  messages,
  tools,
  omitStore = false,
  signal,
  onDeltaReasoning,
  onDeltaText
}) {
  const baseUrl = normalizeBaseUrl(station.url);
  const key = String(station.key || '').trim();
  const endpoint = `${baseUrl}/v1/responses`;

  const { instructions, input } = convertMessagesToResponsesInput(messages);
  const body = {
    model,
    input,
    stream: true
  };
  if (instructions) {
    body.instructions = instructions;
  }
  if (!omitStore) {
    body.store = false;
  }
  const respTools = convertToolsToResponsesFormat(tools);
  if (respTools.length > 0) {
    body.tools = respTools;
    body.tool_choice = 'auto';
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json'
    },
    body: JSON.stringify(body),
    signal
  });

  if (!response.ok) {
    const errBody = await response.text();
    let errJson = null;
    try {
      errJson = JSON.parse(errBody);
    } catch (_) {}
    const errMsg =
      errJson?.error?.message || errJson?.message || errBody.slice(0, 350) || `HTTP ${response.status}`;
    const err = new Error(`聊天模型请求失败 (${response.status}): ${errMsg}`);
    err.status = response.status;
    err.rawBody = errBody;
    throw err;
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  const parser = createThinkTagStreamParser(onDeltaText, onDeltaReasoning);
  const toolSlots = [];
  const keyToSlotIndex = new Map();

  const ensureToolSlot = (itemId, outputIndex, seed = {}) => {
    let slotIdx = -1;
    if (itemId && keyToSlotIndex.has(`id:${itemId}`)) {
      slotIdx = keyToSlotIndex.get(`id:${itemId}`);
    } else if (outputIndex !== undefined && outputIndex !== null && keyToSlotIndex.has(`out:${outputIndex}`)) {
      slotIdx = keyToSlotIndex.get(`out:${outputIndex}`);
    }
    if (slotIdx === -1) {
      slotIdx = toolSlots.length;
      toolSlots.push({
        id: seed.call_id || seed.id || itemId || `call_${Date.now()}_${slotIdx}`,
        type: 'function',
        function: {
          name: seed.name || '',
          arguments: seed.arguments || ''
        }
      });
    }
    if (itemId) keyToSlotIndex.set(`id:${itemId}`, slotIdx);
    if (outputIndex !== undefined && outputIndex !== null) keyToSlotIndex.set(`out:${outputIndex}`, slotIdx);
    const slot = toolSlots[slotIdx];
    if (seed.call_id) slot.id = seed.call_id;
    if (seed.name) slot.function.name = seed.name;
    if (typeof seed.arguments === 'string' && seed.arguments.length > 0) {
      slot.function.arguments = seed.arguments;
    }
    return slot;
  };

  const ingestCompletedResponseOutput = (respObj) => {
    if (!respObj) return;
    if (typeof respObj.output_text === 'string' && respObj.output_text && !parser.getFullText()) {
      parser.ingestContentPiece(respObj.output_text);
    }
    if (!Array.isArray(respObj.output)) return;

    for (let i = 0; i < respObj.output.length; i++) {
      const item = respObj.output[i];
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'reasoning') {
        const summaryTexts = Array.isArray(item.summary)
          ? item.summary.map((s) => s?.text || '').filter(Boolean).join('\n')
          : '';
        const contentTexts = Array.isArray(item.content)
          ? item.content.map((c) => c?.text || '').filter(Boolean).join('\n')
          : '';
        const rText = summaryTexts || contentTexts;
        if (rText && !parser.getFullReasoning()) {
          parser.appendReasoningDirect(rText);
        }
      } else if (item.type === 'message' && Array.isArray(item.content) && !parser.getFullText()) {
        const joined = item.content
          .map((c) => (typeof c === 'string' ? c : c?.text || ''))
          .filter(Boolean)
          .join('');
        if (joined) parser.ingestContentPiece(joined);
      } else if (item.type === 'function_call') {
        const callId = item.call_id || item.id;
        const already = toolSlots.find((s) => s.id === callId);
        if (!already) {
          ensureToolSlot(item.id, i, {
            call_id: callId,
            name: item.name || '',
            arguments:
              typeof item.arguments === 'string'
                ? item.arguments
                : JSON.stringify(item.arguments || {})
          });
        } else {
          if (item.name && !already.function.name) already.function.name = item.name;
          if (typeof item.arguments === 'string' && item.arguments && !already.function.arguments) {
            already.function.arguments = item.arguments;
          }
        }
      }
    }
  };

  if (contentType.includes('text/event-stream') && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch (_) {
          continue;
        }

        const evType = String(parsed.type || '');
        if (evType === 'error' || evType === 'response.failed') {
          const msg =
            parsed.error?.message ||
            parsed.response?.error?.message ||
            parsed.message ||
            'Responses API 流式返回错误';
          throw new Error(`聊天模型请求失败: ${msg}`);
        }

        if (evType === 'response.output_text.delta' && typeof parsed.delta === 'string') {
          parser.ingestContentPiece(parsed.delta);
        } else if (evType === 'response.output_text.done' && typeof parsed.text === 'string' && !parser.getFullText()) {
          parser.ingestContentPiece(parsed.text);
        } else if (
          (evType === 'response.reasoning_summary_text.delta' ||
            evType === 'response.reasoning_text.delta' ||
            evType === 'response.reasoning.delta') &&
          typeof parsed.delta === 'string'
        ) {
          parser.appendReasoningDirect(parsed.delta);
        } else if (evType === 'response.output_item.added' && parsed.item?.type === 'function_call') {
          ensureToolSlot(parsed.item.id, parsed.output_index, {
            call_id: parsed.item.call_id || parsed.item.id,
            name: parsed.item.name || '',
            arguments: typeof parsed.item.arguments === 'string' ? parsed.item.arguments : ''
          });
        } else if (evType === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string') {
          const slot = ensureToolSlot(parsed.item_id, parsed.output_index, { name: parsed.name || '' });
          slot.function.arguments += parsed.delta;
        } else if (evType === 'response.function_call_arguments.done') {
          const slot = ensureToolSlot(parsed.item_id, parsed.output_index, { name: parsed.name || '' });
          if (typeof parsed.arguments === 'string') {
            slot.function.arguments = parsed.arguments;
          }
        } else if (evType === 'response.output_item.done' && parsed.item?.type === 'function_call') {
          const slot = ensureToolSlot(parsed.item.id, parsed.output_index, {
            call_id: parsed.item.call_id || parsed.item.id,
            name: parsed.item.name || ''
          });
          if (typeof parsed.item.arguments === 'string' && parsed.item.arguments) {
            slot.function.arguments = parsed.item.arguments;
          }
        } else if (evType === 'response.completed' || evType === 'response.done') {
          ingestCompletedResponseOutput(parsed.response);
        } else if (Array.isArray(parsed.choices)) {
          // Tolerance if a proxy emits Chat Completions chunks despite /v1/responses URL
          const delta = parsed.choices[0]?.delta || parsed.choices[0]?.message || {};
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            parser.appendReasoningDirect(delta.reasoning_content);
          }
          if (typeof delta.content === 'string' && delta.content) {
            parser.ingestContentPiece(delta.content);
          }
        }
      }
    }
    parser.flushThinkCarry();
  } else {
    const rawText = await response.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch (_) {
      throw new Error(`Responses 接口返回了非 JSON 内容: ${rawText.slice(0, 200)}`);
    }
    ingestCompletedResponseOutput(json);
    parser.flushThinkCarry();
  }

  return {
    text: parser.getFullText().trim(),
    reasoning: parser.getFullReasoning().trim(),
    toolCalls: toolSlots.filter((s) => s.function.name)
  };
}

function summarizeToolStep(name, args, resultObj) {
  if (name === 'read_skill') {
    return `读取 Skill: ${args.name || ''}${args.relative_path ? ` (${args.relative_path})` : ''}`;
  }
  if (name === 'list_files') {
    return `列出目录 ${args.directory || '全部工作区'}（${resultObj.totalCount ?? 0} 项）`;
  }
  if (name === 'read_file') {
    if (resultObj.type === 'worldbook' || resultObj.type === 'worldbook_toc') {
      return `读取世界书 ${args.path}（${resultObj.totalEntries ?? 0} 条设定）`;
    }
    return `读取文件 ${args.path}（${resultObj.endLine ? `L${resultObj.startLine}-${resultObj.endLine}` : '已读取'}）`;
  }
  if (name === 'search_files') {
    return `检索关键词 "${args.query}"（命中 ${resultObj.hitCount ?? 0} 处）`;
  }
  if (name === 'inspect_image') {
    return `查看图像 ${args.path}${resultObj.width ? ` (${resultObj.width}×${resultObj.height})` : ''}`;
  }
  if (name === 'generate_image') {
    const refCnt = Array.isArray(args.reference_images) ? args.reference_images.length : 0;
    return `生图 ${resultObj.count || 1} 张 (${resultObj.model || ''})${refCnt ? ` · 参考 ${refCnt} 张` : ''}`;
  }
  return name;
}

async function runAgentTurn({
  chatStation,
  imageStation,
  session,
  storage,
  currentUserMsg,
  maskDataUrl,
  externalSignal,
  onStreamProgress
}) {
  const chatBaseUrl = normalizeBaseUrl(chatStation?.url);
  const chatKey = String(chatStation?.key || '').trim();
  if (!chatBaseUrl || !chatKey) {
    throw new Error('请先在【站点与 API 设置】中配置可用的聊天模型中转站与 API Key');
  }

  const config = storage.getConfig();
  const topStationChatModel =
    (chatStation.cachedModels || []).find((m) => m.isChatCandidate)?.id || '';
  const chatModel = String(
    session.chatModel ||
      chatStation.defaultChatModel ||
      config.defaultChatModel ||
      topStationChatModel ||
      ''
  ).trim();

  if (!chatModel) {
    throw new Error('请先选择或填写聊天模型名称（如 claude-sonnet-4-5、gpt-5 等）');
  }

  const imageModel = String(
    session.model || imageStation?.defaultModel || 'gpt-image-1'
  ).trim();

  let activeProtocol =
    chatStation.chatProtocol === 'responses' ? 'responses' : 'chat_completions';
  let omitStore = false;
  let visionAllowed = chatStation.supportsVision !== 'no';
  let usePromptToolFallback = chatStation.supportsTools === 'prompt_fallback';

  const systemPrompt = buildAgentSystemPrompt({
    chatStation,
    chatModel,
    imageStation,
    imageModel,
    session,
    storage,
    maskDataUrl,
    usePromptToolFallback
  });

  let apiMessages = buildAgentMessages({
    systemPrompt,
    session,
    currentUserMsg,
    visionAllowed
  });

  const turnStartedAt = Date.now();
  const timeoutMs = Math.max(45, Number(chatStation.timeoutSec) || 180) * 1000;
  const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);

  const allToolSteps = [];
  const allAssistantImages = [];
  const allGalleryRecords = [];
  const reasoningChunks = [];
  let finalText = '';

  const ctx = { session, storage };

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (signal.aborted) {
        throw new Error('已取消生图任务');
      }

      onStreamProgress?.({
        type: 'stage',
        stage: round === 0 ? 'thinking' : 'agent_round',
        displayText: round === 0 ? `正在由 ${chatModel} 思考与规划...` : `正在综合工具结果继续处理 (第 ${round + 1} 轮)...`
      });

      let roundReasoning = '';
      let roundText = '';
      let llmOut;

      try {
        const caller =
          activeProtocol === 'responses'
            ? callResponsesApiStreaming
            : callChatCompletionStreaming;

        llmOut = await caller({
          station: chatStation,
          model: chatModel,
          messages: apiMessages,
          tools: usePromptToolFallback ? null : AGENT_TOOLS,
          omitStore,
          signal,
          onDeltaReasoning: (chunk) => {
            roundReasoning += chunk;
            onStreamProgress?.({
              type: 'reasoning',
              delta: chunk,
              fullReasoning: [...reasoningChunks, roundReasoning].filter(Boolean).join('\n\n')
            });
          },
          onDeltaText: (chunk, accText) => {
            roundText = accText;
            // Don't flicker raw XML <tool_call> tags during prompt fallback streaming
            const display = usePromptToolFallback
              ? accText.replace(/<tool_call>[\s\S]*$/i, '').trim()
              : accText;
            onStreamProgress?.({
              type: 'text',
              delta: chunk,
              fullText: display
            });
          }
        });
      } catch (err) {
        if (signal.aborted || String(err?.message).includes('已取消')) {
          throw err;
        }
        const errText = `${err.message || ''} ${err.rawBody || ''}`;

        // Auto-fallback 0: Gateway requires /v1/responses instead of /v1/chat/completions
        if (
          activeProtocol === 'chat_completions' &&
          (chatStation.chatProtocol || 'auto') === 'auto' &&
          [400, 403, 404, 405, 422].includes(err.status) &&
          /\/v1\/responses|only\s+supports?.*responses|chat\/completions.*(?:disabled|not\s*support|unsupported)|use\s+.*responses/i.test(
            errText
          )
        ) {
          activeProtocol = 'responses';
          try {
            const existingInCfg = storage
              .getConfig()
              .stations?.find((s) => s.id === chatStation.id);
            if (existingInCfg) {
              storage.upsertStation({
                ...existingInCfg,
                chatProtocol: 'responses'
              });
            }
          } catch (_) {}
          onStreamProgress?.({
            type: 'stage',
            stage: 'fallback',
            displayText: '检测到该中转站仅支持 /v1/responses，已自动切换 Responses 协议重试...'
          });
          round--;
          continue;
        }

        // Auto-fallback 0b: Strip store:false if a custom Responses gateway rejects unknown parameter 'store'
        if (
          activeProtocol === 'responses' &&
          !omitStore &&
          (err.status === 400 || err.status === 422) &&
          /unknown.*parameter.*store|store.*not\s*support|unsupported.*store/i.test(errText)
        ) {
          omitStore = true;
          round--;
          continue;
        }

        // Auto-fallback 1: Vision unsupported -> strip image_url and retry cleanly
        if (
          visionAllowed &&
          chatStation.supportsVision === 'auto' &&
          (err.status === 400 || err.status === 422) &&
          /image_url|input_image|vision|multimodal|does not support image|unsupported.*image/i.test(
            errText
          )
        ) {
          visionAllowed = false;
          apiMessages = stripImagesFromMessagesForTextFallback(apiMessages);
          onStreamProgress?.({
            type: 'stage',
            stage: 'fallback',
            displayText: '当前聊天模型为纯文本模式，已自动切换文本路径传递参考信息重试...'
          });
          round--;
          continue;
        }

        // Auto-fallback 2: Native Tools unsupported -> retry with XML <tool_call> protocol
        if (
          !usePromptToolFallback &&
          chatStation.supportsTools === 'auto' &&
          (err.status === 400 || err.status === 422) &&
          /tools|tool_choice|function.?call|not supported/i.test(errText)
        ) {
          usePromptToolFallback = true;
          apiMessages[0] = {
            role: 'system',
            content: buildAgentSystemPrompt({
              chatStation,
              chatModel,
              imageStation,
              imageModel,
              session,
              storage,
              maskDataUrl,
              usePromptToolFallback: true
            })
          };
          onStreamProgress?.({
            type: 'stage',
            stage: 'fallback',
            displayText: '当前模型未开启原生 Tool Calling，已切换提示词工具指令模式...'
          });
          round--;
          continue;
        }

        throw err;
      }

      if (llmOut.reasoning) {
        reasoningChunks.push(llmOut.reasoning);
      }

      let toolCalls = llmOut.toolCalls || [];
      let assistantVisibleText = llmOut.text || roundText || '';

      if (usePromptToolFallback && toolCalls.length === 0 && /<tool_call>/i.test(assistantVisibleText)) {
        const extracted = extractXmlToolCallsFromText(assistantVisibleText);
        toolCalls = extracted.calls;
        assistantVisibleText = extracted.cleanText;
      }

      // No tool calls -> Agent finished its turn!
      if (toolCalls.length === 0) {
        finalText = assistantVisibleText;
        break;
      }

      // Record assistant tool-calling message into conversation state
      if (usePromptToolFallback) {
        apiMessages.push({
          role: 'assistant',
          content: llmOut.text
        });
      } else {
        apiMessages.push({
          role: 'assistant',
          content: assistantVisibleText || null,
          tool_calls: toolCalls
        });
      }

      const pendingVisionInjections = [];
      const fallbackResultBlocks = [];
      const toolResultsByIndex = new Array(toolCalls.length);

      const executeToolAtIndex = async (tcIdx) => {
        const tc = toolCalls[tcIdx];
        if (signal.aborted) {
          throw new Error('已取消生图任务');
        }

        const fnName = tc.function?.name || 'unknown';
        const args = parseJsonTolerant(tc.function?.arguments || '{}');
        const step = {
          id: tc.id || `step-${Date.now()}-${tcIdx}-${Math.random().toString(36).slice(2, 6)}`,
          name: fnName,
          status: 'running',
          argsSummary: formatCompactJsonArgs(args).slice(0, 600),
          summary: `正在执行 ${fnName}...`,
          outputSummary: '',
          elapsedMs: 0
        };
        allToolSteps.push(step);
        const stepStartedAt = Date.now();
        onStreamProgress?.({ type: 'tool_start', step: { ...step } });

        let toolResultObj;
        try {
          if (fnName === 'read_skill') {
            toolResultObj = toolReadSkill(args, { session, config: storage.getConfig() });
          } else if (fnName === 'list_files') {
            toolResultObj = toolListFiles(args, ctx);
          } else if (fnName === 'read_file') {
            toolResultObj = toolReadFile(args, ctx);
          } else if (fnName === 'search_files') {
            toolResultObj = toolSearchFiles(args, ctx);
          } else if (fnName === 'inspect_image') {
            const resolved = resolveAuthorizedPath(args.path, ctx);
            const loaded = loadImageForVision(resolved.realPath, 1024);
            if (visionAllowed) {
              pendingVisionInjections.push({
                virtualPath: resolved.virtualPath,
                focusQuestion: args.focus_question || '',
                dataUrl: loaded.dataUrl
              });
              toolResultObj = {
                ok: true,
                virtualPath: resolved.virtualPath,
                width: loaded.width,
                height: loaded.height,
                note: '图像视觉帧已附带在下一条上下文消息中，请直接观察并分析。'
              };
            } else {
              const meta = inspectFileMetadata(resolved.realPath);
              toolResultObj = {
                ok: true,
                virtualPath: resolved.virtualPath,
                width: meta.width,
                height: meta.height,
                visionUnsupported: true,
                note: '当前聊天模型不支持直接看图，但生图引擎可以直接读取该图片路径；你可将其传入 generate_image(reference_images)。'
              };
            }
          } else if (fnName === 'generate_image') {
            const imgBaseUrl = normalizeBaseUrl(imageStation?.url);
            const imgKey = String(imageStation?.key || '').trim();
            if (!imgBaseUrl || !imgKey) {
              throw new Error('未配置可用的生图引擎中转站 URL 或 API Key');
            }

            const refPaths = Array.isArray(args.reference_images) ? args.reference_images.slice(0, 8) : [];
            const resolvedRefs = [];
            for (const rp of refPaths) {
              const resolved = resolveAuthorizedPath(rp, ctx);
              if (resolved.kind === 'dir') {
                throw new Error(`参考图路径 "${rp}" 是目录，不是图片文件`);
              }
              resolvedRefs.push({
                filePath: resolved.realPath,
                virtualPath: resolved.virtualPath,
                name: path.basename(resolved.realPath)
              });
            }

            const rawPrompt = String(args.prompt || '').trim();
            const effectivePrompt = composePromptWithPreset(rawPrompt, {
              session,
              config: storage.getConfig()
            });
            const aspectRatio = args.aspect_ratio || session.aspectHint || 'auto';
            const resolvedSize =
              args.size ||
              (aspectRatio !== 'auto' ? getAspectSizeForImagesApi(aspectRatio) : '1024x1024');
            const shouldMask = Boolean(args.use_user_mask && maskDataUrl && resolvedRefs.length > 0);
            const reqN = Math.max(1, Math.min(8, Number(args.n) || 1));

            const titleTag = args.title ? `「${args.title}」` : '';
            onStreamProgress?.({
              type: 'stage',
              stage: 'generating_image',
              displayText: `正在调用 ${imageModel} 绘制${titleTag}${reqN > 1 ? ` (共 ${reqN} 张)` : ''}${
                resolvedRefs.length ? ` · 参考 ${resolvedRefs.length} 张图` : ''
              }${effectivePrompt !== rawPrompt ? ' · 已套用预设' : ''}...`
            });

            const effectiveImageStation = shouldMask
              ? { ...imageStation, apiMode: 'images' }
              : imageStation;

            const promptWithAspect =
              effectiveImageStation.apiMode === 'chat' && !args.size && aspectRatio !== 'auto'
                ? effectivePrompt + getAspectHintSuffix(aspectRatio)
                : effectivePrompt;

            const stepGalleryRecords = [];
            const stepAssistantImages = [];

            const genOut = await generateImagesBatch({
              station: effectiveImageStation,
              params: {
                mode: resolvedRefs.length > 0 ? 'edit' : 'generate',
                model: imageModel,
                prompt: promptWithAspect,
                size: resolvedSize,
                quality: args.quality && args.quality !== 'auto' ? args.quality : 'default',
                background: args.background || 'auto',
                output_format: 'default',
                n: reqN,
                referenceImages: resolvedRefs,
                maskDataUrl: shouldMask ? maskDataUrl : null
              },
              requestedCount: reqN,
              concurrency: 3,
              allowChatFallback: !shouldMask,
              aspectRatioForFallback: aspectRatio,
              allowPartialOnCancel: false,
              externalSignal,
              onItemsReady: async (batchItems, info) => {
                const justSavedRecords = [];
                const justSavedImages = [];
                for (const item of batchItems) {
                  const rec = storage.saveGeneratedImageBuffer(item.buffer, {
                    requestedFormat: 'png',
                    prompt: args.title ? `[${args.title}] ${effectivePrompt}` : effectivePrompt,
                    revisedPrompt: item.revisedPrompt || '',
                    mode: resolvedRefs.length > 0 ? 'edit' : 'generate',
                    model: imageModel,
                    stationId: imageStation.id,
                    stationName: imageStation.name,
                    sessionId: session.id,
                    outputDirOverride: session.outputDirOverride || '',
                    size: info.resolvedSize || resolvedSize,
                    quality: args.quality || 'auto',
                    background: args.background || 'auto',
                    elapsedMs: info.elapsedMs,
                    paramsSnapshot: {
                      model: imageModel,
                      agentChatModel: chatModel,
                      rawPrompt,
                      appliedPrompt: effectivePrompt,
                      presetApplied: effectivePrompt !== rawPrompt,
                      referenceImages: resolvedRefs.map((r) => r.virtualPath)
                    }
                  });
                  const vPath = `generated/${path.basename(rec.filePath)}`;
                  const recView = { ...rec, exists: true };
                  const imgObj = {
                    recordId: rec.id,
                    filePath: rec.filePath,
                    virtualPath: vPath,
                    genPrompt: rawPrompt,
                    appliedPrompt: effectivePrompt,
                    title: String(args.title || ''),
                    model: imageModel,
                    stationName: imageStation.name,
                    background: args.background || 'auto',
                    createdAt: Date.now(),
                    remoteUrl: '',
                    genParams: {
                      prompt: rawPrompt,
                      appliedPrompt: effectivePrompt,
                      title: String(args.title || ''),
                      referenceImages: resolvedRefs.map((r) => ({
                        filePath: r.filePath,
                        virtualPath: r.virtualPath,
                        name: r.name
                      })),
                      size: info.resolvedSize || resolvedSize,
                      explicitSize: Boolean(args.size),
                      aspectRatio,
                      quality: args.quality || 'auto',
                      background: args.background || 'auto',
                      n: reqN,
                      model: imageModel,
                      stationId: imageStation.id
                    }
                  };
                  justSavedRecords.push(recView);
                  justSavedImages.push(imgObj);
                  stepGalleryRecords.push(recView);
                  stepAssistantImages.push(imgObj);
                  allGalleryRecords.push(recView);
                  allAssistantImages.push(imgObj);
                }

                onStreamProgress?.({
                  type: 'image_generated',
                  images: justSavedImages,
                  galleryRecords: justSavedRecords,
                  displayText:
                    info.totalCount > 1
                      ? `正在绘制${titleTag}（已完成 ${info.completedCount}/${info.totalCount} 张）...`
                      : undefined
                });
              }
            });

            toolResultObj = {
              ok: true,
              count: stepAssistantImages.length,
              requestedCount: reqN,
              model: imageModel,
              size: genOut.resolvedSize || resolvedSize,
              elapsedSec: Number((genOut.elapsedMs / 1000).toFixed(1)),
              images: stepAssistantImages.map((im) => ({
                virtualPath: im.virtualPath,
                title: im.title,
                size: genOut.resolvedSize || resolvedSize
              }))
            };
          } else {
            toolResultObj = { error: `未知工具: ${fnName}` };
          }

          step.status = 'done';
          step.elapsedMs = Date.now() - stepStartedAt;
          step.summary = summarizeToolStep(fnName, args, toolResultObj);
          step.outputSummary = JSON.stringify(toolResultObj).slice(0, 700);
        } catch (toolErr) {
          if (signal.aborted || String(toolErr?.message).includes('已取消')) {
            throw toolErr;
          }
          step.status = 'error';
          step.elapsedMs = Date.now() - stepStartedAt;
          step.summary = `${fnName} 失败: ${toolErr.message}`;
          step.outputSummary = String(toolErr.message || toolErr);
          toolResultObj = { ok: false, error: String(toolErr.message || toolErr) };
        }

        onStreamProgress?.({ type: 'tool_end', step: { ...step } });
        toolResultsByIndex[tcIdx] = {
          tc,
          fnName,
          serializedResult: JSON.stringify(toolResultObj)
        };
      };

      const nonImageIndices = [];
      const imageIndices = [];
      toolCalls.forEach((tc, idx) => {
        if (tc.function?.name === 'generate_image') imageIndices.push(idx);
        else nonImageIndices.push(idx);
      });

      for (const idx of nonImageIndices) {
        await executeToolAtIndex(idx);
      }

      if (imageIndices.length === 1) {
        await executeToolAtIndex(imageIndices[0]);
      } else if (imageIndices.length > 1) {
        let nextImgCursor = 0;
        const imgWorkers = Math.min(3, imageIndices.length);
        let firstAbortErr = null;
        await Promise.all(
          Array.from({ length: imgWorkers }, async () => {
            while (true) {
              if (signal.aborted) break;
              const cur = nextImgCursor++;
              if (cur >= imageIndices.length) break;
              try {
                await executeToolAtIndex(imageIndices[cur]);
              } catch (err) {
                if (!firstAbortErr) firstAbortErr = err;
                break;
              }
            }
          })
        );
        if (firstAbortErr) throw firstAbortErr;
      }

      for (const entry of toolResultsByIndex) {
        if (!entry) continue;
        if (usePromptToolFallback) {
          fallbackResultBlocks.push(
            `<tool_result name="${entry.fnName}">\n${entry.serializedResult}\n</tool_result>`
          );
        } else {
          apiMessages.push({
            role: 'tool',
            tool_call_id: entry.tc.id,
            content: entry.serializedResult
          });
        }
      }

      if (usePromptToolFallback && fallbackResultBlocks.length > 0) {
        if (pendingVisionInjections.length > 0) {
          const parts = [
            { type: 'text', text: fallbackResultBlocks.join('\n\n') }
          ];
          for (const vi of pendingVisionInjections) {
            parts.push({
              type: 'text',
              text: `\n[inspect_image 图像: ${vi.virtualPath}${vi.focusQuestion ? ` | 重点关注: ${vi.focusQuestion}` : ''}]`
            });
            parts.push({ type: 'image_url', image_url: { url: vi.dataUrl } });
          }
          apiMessages.push({ role: 'user', content: parts });
        } else {
          apiMessages.push({ role: 'user', content: fallbackResultBlocks.join('\n\n') });
        }
      } else if (pendingVisionInjections.length > 0) {
        const visionParts = [];
        for (const vi of pendingVisionInjections) {
          visionParts.push({
            type: 'text',
            text: `以下是你通过 inspect_image 调取的图像 [${vi.virtualPath}]${
              vi.focusQuestion ? `（重点观察：${vi.focusQuestion}）` : ''
            }：`
          });
          visionParts.push({
            type: 'image_url',
            image_url: { url: vi.dataUrl }
          });
        }
        apiMessages.push({ role: 'user', content: visionParts });
      }
    }

    if (!finalText && allAssistantImages.length > 0) {
      finalText = `已完成图片生成（共 ${allAssistantImages.length} 张）。你可以点击图片下方按钮继续引用微调或局部重绘，或直接输入下一句修改指令。`;
    } else if (!finalText && allToolSteps.length > 0) {
      finalText = `已完成工作区探索与资料读取（共执行 ${allToolSteps.length} 步工具调用）。请展开上方工具记录查看详情，或继续指示下一步操作。`;
    }

    return {
      text: finalText,
      reasoning: reasoningChunks.join('\n\n'),
      toolSteps: allToolSteps,
      images: allAssistantImages,
      galleryRecords: allGalleryRecords,
      elapsedMs: Date.now() - turnStartedAt,
      chatModel,
      imageModel,
      chatStationName: chatStation.name,
      imageStationName: imageStation?.name || ''
    };
  } finally {
    cleanup();
  }
}

async function rerollChatMessageImages({
  imageStation,
  imageModel,
  session,
  storage,
  targetMsg,
  targetImageIndex = null,
  count = 1,
  overridePrompt = '',
  externalSignal,
  onStreamProgress
}) {
  const imgBaseUrl = normalizeBaseUrl(imageStation?.url);
  const imgKey = String(imageStation?.key || '').trim();
  if (!imgBaseUrl || !imgKey) {
    throw new Error('请先在【站点与 API 设置】中配置可用的生图引擎中转站与 API Key');
  }
  if (!targetMsg || targetMsg.role !== 'assistant') {
    throw new Error('未找到对应的助手消息');
  }

  const effectiveModel = String(
    imageModel || session.model || imageStation.defaultModel || 'gw/gpt-image-2.6'
  ).trim();
  const drawCount = Math.max(1, Math.min(8, Number(count) || 1));

  const messages = Array.isArray(session.messages) ? session.messages : [];
  const targetIdx = messages.findIndex((m) => m.id === targetMsg.id);
  let prevUserMsg = null;
  for (let i = (targetIdx >= 0 ? targetIdx : messages.length) - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      prevUserMsg = messages[i];
      break;
    }
  }

  const extractSpecFromImage = (im) => {
    const gp = im?.genParams && typeof im.genParams === 'object' ? im.genParams : null;
    const prompt = String(overridePrompt || gp?.prompt || im?.genPrompt || prevUserMsg?.text || '').trim();
    const title = String(gp?.title || im?.title || '').trim();
    let referenceImages = [];
    if (gp && Array.isArray(gp.referenceImages)) {
      referenceImages = gp.referenceImages
        .filter((r) => r && r.filePath && fs.existsSync(r.filePath))
        .map((r) => ({
          filePath: r.filePath,
          virtualPath: r.virtualPath || path.basename(r.filePath),
          name: r.name || path.basename(r.filePath)
        }));
    } else if (prevUserMsg && Array.isArray(prevUserMsg.attachments)) {
      referenceImages = prevUserMsg.attachments
        .filter(
          (a) =>
            a &&
            a.filePath &&
            fs.existsSync(a.filePath) &&
            (a.kind === 'image' || /\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(a.filePath))
        )
        .map((a) => ({
          filePath: a.filePath,
          virtualPath: `uploads/${path.basename(a.filePath)}`,
          name: a.name || path.basename(a.filePath)
        }));
    }
    const aspectRatio = gp?.aspectRatio || session.aspectHint || 'auto';
    const explicitSize = Boolean(gp?.explicitSize);
    const size =
      gp?.size || (aspectRatio !== 'auto' ? getAspectSizeForImagesApi(aspectRatio) : '1024x1024');
    return {
      prompt,
      title,
      referenceImages,
      aspectRatio,
      explicitSize,
      size,
      quality: gp?.quality || 'auto',
      background: gp?.background || 'auto'
    };
  };

  const existingImgs = Array.isArray(targetMsg.images) ? targetMsg.images : [];
  const specs = [];

  if (
    targetImageIndex !== null &&
    targetImageIndex !== undefined &&
    Number.isInteger(Number(targetImageIndex)) &&
    existingImgs[Number(targetImageIndex)]
  ) {
    specs.push(extractSpecFromImage(existingImgs[Number(targetImageIndex)]));
  } else if (existingImgs.length > 0) {
    // Deduplicate repeated gacha draws that share the exact same raw prompt + title + refs
    const seenKeys = new Set();
    for (const im of existingImgs) {
      const spec = extractSpecFromImage(im);
      if (!spec.prompt) continue;
      const dedupKey = `${spec.prompt}::${spec.title}::${spec.referenceImages.map((r) => r.filePath).join('|')}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      specs.push(spec);
    }
  } else if (overridePrompt || prevUserMsg?.text) {
    specs.push(extractSpecFromImage(null));
  }

  const validSpecs = specs.filter((s) => s.prompt);
  if (validSpecs.length === 0) {
    throw new Error('本轮消息没有可用于抽卡重画的生图提示词');
  }

  const startedAt = Date.now();
  const newImages = [];
  const galleryRecords = [];
  const config = storage.getConfig();
  const totalExpected = validSpecs.length * drawCount;
  let completedTotal = 0;
  let canceledMidway = false;
  let lastSessionSnapshot = session;
  let lastMessageSnapshot = targetMsg;

  for (let i = 0; i < validSpecs.length; i++) {
    if (externalSignal?.aborted) {
      canceledMidway = true;
      break;
    }
    const spec = validSpecs[i];
    const effectivePrompt = composePromptWithPreset(spec.prompt, { session, config });
    const countLabel = totalExpected > 1 ? ` (${completedTotal}/${totalExpected} 张)` : '';

    onStreamProgress?.({
      type: 'reroll_stage',
      stage: 'generating_image',
      completedCount: completedTotal,
      totalCount: totalExpected,
      displayText: `正在用 ${effectiveModel} 抽卡重画${countLabel}${
        spec.referenceImages.length ? ` · 参考 ${spec.referenceImages.length} 张图` : ''
      }${effectivePrompt !== spec.prompt ? ' · 已套用预设' : ''}...`
    });

    const promptWithAspect =
      imageStation.apiMode === 'chat' && !spec.explicitSize && spec.aspectRatio !== 'auto'
        ? effectivePrompt + getAspectHintSuffix(spec.aspectRatio)
        : effectivePrompt;

    const batchOut = await generateImagesBatch({
      station: imageStation,
      params: {
        mode: spec.referenceImages.length > 0 ? 'edit' : 'generate',
        model: effectiveModel,
        prompt: promptWithAspect,
        size: spec.size,
        quality: spec.quality && spec.quality !== 'auto' ? spec.quality : 'default',
        background: spec.background || 'auto',
        output_format: 'default',
        n: drawCount,
        referenceImages: spec.referenceImages,
        maskDataUrl: null
      },
      requestedCount: drawCount,
      concurrency: 3,
      allowChatFallback: true,
      aspectRatioForFallback: spec.aspectRatio,
      allowPartialOnCancel: true,
      externalSignal,
      onItemsReady: async (batchItems, info) => {
        const chunkRecords = [];
        const chunkImages = [];
        for (const item of batchItems) {
          const rec = storage.saveGeneratedImageBuffer(item.buffer, {
            requestedFormat: 'png',
            prompt: spec.title ? `[${spec.title}] ${effectivePrompt}` : effectivePrompt,
            revisedPrompt: item.revisedPrompt || '',
            mode: spec.referenceImages.length > 0 ? 'edit' : 'generate',
            model: effectiveModel,
            stationId: imageStation.id,
            stationName: imageStation.name,
            sessionId: session.id,
            outputDirOverride: session.outputDirOverride || '',
            size: info.resolvedSize || spec.size,
            quality: spec.quality || 'auto',
            background: spec.background || 'auto',
            elapsedMs: info.elapsedMs,
            paramsSnapshot: {
              model: effectiveModel,
              rawPrompt: spec.prompt,
              appliedPrompt: effectivePrompt,
              presetApplied: effectivePrompt !== spec.prompt,
              isReroll: true,
              rerollOfMessageId: targetMsg.id,
              referenceImages: spec.referenceImages.map((r) => r.virtualPath)
            }
          });
          const vPath = `generated/${path.basename(rec.filePath)}`;
          const recView = { ...rec, exists: true };
          const imgObj = {
            recordId: rec.id,
            filePath: rec.filePath,
            virtualPath: vPath,
            genPrompt: spec.prompt,
            appliedPrompt: effectivePrompt,
            title: spec.title,
            model: effectiveModel,
            stationName: imageStation.name,
            background: spec.background || 'auto',
            isReroll: true,
            createdAt: Date.now(),
            remoteUrl: '',
            genParams: {
              prompt: spec.prompt,
              appliedPrompt: effectivePrompt,
              title: spec.title,
              referenceImages: spec.referenceImages,
              size: info.resolvedSize || spec.size,
              explicitSize: spec.explicitSize,
              aspectRatio: spec.aspectRatio,
              quality: spec.quality,
              background: spec.background,
              n: 1,
              model: effectiveModel,
              stationId: imageStation.id
            }
          };
          chunkRecords.push(recView);
          chunkImages.push(imgObj);
          galleryRecords.push(recView);
          newImages.push(imgObj);
          completedTotal++;
        }

        // Persist immediately so mid-batch cancellation never loses already completed draws
        const updatedChunk = storage.appendImagesToAssistantMessage(
          session.id,
          targetMsg.id,
          chunkImages
        );
        lastSessionSnapshot = updatedChunk.session;
        lastMessageSnapshot = updatedChunk.message;

        onStreamProgress?.({
          type: 'reroll_image_ready',
          images: chunkImages,
          galleryRecords: chunkRecords,
          session: updatedChunk.session,
          completedCount: completedTotal,
          totalCount: totalExpected,
          displayText:
            completedTotal < totalExpected
              ? `正在用 ${effectiveModel} 抽卡重画 (${completedTotal}/${totalExpected} 张已完成)...`
              : `已完成全部 ${completedTotal} 张抽卡重画`
        });
      }
    });

    if (batchOut.canceled) {
      canceledMidway = true;
      break;
    }
  }

  if (canceledMidway && newImages.length === 0) {
    throw new Error('已取消生图任务');
  }

  return {
    ok: true,
    canceled: canceledMidway,
    partial: canceledMidway && newImages.length > 0,
    session: lastSessionSnapshot,
    message: lastMessageSnapshot,
    newImages,
    galleryRecords,
    elapsedMs: Date.now() - startedAt
  };
}

function buildPromptPreview({
  chatStation,
  imageStation,
  session,
  storage,
  draftText = '',
  draftAttachments = [],
  maskDataUrl = null
}) {
  const config = storage.getConfig();
  const mode = session?.chatMode === 'direct_image' ? 'direct_image' : 'agent';
  const topStationChatModel =
    (chatStation?.cachedModels || []).find((m) => m.isChatCandidate)?.id || '';
  const chatModel = String(
    session?.chatModel ||
      chatStation?.defaultChatModel ||
      config.defaultChatModel ||
      topStationChatModel ||
      ''
  ).trim();
  const imageModel = String(
    session?.model || imageStation?.defaultModel || 'gpt-image-1'
  ).trim();
  const aspectHint = session?.aspectHint || 'auto';
  const imageEngine = session?.chatEngine || session?.imageEngine || 'auto';
  const aspectSuffix =
    imageEngine !== 'images_edit' && aspectHint && aspectHint !== 'auto'
      ? getAspectHintSuffix(aspectHint)
      : '';

  const globalPresetRaw = String(config.defaultImagePresetPrompt || '').trim();
  const globalEnabled = !session?.disableGlobalImagePreset;
  const effectiveGlobalPreset = globalEnabled ? globalPresetRaw : '';
  const sessionPresetRaw = String(session?.imagePresetPrompt || '').trim();
  const sessionEnabled = session?.imagePresetEnabled !== false;
  const effectiveSessionPreset = sessionEnabled ? sessionPresetRaw : '';
  const position = session?.imagePresetPosition === 'prefix' ? 'prefix' : 'suffix';

  const presetParts = [];
  if (effectiveGlobalPreset) presetParts.push(effectiveGlobalPreset);
  if (effectiveSessionPreset && effectiveSessionPreset !== effectiveGlobalPreset) {
    presetParts.push(effectiveSessionPreset);
  }
  const combinedPreset = presetParts.join('\n');

  const cleanDraft = String(draftText || '').trim();
  const directBase = cleanDraft || '（请先在输入框填写画面描述）';
  const directComposed = composePromptWithPreset(directBase, { session, config });
  const directFinalPrompt =
    aspectSuffix && cleanDraft ? `${directComposed}${aspectSuffix}` : directComposed;

  const agentImagePlaceholder = '【此处将填入对话模型本轮生成的具体画面提示词】';
  const agentImageTemplate = composePromptWithPreset(agentImagePlaceholder, { session, config });

  const safeAttachments = Array.isArray(draftAttachments) ? draftAttachments : [];
  const attManifestLines = safeAttachments.map((att, idx) => {
    const kindLabel = att.kind === 'document' ? '文档/世界书' : '参考图';
    return `[本轮待发${kindLabel} #${idx + 1}: ${att.name || '未命名文件'}]`;
  });
  const currentTurnUserText = [
    cleanDraft || '（当前输入框为空）',
    attManifestLines.length ? `\n${attManifestLines.join('\n')}` : '',
    maskDataUrl ? '\n[⚠️ 本轮已附带局部重绘蒙版 (Inpainting Mask)]' : ''
  ]
    .filter(Boolean)
    .join('');

  let agentContext = null;
  if (mode === 'agent') {
    const safeChatStation = chatStation || {
      name: '未配置聊天站',
      chatProtocol: 'chat_completions',
      supportsTools: 'auto'
    };
    const safeImageStation = imageStation || { name: '未配置生图站' };
    const usePromptToolFallback = safeChatStation.supportsTools === 'prompt_fallback';
    const systemPrompt = buildAgentSystemPrompt({
      chatStation: safeChatStation,
      chatModel: chatModel || '(未选择对话模型)',
      imageStation: safeImageStation,
      imageModel,
      session,
      storage,
      maskDataUrl,
      usePromptToolFallback
    });

    const activeSkills = discoverSkillsForSession(session, config).map((sk) => ({
      id: sk.id,
      name: sk.name,
      description: sk.description || '',
      source: sk.source || 'workspace',
      skillMdPath: sk.skillMdPath || ''
    }));

    const maxTurns = Math.max(2, Number(session?.contextTurns) || 10);
    const priorMessages = (session?.messages || [])
      .filter(
        (m) =>
          !m.isError &&
          !(m.isStopped && !m.text && !(Array.isArray(m.images) && m.images.length > 0))
      )
      .slice(-(maxTurns * 2));

    const historyDigest = priorMessages.map((m) => ({
      role: m.role,
      preview: String(m.text || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140),
      imagesCount: Array.isArray(m.images) ? m.images.length : 0,
      attachmentsCount: Array.isArray(m.attachments) ? m.attachments.length : 0
    }));

    agentContext = {
      chatProtocol: safeChatStation.chatProtocol === 'responses' ? '/v1/responses' : '/v1/chat/completions',
      systemPrompt,
      systemPromptChars: systemPrompt.length,
      approxSystemTokens: Math.ceil(systemPrompt.length / 2.2),
      activeSkills,
      workspaceDirs: Array.isArray(session?.workspaceDirs) ? session.workspaceDirs : [],
      uploadedFilesCount: Array.isArray(session?.uploadedFiles) ? session.uploadedFiles.length : 0,
      maxTurns,
      historyCount: priorMessages.length,
      historyDigest,
      customSystemPrompt: String(session?.customSystemPrompt || '').trim(),
      globalAgentSystemPrompt: String(config.defaultAgentSystemPrompt || '').trim()
    };
  }

  return {
    mode,
    chatStationName: chatStation?.name || '未配置',
    chatModel: chatModel || '-',
    imageStationName: imageStation?.name || '未配置',
    imageModel,
    imageEngine,
    aspectHint,
    aspectSuffix,
    outputDir: session?.outputDirOverride || config.outputDir || '',
    hasDraftText: Boolean(cleanDraft),
    rawDraft: cleanDraft,
    currentTurnUserText,
    pendingAttachments: safeAttachments.map((a) => ({
      name: a.name || '未命名',
      kind: a.kind || 'image'
    })),
    hasMask: Boolean(maskDataUrl),
    imagePreset: {
      globalPreset: globalPresetRaw,
      globalEnabled,
      sessionPreset: sessionPresetRaw,
      sessionEnabled,
      position,
      combinedPreset,
      hasAnyPreset: Boolean(combinedPreset),
      directFinalPrompt,
      agentImageTemplate
    },
    agentContext
  };
}

module.exports = {
  runAgentTurn,
  rerollChatMessageImages,
  buildPromptPreview,
  AGENT_TOOLS
};
