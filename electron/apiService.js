const fs = require('fs');
const path = require('path');
const { normalizeBaseUrl } = require('./storage');

const IMAGE_MODEL_REGEX =
  /image|dall-e|dalle|flux|midjourney|\bmj\b|sdxl|stable-diffusion|ideogram|recraft|kolors|jimeng|seedream|imagen|cogview|wanx|qwen-image|hunyuan-image|banana/i;

function isLikelyImageModel(modelId, endpointTypes = []) {
  if (Array.isArray(endpointTypes)) {
    if (
      endpointTypes.some((t) =>
        /image|dall-e|drawing|mj/i.test(String(t))
      )
    ) {
      return true;
    }
  }
  return IMAGE_MODEL_REGEX.test(String(modelId || ''));
}

function rankImageModel(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (id.includes('gpt-image-2.6')) return 100;
  if (id.includes('gpt-image-2.5')) return 95;
  if (id.includes('gpt-image-2')) return 90;
  if (id.includes('gpt-image-1.5')) return 85;
  if (id.includes('gpt-image-1')) return 80;
  if (id.includes('gpt-image')) return 75;
  if (id.includes('flux')) return 60;
  if (id.includes('dall-e-3')) return 50;
  if (IMAGE_MODEL_REGEX.test(id)) return 40;
  return 0;
}

function rankChatModel(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (!id || IMAGE_MODEL_REGEX.test(id)) return 0;
  if (/embed|whisper|tts|moderation|rerank|bge|transcribe/i.test(id)) return 1;
  if (/gpt-5\.|gpt-5|gpt-6/.test(id)) return 98;
  if (/claude-(?:sonnet|opus)-[45]|claude-4|claude-3-7/.test(id)) return 96;
  if (/claude-3-5|claude-sonnet|claude-opus/.test(id)) return 92;
  if (/gemini-2\.5-pro|gemini-3|gemini-2\.5/.test(id)) return 90;
  if (/gpt-4\.1|gpt-4o|o3|o4-mini/.test(id)) return 88;
  if (/deepseek-r1|deepseek-v3|deepseek-chat/.test(id)) return 82;
  if (/qwen|grok|kimi|claude|gpt-4|gemini/.test(id)) return 70;
  return 40;
}

function createTimeoutSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(new Error('已取消生图任务'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(new Error('已取消生图任务'));
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

async function fetchJsonSafe(url, options = {}, timeoutMs = 12000) {
  const { signal, cleanup } = createTimeoutSignal(timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {}
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    cleanup();
  }
}

function formatPriceFromNewApi(pricingItem, statusInfo) {
  if (!pricingItem) return '';
  const symbol =
    statusInfo?.quotaDisplayType === 'USD'
      ? '$'
      : statusInfo?.quotaDisplayType === 'CNY'
        ? '¥'
        : '$';

  // quota_type === 1 means pay-per-call in NewAPI
  if (pricingItem.quota_type === 1 && typeof pricingItem.model_price === 'number') {
    return `${symbol}${pricingItem.model_price.toFixed(2)}/次`;
  }
  return '';
}

async function syncStationInfo(station) {
  const baseUrl = normalizeBaseUrl(station.url);
  const key = String(station.key || '').trim();
  if (!baseUrl || !key) {
    throw new Error('请先填写完整的站点 URL 和 API Key');
  }

  const authHeaders = {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json'
  };

  const startedAt = Date.now();

  // Parallel fetch: /v1/models (authoritative), plus optional NewAPI /api/status, /api/pricing, /api/usage/token/
  const [modelsRes, statusRes, pricingRes, usageRes] = await Promise.allSettled([
    fetchJsonSafe(`${baseUrl}/v1/models`, { headers: authHeaders }, 15000),
    fetchJsonSafe(`${baseUrl}/api/status`, { headers: { Accept: 'application/json' } }, 8000),
    fetchJsonSafe(`${baseUrl}/api/pricing`, { headers: { Accept: 'application/json' } }, 10000),
    fetchJsonSafe(`${baseUrl}/api/usage/token/`, { headers: authHeaders }, 8000)
  ]);

  const latencyMs = Date.now() - startedAt;

  // 1. Parse /api/status if available
  let statusInfo = {
    systemName: '',
    quotaPerUnit: 500000,
    quotaDisplayType: 'USD',
    isNewApi: false
  };
  if (statusRes.status === 'fulfilled' && statusRes.value.ok && statusRes.value.json?.data) {
    const d = statusRes.value.json.data;
    statusInfo = {
      systemName: d.system_name || d.passkey_display_name || '',
      quotaPerUnit: Number(d.quota_per_unit) || 500000,
      quotaDisplayType: d.quota_display_type || 'USD',
      isNewApi: true
    };
  }

  // 2. Parse /api/pricing map if available
  const pricingMap = new Map();
  if (
    pricingRes.status === 'fulfilled' &&
    pricingRes.value.ok &&
    Array.isArray(pricingRes.value.json?.data)
  ) {
    for (const item of pricingRes.value.json.data) {
      if (item && item.model_name) {
        pricingMap.set(item.model_name, item);
      }
    }
  }

  // 3. Parse /v1/models
  if (modelsRes.status === 'rejected') {
    throw new Error(`无法连接至站点 (${baseUrl}): ${modelsRes.reason?.message || '网络错误'}`);
  }
  const mVal = modelsRes.value;
  if (!mVal.ok) {
    const errMsg =
      mVal.json?.error?.message ||
      mVal.json?.message ||
      mVal.text?.slice(0, 200) ||
      `HTTP ${mVal.status}`;
    throw new Error(`站点验证失败 (${mVal.status}): ${errMsg}`);
  }

  const rawModels = Array.isArray(mVal.json?.data) ? mVal.json.data : [];
  const models = rawModels.map((m) => {
    const id = typeof m === 'string' ? m : m.id;
    const pricingItem = pricingMap.get(id);
    const endpointTypes =
      m.supported_endpoint_types || pricingItem?.supported_endpoint_types || [];
    const isImage = isLikelyImageModel(id, endpointTypes);
    const chatRank = rankChatModel(id);
    const isChatCandidate =
      !isImage && !/embed|whisper|tts|moderation|rerank|bge|audio|transcribe/i.test(id);
    const priceText = formatPriceFromNewApi(pricingItem, statusInfo);
    return {
      id,
      isImage,
      isChatCandidate,
      chatRank,
      priceText,
      ownedBy: m.owned_by || pricingItem?.owner_by || '',
      description: pricingItem?.description || '',
      endpointTypes,
      rank: rankImageModel(id)
    };
  });

  models.sort((a, b) => {
    if (a.isImage !== b.isImage) return a.isImage ? -1 : 1;
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (b.chatRank !== a.chatRank) return b.chatRank - a.chatRank;
    return a.id.localeCompare(b.id);
  });

  // 4. Parse token quota / balance
  let quota = null;
  const symbol = statusInfo.quotaDisplayType === 'CNY' ? '¥' : '$';
  const unit = statusInfo.quotaPerUnit || 500000;

  if (usageRes.status === 'fulfilled' && usageRes.value.ok && usageRes.value.json?.data) {
    const u = usageRes.value.json.data;
    const unlimited = Boolean(u.unlimited_quota);
    const usedVal = typeof u.total_used === 'number' ? u.total_used / unit : 0;
    let availableVal = null;

    if (u.user_quota && typeof u.user_quota.total_available === 'number') {
      availableVal = u.user_quota.total_available / unit;
    } else if (!unlimited && typeof u.total_available === 'number') {
      availableVal = u.total_available / unit;
    }

    quota = {
      tokenName: u.name || '',
      unlimited,
      symbol,
      used: Number(usedVal.toFixed(2)),
      available: availableVal !== null ? Number(availableVal.toFixed(2)) : null,
      displayText:
        availableVal !== null
          ? `${symbol}${availableVal.toFixed(2)}`
          : unlimited
            ? `无限额度 (已用 ${symbol}${usedVal.toFixed(2)})`
            : `已用 ${symbol}${usedVal.toFixed(2)}`,
      checkedAt: Date.now()
    };
  } else {
    // Fallback: OpenAI-style /v1/dashboard/billing/subscription
    try {
      const subRes = await fetchJsonSafe(
        `${baseUrl}/v1/dashboard/billing/subscription`,
        { headers: authHeaders },
        6000
      );
      if (subRes.ok && subRes.json && typeof subRes.json.hard_limit_usd === 'number') {
        const hardLimit = subRes.json.hard_limit_usd;
        if (hardLimit < 9999999) {
          quota = {
            tokenName: '',
            unlimited: false,
            symbol: '$',
            used: null,
            available: Number(hardLimit.toFixed(2)),
            displayText: `总额 $${hardLimit.toFixed(2)}`,
            checkedAt: Date.now()
          };
        }
      }
    } catch (_) {}
  }

  const chatCandidates = models
    .filter((m) => m.isChatCandidate)
    .sort((a, b) => (b.chatRank || 0) - (a.chatRank || 0) || a.id.localeCompare(b.id));

  return {
    latencyMs,
    systemName: statusInfo.systemName,
    isNewApi: statusInfo.isNewApi,
    models,
    imageModelCount: models.filter((m) => m.isImage).length,
    chatModelCount: chatCandidates.length,
    recommendedChatModel: chatCandidates[0]?.id || '',
    totalModelCount: models.length,
    quota
  };
}

function getMimeTypeForPath(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function dataUrlToBuffer(dataUrl) {
  const match = String(dataUrl).match(/^data:([^;,]+)?;base64,(.+)$/s);
  if (match) {
    return {
      mimeType: match[1] || 'image/png',
      buffer: Buffer.from(match[2], 'base64')
    };
  }
  return {
    mimeType: 'image/png',
    buffer: Buffer.from(String(dataUrl), 'base64')
  };
}

async function downloadImageUrl(imageUrl, timeoutMs = 45000, signal) {
  const { signal: combinedSignal, cleanup } = createTimeoutSignal(timeoutMs, signal);
  try {
    const res = await fetch(imageUrl, { signal: combinedSignal });
    if (!res.ok) {
      throw new Error(`下载生成的图片链接失败 (HTTP ${res.status})`);
    }
    const arrBuf = await res.arrayBuffer();
    return Buffer.from(arrBuf);
  } finally {
    cleanup();
  }
}

function extractImagesFromChatContent(contentText) {
  const results = [];
  if (!contentText || typeof contentText !== 'string') return results;

  // 1. Markdown images ![alt](url_or_data)
  const mdRegex = /!\[[^\]]*\]\((https?:\/\/[^\s)]+|data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+)\)/g;
  let m;
  while ((m = mdRegex.exec(contentText)) !== null) {
    results.push(m[1].replace(/\s+/g, ''));
  }

  // 2. Direct data:image base64 if not wrapped in markdown
  if (results.length === 0) {
    const dataUriRegex = /(data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)/g;
    while ((m = dataUriRegex.exec(contentText)) !== null) {
      results.push(m[1]);
    }
  }

  // 3. Direct image URLs if still empty
  if (results.length === 0) {
    const urlRegex = /(https?:\/\/[^\s"'<>)]+\.(?:png|jpg|jpeg|webp|gif|svg)(?:\?[^\s"'<>)]*)?)/gi;
    while ((m = urlRegex.exec(contentText)) !== null) {
      results.push(m[1]);
    }
  }

  return results;
}

async function generateImages({ station, params, externalSignal }) {
  const baseUrl = normalizeBaseUrl(station.url);
  const key = String(station.key || '').trim();
  if (!baseUrl || !key) {
    throw new Error('当前站点缺少 URL 或 API Key，请前往【站点设置】完善配置');
  }
  if (!params.prompt || !String(params.prompt).trim()) {
    throw new Error('请输入画面描述提示词 (Prompt)');
  }
  if (!params.model || !String(params.model).trim()) {
    throw new Error('请选择或输入生图模型名称');
  }

  const timeoutMs = Math.max(15, Number(station.timeoutSec) || 180) * 1000;
  const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);
  const startedAt = Date.now();

  try {
    const authHeaders = {
      Authorization: `Bearer ${key}`
    };

    const resolvedSize =
      params.size === 'custom'
        ? `${Math.max(256, Math.round((Number(params.customWidth) || 1024) / 16) * 16)}x${Math.max(
            256,
            Math.round((Number(params.customHeight) || 1024) / 16) * 16
          )}`
        : params.size;

    const inputImages = Array.isArray(params.referenceImages) ? params.referenceImages : [];
    const isEditMode = params.mode === 'edit' && inputImages.length > 0;

    // Parse optional extraJson
    let extraFields = {};
    if (params.extraJson && String(params.extraJson).trim()) {
      try {
        extraFields = JSON.parse(params.extraJson);
      } catch (e) {
        throw new Error(`高级自定义 JSON 格式有误: ${e.message}`);
      }
    }

    let response;

    // =========================================================================
    // MODE B: Chat Completions Image Generation (/v1/chat/completions)
    // =========================================================================
    if (station.apiMode === 'chat') {
      const endpoint = `${baseUrl}/v1/chat/completions`;
      let userContent;
      if (inputImages.length > 0) {
        userContent = [{ type: 'text', text: String(params.prompt).trim() }];
        for (const img of inputImages) {
          let dataUri = img.dataUrl;
          if (!dataUri && img.filePath && fs.existsSync(img.filePath)) {
            const buf = fs.readFileSync(img.filePath);
            const mime = getMimeTypeForPath(img.filePath);
            dataUri = `data:${mime};base64,${buf.toString('base64')}`;
          }
          if (dataUri) {
            userContent.push({
              type: 'image_url',
              image_url: { url: dataUri }
            });
          }
        }
      } else {
        userContent = String(params.prompt).trim();
      }

      const chatBody = {
        model: String(params.model).trim(),
        messages: [{ role: 'user', content: userContent }],
        stream: false,
        ...extraFields
      };

      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(chatBody),
        signal
      });

      const rawText = await response.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch (_) {}

      if (!response.ok) {
        const msg =
          json?.error?.message || json?.message || rawText.slice(0, 300) || `HTTP ${response.status}`;
        throw new Error(`API 请求失败 (${response.status}): ${msg}`);
      }

      const msgObj = json?.choices?.[0]?.message || {};
      const extractedRefs = [];

      if (Array.isArray(msgObj.images)) {
        for (const item of msgObj.images) {
          if (typeof item === 'string') extractedRefs.push(item);
          else if (item?.image_url?.url) extractedRefs.push(item.image_url.url);
          else if (item?.url) extractedRefs.push(item.url);
          else if (item?.b64_json) extractedRefs.push(`data:image/png;base64,${item.b64_json}`);
        }
      }

      const textContent =
        typeof msgObj.content === 'string'
          ? msgObj.content
          : Array.isArray(msgObj.content)
            ? msgObj.content
                .map((p) => (typeof p === 'string' ? p : p.text || p.image_url?.url || ''))
                .join('\n')
            : '';

      extractedRefs.push(...extractImagesFromChatContent(textContent));

      if (extractedRefs.length === 0) {
        throw new Error(
          `Chat 接口未返回可识别的图片内容。模型回复: ${(textContent || rawText).slice(0, 240)}`
        );
      }

      const buffers = [];
      for (const ref of extractedRefs) {
        if (ref.startsWith('data:')) {
          buffers.push({
            buffer: dataUrlToBuffer(ref).buffer,
            revisedPrompt: ''
          });
        } else {
          const dl = await downloadImageUrl(ref, 45000, signal);
          buffers.push({
            buffer: dl,
            revisedPrompt: ''
          });
        }
      }

      return {
        buffers,
        elapsedMs: Date.now() - startedAt,
        resolvedSize: resolvedSize || 'auto'
      };
    }

    // =========================================================================
    // MODE A1: Standard Image Edits (/v1/images/edits, multipart/form-data)
    // =========================================================================
    if (isEditMode) {
      const editPath = station.customEditPath || '/v1/images/edits';
      const endpoint = `${baseUrl}${editPath.startsWith('/') ? editPath : '/' + editPath}`;
      const form = new FormData();

      form.append('model', String(params.model).trim());
      form.append('prompt', String(params.prompt).trim());
      if (params.n && Number(params.n) > 1) {
        form.append('n', String(Number(params.n)));
      }
      if (resolvedSize && resolvedSize !== 'default' && resolvedSize !== 'auto') {
        form.append('size', resolvedSize);
      }
      if (params.quality && params.quality !== 'default' && params.quality !== 'auto') {
        form.append('quality', params.quality);
      }
      if (params.background && params.background !== 'auto' && params.background !== 'default') {
        form.append('background', params.background);
      }
      let outFmt = params.output_format;
      if (params.background === 'transparent' && outFmt === 'jpeg') {
        outFmt = 'png';
      }
      if (outFmt && outFmt !== 'default') {
        form.append('output_format', outFmt);
        if (['webp', 'jpeg'].includes(outFmt) && Number(params.output_compression) < 100) {
          form.append('output_compression', String(Number(params.output_compression)));
        }
      }
      if (params.input_fidelity && params.input_fidelity !== 'default') {
        form.append('input_fidelity', params.input_fidelity);
      }
      if (params.complexity && params.complexity !== 'default') {
        form.append('complexity', params.complexity);
      }
      if (params.moderation && params.moderation !== 'default') {
        form.append('moderation', params.moderation);
      }
      if (params.response_format && params.response_format !== 'default') {
        form.append('response_format', params.response_format);
      }

      // Append reference images: 'image' for single file, 'image[]' for multiple files (or user override)
      const useArrayField =
        params.multipartArrayMode === 'array' ||
        (params.multipartArrayMode !== 'single' && inputImages.length > 1);
      const imageFieldName = useArrayField ? 'image[]' : 'image';

      for (let i = 0; i < inputImages.length; i++) {
        const img = inputImages[i];
        let buf;
        let mime = 'image/png';
        let filename = img.name || `reference_${i + 1}.png`;

        if (img.dataUrl) {
          const parsed = dataUrlToBuffer(img.dataUrl);
          buf = parsed.buffer;
          mime = parsed.mimeType;
        } else if (img.filePath && fs.existsSync(img.filePath)) {
          buf = fs.readFileSync(img.filePath);
          mime = getMimeTypeForPath(img.filePath);
          filename = path.basename(img.filePath);
        } else {
          throw new Error(`参考图读取失败: ${filename}`);
        }

        const blob = new Blob([buf], { type: mime });
        form.append(imageFieldName, blob, filename);
      }

      // Append optional inpainting mask PNG
      if (params.maskDataUrl) {
        const maskParsed = dataUrlToBuffer(params.maskDataUrl);
        const maskBlob = new Blob([maskParsed.buffer], { type: 'image/png' });
        form.append('mask', maskBlob, 'mask.png');
      }

      for (const [k, v] of Object.entries(extraFields)) {
        if (v !== undefined && v !== null) {
          form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
        }
      }

      response = await fetch(endpoint, {
        method: 'POST',
        headers: authHeaders,
        body: form,
        signal
      });
    } else {
      // =======================================================================
      // MODE A2: Standard Image Generations (/v1/images/generations, JSON)
      // =======================================================================
      const genPath = station.customGenPath || '/v1/images/generations';
      const endpoint = `${baseUrl}${genPath.startsWith('/') ? genPath : '/' + genPath}`;

      const payload = {
        model: String(params.model).trim(),
        prompt: String(params.prompt).trim(),
        n: Math.max(1, Math.min(10, Number(params.n) || 1))
      };

      if (resolvedSize && resolvedSize !== 'default' && resolvedSize !== 'auto') {
        payload.size = resolvedSize;
      }
      if (params.quality && params.quality !== 'default' && params.quality !== 'auto') {
        payload.quality = params.quality;
      }
      if (params.background && params.background !== 'auto' && params.background !== 'default') {
        payload.background = params.background;
      }

      let outFmt = params.output_format;
      if (params.background === 'transparent' && outFmt === 'jpeg') {
        outFmt = 'png';
      }
      if (outFmt && outFmt !== 'default') {
        payload.output_format = outFmt;
        if (['webp', 'jpeg'].includes(outFmt) && Number(params.output_compression) < 100) {
          payload.output_compression = Number(params.output_compression);
        }
      }

      if (params.complexity && params.complexity !== 'default') {
        payload.complexity = params.complexity;
      }
      if (params.moderation && params.moderation !== 'default') {
        payload.moderation = params.moderation;
      }
      // Note: Do NOT send response_format unless user explicitly chose it (gpt-image-* rejects response_format)
      if (params.response_format && params.response_format !== 'default') {
        payload.response_format = params.response_format;
      }

      Object.assign(payload, extraFields);

      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal
      });
    }

    const rawText = await response.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch (_) {}

    if (!response.ok) {
      const errDetail =
        json?.error?.message ||
        json?.message ||
        rawText.slice(0, 350) ||
        `HTTP ${response.status}`;
      throw new Error(`生图请求失败 (${response.status}): ${errDetail}`);
    }

    const dataItems = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.images)
        ? json.images
        : [];

    if (dataItems.length === 0) {
      throw new Error(`接口返回成功但未包含图像数据: ${rawText.slice(0, 250)}`);
    }

    const buffers = [];
    for (const item of dataItems) {
      if (item.b64_json) {
        buffers.push({
          buffer: dataUrlToBuffer(item.b64_json).buffer,
          revisedPrompt: item.revised_prompt || ''
        });
      } else if (item.url) {
        if (String(item.url).startsWith('data:')) {
          buffers.push({
            buffer: dataUrlToBuffer(item.url).buffer,
            revisedPrompt: item.revised_prompt || ''
          });
        } else {
          const dl = await downloadImageUrl(item.url, 45000, signal);
          buffers.push({
            buffer: dl,
            revisedPrompt: item.revised_prompt || ''
          });
        }
      } else if (typeof item === 'string') {
        if (item.startsWith('http')) {
          const dl = await downloadImageUrl(item, 45000, signal);
          buffers.push({ buffer: dl, revisedPrompt: '' });
        } else {
          buffers.push({ buffer: dataUrlToBuffer(item).buffer, revisedPrompt: '' });
        }
      }
    }

    if (buffers.length === 0) {
      throw new Error('未能从返回结果中解码任何有效图片');
    }

    return {
      buffers,
      elapsedMs: Date.now() - startedAt,
      resolvedSize: resolvedSize || 'auto',
      usage: json?.usage || null
    };
  } finally {
    cleanup();
  }
}

async function generateImagesBatch({
  station,
  params,
  requestedCount,
  concurrency = 3,
  allowChatFallback = true,
  aspectRatioForFallback = 'auto',
  allowPartialOnCancel = false,
  externalSignal,
  onItemsReady
}) {
  const total = Math.max(1, Math.min(8, Number(requestedCount ?? params?.n) || 1));
  const maxWorkers = Math.max(1, Math.min(4, Number(concurrency) || 3));
  const startedAt = Date.now();
  const collected = [];
  let resolvedSize = params?.size || 'auto';
  let failedCount = 0;
  let lastError = null;

  const isAbortError = (err) =>
    Boolean(
      externalSignal?.aborted ||
        err?.name === 'AbortError' ||
        String(err?.message || '').includes('已取消')
    );

  const callOnceWithFallback = async (callStation, callParams) => {
    try {
      const out = await generateImages({
        station: callStation,
        params: callParams,
        externalSignal
      });
      return { ...out, usedChatMode: callStation.apiMode === 'chat' };
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (
        allowChatFallback &&
        !callParams.maskDataUrl &&
        callStation.apiMode !== 'chat' &&
        /404|405|not support|unsupported.*endpoint/i.test(String(err?.message || ''))
      ) {
        const aspectSuffix =
          aspectRatioForFallback && aspectRatioForFallback !== 'auto'
            ? getAspectHintSuffix(aspectRatioForFallback)
            : '';
        const fallbackPrompt =
          aspectSuffix && !String(callParams.prompt || '').includes(aspectSuffix.trim())
            ? `${String(callParams.prompt || '').trim()}${aspectSuffix}`
            : String(callParams.prompt || '').trim();
        const out = await generateImages({
          station: { ...callStation, apiMode: 'chat' },
          params: { ...callParams, prompt: fallbackPrompt, n: 1 },
          externalSignal
        });
        return { ...out, usedChatMode: true };
      }
      throw err;
    }
  };

  const acceptBuffers = async (rawBuffers, outMeta) => {
    if (!Array.isArray(rawBuffers) || rawBuffers.length === 0) return;
    const room = Math.max(0, total - collected.length);
    if (room === 0) return;
    const slice = rawBuffers.slice(0, room);
    collected.push(...slice);
    if (outMeta?.resolvedSize) resolvedSize = outMeta.resolvedSize;
    if (onItemsReady) {
      await onItemsReady(slice, {
        completedCount: collected.length,
        totalCount: total,
        resolvedSize,
        elapsedMs: outMeta?.elapsedMs || Date.now() - startedAt
      });
    }
  };

  const runParallelSingles = async (countToDraw, poolStation) => {
    if (countToDraw <= 0) return;
    let nextTaskIdx = 0;
    const workerCount = Math.min(maxWorkers, countToDraw);

    const worker = async () => {
      while (true) {
        if (externalSignal?.aborted) break;
        const myIdx = nextTaskIdx++;
        if (myIdx >= countToDraw) break;
        if (collected.length >= total) break;
        try {
          const out = await callOnceWithFallback(poolStation, { ...params, n: 1 });
          await acceptBuffers(out.buffers, out);
        } catch (err) {
          if (isAbortError(err)) break;
          failedCount++;
          lastError = err;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  };

  if (total === 1) {
    const out = await callOnceWithFallback(station, { ...params, n: 1 });
    await acceptBuffers(out.buffers, out);
  } else if (station.apiMode === 'chat') {
    await runParallelSingles(total, station);
  } else {
    // Try native images API batch first; gracefully fall back or top up if relay rejects or ignores n > 1
    const firstBatchN = Math.min(total, 4);
    let nextStation = station;
    let needFullParallelFallback = false;

    try {
      const firstOut = await callOnceWithFallback(station, { ...params, n: firstBatchN });
      if (firstOut.usedChatMode) {
        nextStation = { ...station, apiMode: 'chat' };
      }
      await acceptBuffers(firstOut.buffers, firstOut);
    } catch (err) {
      if (isAbortError(err)) {
        if (allowPartialOnCancel && collected.length > 0) {
          return {
            buffers: collected,
            elapsedMs: Date.now() - startedAt,
            resolvedSize,
            canceled: true,
            partial: true,
            failedCount
          };
        }
        throw err;
      }
      const errStr = String(err?.message || '');
      const looksLikeNRejected =
        /\b(400|422)\b/.test(errStr) &&
        /(\bn\b|count|number of images|only.*1|single image|multiple|greater than 1|max.*1|invalid)/i.test(
          errStr
        );
      if (looksLikeNRejected) {
        needFullParallelFallback = true;
      } else {
        throw err;
      }
    }

    if (needFullParallelFallback) {
      await runParallelSingles(total, nextStation);
    } else if (collected.length < total && !externalSignal?.aborted) {
      await runParallelSingles(total - collected.length, nextStation);
    }
  }

  if (externalSignal?.aborted) {
    if (allowPartialOnCancel && collected.length > 0) {
      return {
        buffers: collected,
        elapsedMs: Date.now() - startedAt,
        resolvedSize,
        canceled: true,
        partial: true,
        failedCount
      };
    }
    throw new Error('已取消生图任务');
  }

  if (collected.length === 0) {
    throw lastError || new Error('生图请求未能返回任何有效图片');
  }

  return {
    buffers: collected,
    elapsedMs: Date.now() - startedAt,
    resolvedSize,
    canceled: false,
    partial: false,
    failedCount
  };
}

function stripMarkdownImagesFromText(contentText) {
  if (!contentText || typeof contentText !== 'string') return '';
  return contentText
    .replace(/!\[[^\]]*\]\((https?:\/\/[^\s)]+|data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+)\)/g, '')
    .replace(/(data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)/g, '')
    .trim();
}

function getAspectHintSuffix(aspectHint) {
  const map = {
    '1:1': '\n(画幅比例要求: 1:1 方形构图)',
    '16:9': '\n(画幅比例要求: 16:9 宽屏横图)',
    '3:2': '\n(画幅比例要求: 3:2 横图)',
    '9:16': '\n(画幅比例要求: 9:16 竖屏构图)',
    '2:3': '\n(画幅比例要求: 2:3 竖图)'
  };
  return map[aspectHint] || '';
}

function getAspectSizeForImagesApi(aspectHint) {
  const map = {
    '1:1': '1024x1024',
    '16:9': '1536x1024',
    '3:2': '1536x1024',
    '9:16': '1024x1536',
    '2:3': '1024x1536'
  };
  return map[aspectHint] || '1024x1024';
}

/**
 * Web-style Multi-Turn Conversational Image Generation
 * Supports:
 *  1. Real-time SSE streaming over /v1/chat/completions with full multi-turn message + image history
 *  2. Automatic fallback or mask-guided execution via /v1/images/edits & /v1/images/generations
 */
async function runConversationalTurn({
  station,
  session,
  currentUserMsg,
  maskDataUrl,
  externalSignal,
  onStreamProgress
}) {
  const baseUrl = normalizeBaseUrl(station.url);
  const key = String(station.key || '').trim();
  if (!baseUrl || !key) {
    throw new Error('当前站点缺少 URL 或 API Key，请前往【站点与 API 设置】配置');
  }

  const model = String(session.model || station.defaultModel || 'gw/gpt-image-2.6').trim();
  const engine = session.chatEngine || 'auto'; // 'auto' | 'chat' | 'images_edit'
  const aspectHint = session.aspectHint || 'auto';

  // Find latest image in prior conversation turns (for mask inpainting or images_edit mode or fallback)
  const priorMessages = session.messages.filter(
    (m) =>
      m.id !== currentUserMsg.id &&
      !m.isError &&
      !(m.isStopped && !m.text && !(Array.isArray(m.images) && m.images.length > 0))
  );
  let lastGeneratedFilePath = '';
  for (let i = priorMessages.length - 1; i >= 0; i--) {
    const m = priorMessages[i];
    if (m.role === 'assistant' && Array.isArray(m.images) && m.images.length > 0) {
      const validImg = m.images.find((im) => im.filePath && fs.existsSync(im.filePath));
      if (validImg) {
        lastGeneratedFilePath = validImg.filePath;
        break;
      }
    }
    if (m.role === 'user' && Array.isArray(m.attachments) && m.attachments.length > 0) {
      const validAtt = m.attachments.find((at) => at.filePath && fs.existsSync(at.filePath));
      if (validAtt) {
        lastGeneratedFilePath = validAtt.filePath;
        break;
      }
    }
  }

  // If user painted an inpainting mask OR explicitly chose images_edit protocol -> route through Images API
  const forceImagesApi = Boolean(maskDataUrl) || engine === 'images_edit';

  const runViaImagesEndpointFallback = async () => {
    const refImgs = [];
    if (Array.isArray(currentUserMsg.attachments) && currentUserMsg.attachments.length > 0) {
      for (const att of currentUserMsg.attachments) {
        if (att.filePath && fs.existsSync(att.filePath)) {
          refImgs.push({ filePath: att.filePath, name: att.name || path.basename(att.filePath) });
        }
      }
    } else if (lastGeneratedFilePath) {
      refImgs.push({
        filePath: lastGeneratedFilePath,
        name: path.basename(lastGeneratedFilePath)
      });
    }

    onStreamProgress?.({
      stage: 'rendering',
      displayText: refImgs.length > 0 ? '🎨 正在基于上下文参考图进行重绘...' : '✨ 正在绘制新图像...'
    });

    const genOut = await generateImages({
      station: { ...station, apiMode: 'images' },
      params: {
        mode: refImgs.length > 0 ? 'edit' : 'generate',
        model,
        prompt: currentUserMsg.text || '根据参考图优化细节',
        size: aspectHint === 'auto' ? '1024x1024' : getAspectSizeForImagesApi(aspectHint),
        quality: 'default',
        background: 'auto',
        output_format: 'default',
        n: 1,
        referenceImages: refImgs,
        maskDataUrl: maskDataUrl || null
      },
      externalSignal
    });

    return {
      text: '',
      rawAssistantContent: '',
      items: genOut.buffers.map((b) => ({
        buffer: b.buffer,
        remoteUrl: '',
        revisedPrompt: b.revisedPrompt || ''
      })),
      elapsedMs: genOut.elapsedMs,
      resolvedSize: genOut.resolvedSize
    };
  };

  if (forceImagesApi) {
    return runViaImagesEndpointFallback();
  }

  // Build multi-turn /v1/chat/completions messages array
  const maxTurns = Math.max(1, Number(session.contextTurns) || 8);
  const historySlice = priorMessages.slice(-(maxTurns * 2));
  const apiMessages = [];

  for (const m of historySlice) {
    if (m.role === 'user') {
      const parts = [];
      if (m.text) {
        parts.push({ type: 'text', text: m.text });
      }
      if (Array.isArray(m.attachments) && m.attachments.length > 0) {
        for (const att of m.attachments) {
          if (att.filePath && fs.existsSync(att.filePath)) {
            const buf = fs.readFileSync(att.filePath);
            const mime = getMimeTypeForPath(att.filePath);
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${mime};base64,${buf.toString('base64')}` }
            });
          }
        }
      }
      if (parts.length === 1 && parts[0].type === 'text') {
        apiMessages.push({ role: 'user', content: parts[0].text });
      } else if (parts.length > 0) {
        apiMessages.push({ role: 'user', content: parts });
      }
    } else if (m.role === 'assistant') {
      const assistantContent =
        m.rawAssistantContent ||
        (Array.isArray(m.images) && m.images[0]?.remoteUrl
          ? `${m.text ? m.text + '\n\n' : ''}![Generated Image](${m.images[0].remoteUrl})`
          : m.text || '已完成图像绘制。');
      apiMessages.push({
        role: 'assistant',
        content: assistantContent
      });
    }
  }

  // Append current user turn
  const curParts = [];
  const promptWithAspect =
    String(currentUserMsg.text || '').trim() + getAspectHintSuffix(aspectHint);
  if (promptWithAspect) {
    curParts.push({ type: 'text', text: promptWithAspect });
  }

  const userHasAttachments =
    Array.isArray(currentUserMsg.attachments) && currentUserMsg.attachments.length > 0;

  if (userHasAttachments) {
    for (const att of currentUserMsg.attachments) {
      if (att.filePath && fs.existsSync(att.filePath)) {
        const buf = fs.readFileSync(att.filePath);
        const mime = getMimeTypeForPath(att.filePath);
        curParts.push({
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${buf.toString('base64')}` }
        });
      }
    }
  } else {
    // If the immediately preceding assistant message generated an image WITHOUT a remoteUrl (pure local b64),
    // attach its local file as image_url so the chat model still sees the previous image!
    const prevAssistant = [...priorMessages].reverse().find((m) => m.role === 'assistant' && m.images?.length);
    if (
      prevAssistant &&
      !prevAssistant.images[0]?.remoteUrl &&
      prevAssistant.images[0]?.filePath &&
      fs.existsSync(prevAssistant.images[0].filePath)
    ) {
      const buf = fs.readFileSync(prevAssistant.images[0].filePath);
      const mime = getMimeTypeForPath(prevAssistant.images[0].filePath);
      curParts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${buf.toString('base64')}` }
      });
    }
  }

  if (curParts.length === 1 && curParts[0].type === 'text') {
    apiMessages.push({ role: 'user', content: curParts[0].text });
  } else {
    apiMessages.push({ role: 'user', content: curParts });
  }

  const timeoutMs = Math.max(30, Number(station.timeoutSec) || 180) * 1000;
  const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);
  const startedAt = Date.now();

  try {
    onStreamProgress?.({
      stage: 'thinking',
      displayText: '💭 正在理解上下文并构思画面...'
    });

    const endpoint = `${baseUrl}/v1/chat/completions`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json'
      },
      body: JSON.stringify({
        model,
        messages: apiMessages,
        stream: true
      }),
      signal
    });

    if (!response.ok) {
      const errBody = await response.text();
      // If auto mode hit a station where /v1/chat/completions is unsupported for image models, fallback cleanly!
      if (
        engine === 'auto' &&
        (response.status === 404 ||
          response.status === 405 ||
          /not\s*support|不支持|invalid.*endpoint|仅支持.*images/i.test(errBody))
      ) {
        cleanup();
        return runViaImagesEndpointFallback();
      }

      let errJson = null;
      try {
        errJson = JSON.parse(errBody);
      } catch (_) {}
      const errMsg =
        errJson?.error?.message || errJson?.message || errBody.slice(0, 300) || `HTTP ${response.status}`;
      throw new Error(`对话请求失败 (${response.status}): ${errMsg}`);
    }

    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    let fullContent = '';
    const extraImageRefs = [];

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
          const dataPayload = trimmed.slice(5).trim();
          if (!dataPayload || dataPayload === '[DONE]') continue;

          try {
            const parsed = JSON.parse(dataPayload);
            const delta = parsed?.choices?.[0]?.delta || parsed?.choices?.[0]?.message || {};
            if (typeof delta.content === 'string' && delta.content) {
              fullContent += delta.content;
              const cleanText = stripMarkdownImagesFromText(fullContent);
              const hasImgAlready = /!\[[^\]]*\]\(|data:image\//.test(fullContent);
              onStreamProgress?.({
                stage: hasImgAlready ? 'downloading' : 'streaming',
                displayText: cleanText || (hasImgAlready ? '🖼️ 图像已生成，正在下载原图...' : '🎨 正在绘制画面...')
              });
            }
            if (Array.isArray(delta.images)) {
              for (const im of delta.images) {
                if (typeof im === 'string') extraImageRefs.push(im);
                else if (im?.image_url?.url) extraImageRefs.push(im.image_url.url);
                else if (im?.url) extraImageRefs.push(im.url);
                else if (im?.b64_json) extraImageRefs.push(`data:image/png;base64,${im.b64_json}`);
              }
            }
          } catch (_) {}
        }
      }
    } else {
      // Non-streaming JSON response
      const rawText = await response.text();
      const json = JSON.parse(rawText);
      const msgObj = json?.choices?.[0]?.message || {};
      if (typeof msgObj.content === 'string') {
        fullContent = msgObj.content;
      } else if (Array.isArray(msgObj.content)) {
        fullContent = msgObj.content
          .map((p) => (typeof p === 'string' ? p : p.text || p.image_url?.url || ''))
          .join('\n');
      }
      if (Array.isArray(msgObj.images)) {
        for (const im of msgObj.images) {
          if (typeof im === 'string') extraImageRefs.push(im);
          else if (im?.image_url?.url) extraImageRefs.push(im.image_url.url);
          else if (im?.url) extraImageRefs.push(im.url);
          else if (im?.b64_json) extraImageRefs.push(`data:image/png;base64,${im.b64_json}`);
        }
      }
    }

    const extractedFromMd = extractImagesFromChatContent(fullContent);
    const allRefs = [...extraImageRefs, ...extractedFromMd];
    const uniqueRefs = [...new Set(allRefs)];

    const items = [];
    for (const ref of uniqueRefs) {
      if (ref.startsWith('data:')) {
        items.push({
          buffer: dataUrlToBuffer(ref).buffer,
          remoteUrl: '',
          revisedPrompt: ''
        });
      } else {
        onStreamProgress?.({
          stage: 'downloading',
          displayText: stripMarkdownImagesFromText(fullContent) || '🖼️ 正在保存高清原图到本地图库...'
        });
        const dl = await downloadImageUrl(ref, 60000, signal);
        items.push({
          buffer: dl,
          remoteUrl: ref,
          revisedPrompt: ''
        });
      }
    }

    const visibleText = stripMarkdownImagesFromText(fullContent);

    if (items.length === 0 && !visibleText) {
      throw new Error('模型未返回任何图像或文本内容');
    }

    return {
      text: visibleText,
      rawAssistantContent: fullContent,
      items,
      elapsedMs: Date.now() - startedAt,
      resolvedSize: aspectHint === 'auto' ? 'auto' : aspectHint
    };
  } finally {
    cleanup();
  }
}

module.exports = {
  syncStationInfo,
  generateImages,
  generateImagesBatch,
  runConversationalTurn,
  isLikelyImageModel,
  rankChatModel,
  createTimeoutSignal,
  getAspectHintSuffix,
  getAspectSizeForImagesApi,
  dataUrlToBuffer,
  downloadImageUrl
};
