(() => {
  const api = window.studioAPI;

  // ===========================================================================
  // State
  // ===========================================================================
  const state = {
    viewMode: 'chat', // 'chat' | 'studio'
    config: null,
    history: [],
    chats: [],
    activeChatId: null,
    chatShowAllModels: false,
    chatAttachments: [], // { id, name, filePath?, dataUrl?, kind?, ext?, sizeBytes?, entryCount? }
    chatMaskDataUrl: null,
    chatStreams: {}, // sessionId -> { taskId, sessionId, chatModel, startedAt, stageText, reasoningText, streamText, toolSteps, generatedImages, tempUserMsg }
    rerollingBubbles: {}, // `${sessionId}:${messageId}` -> { key, taskId, sessionId, messageId, targetImageIndex, totalCount, completedCount, userSwitchedThumb, startedAt, stageText, model }
    bubbleSelectedImageIdx: {}, // messageId -> selected index in compact deck
    bubbleDeckViewMode: {}, // messageId -> 'stage' | 'grid'
    preferredRerollCount: 1, // 1 | 2 | 3 | 4 | 6 | 8
    chatDrafts: {}, // sessionId -> { text, attachments, maskDataUrl, pendingTruncateMsgId }
    unreadCompletedSessions: new Set(),
    agentChatCustomMode: false,
    agentImageCustomMode: false,
    workspaceTree: { workspaces: [], uploadedFiles: [], generatedImages: [] },
    sessionSkills: [],
    globalSkillDirs: [],
    sessionSkillDirs: [],
    workspaceFilter: '',
    workspaceDrawerOpen: false,
    sidebarSearch: '',
    expandedWorkspaceProjects: new Set(),
    openProjectPopoverDir: '',
    selectedImagePresetId: '',
    selectedImagePresetSessionId: '',
    presetSaveMode: 'create', // 'create' | 'rename'
    studioUseGlobalPreset: true,
    promptOverviewMode: 'chat', // 'chat' | 'studio' | 'image_record'
    lastPromptPreviewData: null,

    mode: 'generate', // 'generate' | 'edit'
    useCustomModelInput: false,
    showAllModels: false,
    size: '1024x1024',
    n: 1,
    referenceImages: [], // { id, name, filePath?, dataUrl, sizeBytes }
    maskDataUrl: null,
    tasks: [], // { id, status: 'running'|'error', prompt, model, stationName, startedAt, errorMsg, paramsSnapshot }
    galleryFilter: 'all', // 'all' | 'fav'
    galleryScope: 'all', // 'all' | 'default' | specific redirected dirPath
    gallerySearch: '',
    galleryCols: 3,

    // Settings Modal State
    editingStationId: null, // null means creating new station
    draftCachedModels: [],

    // Lightbox State
    lightboxIndex: -1,
    lbScale: 1,
    lbPanX: 0,
    lbPanY: 0,

    // Mask Editor State
    maskTarget: 'studio', // 'studio' | 'chat'
    maskTool: 'brush', // 'brush' | 'eraser'
    maskBrushRadius: 44,
    maskDrawing: false,
    maskLastPt: null,
    maskUndoStack: []
  };

  // ===========================================================================
  // Helpers
  // ===========================================================================
  const $ = (id) => document.getElementById(id);

  function showToast(message, type = 'info', duration = 3000) {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'all 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  function mediaUrlForPath(filePath) {
    return `local-media://img?path=${encodeURIComponent(filePath)}`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatDateTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function getActiveStation() {
    if (!state.config?.stations?.length) return null;
    return (
      state.config.stations.find((s) => s.id === state.config.activeStationId) ||
      state.config.stations[0]
    );
  }

  function getChatStation(session = null) {
    if (!state.config?.stations?.length) return null;
    const targetId = session?.chatStationId || state.config.chatStationId;
    if (targetId) {
      const found = state.config.stations.find((s) => s.id === targetId);
      if (found) return found;
    }
    return getActiveStation();
  }

  function getSessionImageStation(session = null) {
    if (!state.config?.stations?.length) return null;
    const targetId = session?.imageStationId || state.config.activeStationId;
    return (
      state.config.stations.find((s) => s.id === targetId) ||
      getActiveStation()
    );
  }

  function getSelectedSessionModels(session = null, { readLiveDom = true } = {}) {
    const activeSt = getSessionImageStation(session) || getActiveStation();
    const chatSt = getChatStation(session);
    const chatMode = session?.chatMode || 'agent';
    const live = readLiveDom && (!session || session.id === state.activeChatId);

    const imageModel = live
      ? chatMode === 'agent'
        ? (state.agentImageCustomMode
            ? $('agentImageModelCustomInput')?.value.trim()
            : $('agentImageModelSelect')?.value) ||
          $('chatModelSelect')?.value ||
          session?.model ||
          activeSt?.defaultModel ||
          'gpt-image-1'
        : $('chatModelSelect')?.value || session?.model || activeSt?.defaultModel || 'gpt-image-1'
      : session?.model || activeSt?.defaultModel || 'gpt-image-1';

    const chatModel = live
      ? state.agentChatCustomMode
        ? $('agentChatModelCustomInput')?.value.trim()
        : $('agentChatModelSelect')?.value ||
          session?.chatModel ||
          chatSt?.defaultChatModel ||
          state.config?.defaultChatModel ||
          ''
      : session?.chatModel || chatSt?.defaultChatModel || state.config?.defaultChatModel || '';

    return { activeSt, chatSt, chatMode, imageModel, chatModel };
  }

  function renderMarkdownSafe(rawText) {
    if (!rawText || typeof rawText !== 'string') return '';
    // Extract fenced code blocks before inline formatting so code stays pristine
    const codeBlocks = [];
    let work = rawText.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || 'text', code: code.replace(/\n$/, '') });
      return `@@CODEBLOCK_${idx}@@`;
    });

    work = escapeHtml(work);

    // Inline code
    work = work.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
    // Bold & italic
    work = work.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    work = work.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

    const lines = work.split(/\r?\n/);
    const htmlParts = [];
    let inUl = false;
    let inOl = false;
    const closeLists = () => {
      if (inUl) {
        htmlParts.push('</ul>');
        inUl = false;
      }
      if (inOl) {
        htmlParts.push('</ol>');
        inOl = false;
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        closeLists();
        continue;
      }
      const codeMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
      if (codeMatch) {
        closeLists();
        const blk = codeBlocks[Number(codeMatch[1])];
        htmlParts.push(
          `<div class="md-code-wrap"><div class="md-code-head"><span>${escapeHtml(
            blk.lang
          )}</span></div><pre><code>${escapeHtml(blk.code)}</code></pre></div>`
        );
        continue;
      }
      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        closeLists();
        const lvl = hMatch[1].length;
        htmlParts.push(`<h${lvl}>${hMatch[2]}</h${lvl}>`);
        continue;
      }
      if (/^---+$/.test(trimmed)) {
        closeLists();
        htmlParts.push('<hr style="border:none;border-top:1px solid var(--border);margin:8px 0;" />');
        continue;
      }
      if (trimmed.startsWith('&gt; ')) {
        closeLists();
        htmlParts.push(`<blockquote>${trimmed.slice(5)}</blockquote>`);
        continue;
      }
      const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
      if (ulMatch) {
        if (inOl) {
          htmlParts.push('</ol>');
          inOl = false;
        }
        if (!inUl) {
          htmlParts.push('<ul>');
          inUl = true;
        }
        htmlParts.push(`<li>${ulMatch[1]}</li>`);
        continue;
      }
      const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
      if (olMatch) {
        if (inUl) {
          htmlParts.push('</ul>');
          inUl = false;
        }
        if (!inOl) {
          htmlParts.push('<ol>');
          inOl = true;
        }
        htmlParts.push(`<li>${olMatch[1]}</li>`);
        continue;
      }
      closeLists();
      htmlParts.push(`<p>${trimmed}</p>`);
    }
    closeLists();

    let result = htmlParts.join('');
    result = result.replace(/@@CODEBLOCK_(\d+)@@/g, (_m, i) => {
      const blk = codeBlocks[Number(i)];
      return `<div class="md-code-wrap"><div class="md-code-head"><span>${escapeHtml(
        blk.lang
      )}</span></div><pre><code>${escapeHtml(blk.code)}</code></pre></div>`;
    });
    return result;
  }

  function getFilteredHistory() {
    const q = state.gallerySearch.trim().toLowerCase();
    return state.history.filter((item) => {
      if (state.galleryFilter === 'fav' && !item.favorite) return false;
      if (state.galleryScope === 'default') {
        if (item.isWorkspaceRedirect) return false;
      } else if (state.galleryScope && state.galleryScope !== 'all') {
        if ((item.outputDir || '').toLowerCase() !== state.galleryScope.toLowerCase()) return false;
      }
      if (q) {
        const hay = `${item.prompt || ''} ${item.model || ''} ${item.stationName || ''} ${item.outputDir || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderGalleryScopeOptions() {
    const sel = $('galleryScopeSelect');
    if (!sel) return;
    const redirectDirs = [];
    const seen = new Set();
    for (const h of state.history) {
      if (h.isWorkspaceRedirect && h.outputDir) {
        const key = h.outputDir.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          redirectDirs.push(h.outputDir);
        }
      }
    }
    const opts = [
      '<option value="all">全部图库来源</option>',
      '<option value="default">仅默认全局图库</option>',
      ...redirectDirs.map((d) => {
        const parts = d.replace(/\\/g, '/').split('/').filter(Boolean);
        const label = parts.slice(-2).join('/') || d;
        return `<option value="${escapeHtml(d)}">工作区: ${escapeHtml(label)}</option>`;
      })
    ];
    sel.innerHTML = opts.join('');
    if (Array.from(sel.options).some((o) => o.value === state.galleryScope)) {
      sel.value = state.galleryScope;
    } else {
      state.galleryScope = 'all';
      sel.value = 'all';
    }
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================
  async function init() {
    bindWindowControls();
    bindChatWorkspaceEvents();
    bindComposerEvents();
    bindGalleryEvents();
    bindSettingsModalEvents();
    bindLightboxEvents();
    bindMaskEditorEvents();
    bindPromptOverviewModalEvents();
    bindGlobalShortcutsAndPaste();

    // Task timer ticker
    setInterval(updateTaskTimersDom, 150);

    try {
      const { config, history, chats } = await api.getConfigAndHistory();
      state.config = config;
      state.history = history || [];
      state.chats = Array.isArray(chats) ? chats : [];

      if (state.chats.length === 0) {
        const firstChat = await api.createChat({});
        state.chats = [firstChat];
      }
      state.activeChatId = state.chats[0].id;

      hydrateLastParams(config.lastParams || {});
      setViewMode(config.lastViewMode || 'chat', false);
      renderStationHeader();
      renderModelOptions();
      renderChatModelOptions();
      renderStudioPresetPill();
      renderChatSidebar();
      await refreshWorkspaceTreeForActive();
      renderActiveChat();
      renderGallery();

      // Auto-sync active station balance & models quietly on startup
      syncActiveStation(true);
    } catch (err) {
      showToast(`初始化配置失败: ${err.message}`, 'error');
    }
  }

  function hydrateLastParams(lp) {
    if (!lp) return;
    if (lp.size) setSizeSelection(lp.size, lp.customWidth, lp.customHeight);
    if (lp.quality) $('qualitySelect').value = lp.quality;
    if (lp.background) $('backgroundSelect').value = lp.background;
    if (lp.output_format) {
      $('formatSelect').value = lp.output_format;
      updateCompressionVisibility();
    }
    if (lp.output_compression) {
      $('compressionRange').value = lp.output_compression;
      $('compressionValLabel').textContent = `${lp.output_compression}%`;
    }
    if (lp.n) setCountN(lp.n);
    if (lp.complexity) $('complexitySelect').value = lp.complexity;
    if (lp.input_fidelity) $('fidelitySelect').value = lp.input_fidelity;
    if (lp.moderation) $('moderationSelect').value = lp.moderation;
    if (lp.response_format) $('responseFormatSelect').value = lp.response_format;
    if (lp.multipartArrayMode) $('multipartModeSelect').value = lp.multipartArrayMode;
    if (lp.extraJson) $('extraJsonInput').value = lp.extraJson;
  }

  // ===========================================================================
  // Window & Top Header
  // ===========================================================================
  function bindWindowControls() {
    $('winMinBtn').addEventListener('click', () => api.minimizeWindow());
    $('winMaxBtn').addEventListener('click', () => api.maximizeWindow());
    $('winCloseBtn').addEventListener('click', () => api.closeWindow());

    $('openOutputFolderBtn').addEventListener('click', () => {
      const curChat = getActiveChatSession();
      if (state.viewMode === 'chat' && curChat?.outputDirOverride) {
        api.openDirPath(curChat.outputDirOverride);
      } else {
        api.openOutputDir();
      }
    });

    $('topViewSwitcher').addEventListener('click', (e) => {
      const btn = e.target.closest('.top-view-btn');
      if (!btn) return;
      setViewMode(btn.dataset.view, true);
    });

    $('quickStationSelect').addEventListener('change', async (e) => {
      const nextId = e.target.value;
      if (!nextId) return;
      try {
        state.config = await api.setActiveStation(nextId);
        renderStationHeader();
        renderModelOptions(true);
        showToast(`已切换全局默认站点：${getActiveStation()?.name}（各对话会话已绑定站点保持独立）`, 'success');
        syncActiveStation(true);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    $('quotaBadgeBtn').addEventListener('click', () => {
      if (!getActiveStation()) {
        openSettingsModal();
        return;
      }
      syncActiveStation(false);
    });
  }

  function renderStationHeader() {
    const sel = $('quickStationSelect');
    const stations = state.config?.stations || [];
    const active = getActiveStation();

    sel.innerHTML = stations.length
      ? stations
          .map(
            (s) =>
              `<option value="${escapeHtml(s.id)}" ${
                s.id === active?.id ? 'selected' : ''
              }>${escapeHtml(s.name)}</option>`
          )
          .join('')
      : '<option value="">未配置站点</option>';

    const dot = $('stationStatusDot');
    const qText = $('quotaText');

    if (!active || !active.key) {
      dot.classList.add('warn');
      qText.textContent = stations.length ? '未配置 Key' : '去配置站点';
      return;
    }

    dot.classList.remove('warn');
    if (active.lastQuota?.displayText) {
      qText.textContent = `余额 ${active.lastQuota.displayText}`;
    } else {
      qText.textContent = '查询余额';
    }
  }

  async function syncActiveStation(silent = false) {
    const active = getActiveStation();
    if (!active) return;

    const icon = $('quotaRefreshIcon');
    icon.classList.add('spin');
    if (!silent) $('quotaText').textContent = '同步中...';

    try {
      const { syncResult, config } = await api.syncStation({ stationId: active.id });
      state.config = config;
      renderStationHeader();
      renderModelOptions();
      renderAgentDualBar();
      renderDualRoleSelects();
      if (!silent) {
        const balancePart = syncResult.quota?.displayText
          ? `，当前额度 ${syncResult.quota.displayText}`
          : '';
        showToast(
          `同步成功 (${syncResult.latencyMs}ms)：共发现 ${syncResult.imageModelCount} 个生图模型${balancePart}`,
          'success'
        );
      }
    } catch (err) {
      if (!silent) {
        showToast(`站点同步失败: ${err.message}`, 'error', 4200);
      }
      $('stationStatusDot').classList.add('warn');
    } finally {
      icon.classList.remove('spin');
    }
  }

  // ===========================================================================
  // Composer & Parameters
  // ===========================================================================
  function bindComposerEvents() {
    // Mode switch
    document.querySelectorAll('.mode-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        setCreationMode(btn.dataset.mode);
      });
    });

    // Prompt input
    const promptEl = $('promptInput');
    promptEl.addEventListener('input', () => {
      $('promptCharCount').textContent = `${promptEl.value.length} 字`;
    });

    $('clearPromptBtn').addEventListener('click', () => {
      promptEl.value = '';
      $('promptCharCount').textContent = '0 字';
      promptEl.focus();
    });

    $('studioPresetPill')?.addEventListener('click', () => {
      state.studioUseGlobalPreset = !state.studioUseGlobalPreset;
      renderStudioPresetPill();
      showToast(
        state.studioUseGlobalPreset ? '本次生图已开启叠加全局预设' : '本次生图已关闭全局预设（仅发送输入词）',
        'info'
      );
    });

    $('studioPromptPreviewBtn')?.addEventListener('click', () => {
      openPromptOverviewModal('studio');
    });

    // Style chips
    $('styleChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      const snippet = chip.dataset.snippet || '';
      const cur = promptEl.value.trim();
      if (!cur) {
        promptEl.value = snippet.replace(/^[，,\s]+/, '');
      } else if (!cur.includes(snippet)) {
        promptEl.value = cur + snippet;
      }
      $('promptCharCount').textContent = `${promptEl.value.length} 字`;
      promptEl.focus();
    });

    // Reference Images Dropzone
    const dropZone = $('refDropZone');
    dropZone.addEventListener('click', async (e) => {
      if (e.target.closest('.ref-thumb-remove')) return;
      await pickMoreReferences();
    });

    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => {
      dropZone.classList.remove('dragover');
    });
    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      await handleDroppedFiles(e.dataTransfer?.files);
    });

    $('clearRefsBtn').addEventListener('click', () => {
      state.referenceImages = [];
      state.maskDataUrl = null;
      renderReferenceSection();
    });

    $('removeMaskBtn').addEventListener('click', () => {
      state.maskDataUrl = null;
      renderReferenceSection();
    });

    $('openMaskEditorBtn').addEventListener('click', () => openMaskEditor());
    $('editMaskAgainBtn').addEventListener('click', () => openMaskEditor());

    // Model controls
    $('showAllModelsToggle').addEventListener('change', (e) => {
      state.showAllModels = e.target.checked;
      renderModelOptions();
    });

    $('toggleCustomModelBtn').addEventListener('click', () => {
      state.useCustomModelInput = !state.useCustomModelInput;
      $('modelSelectWrap').classList.toggle('hidden', state.useCustomModelInput);
      $('customModelWrap').classList.toggle('hidden', !state.useCustomModelInput);
      $('toggleCustomModelBtn').textContent = state.useCustomModelInput ? '下拉选择' : '手填模型';
      if (state.useCustomModelInput) {
        $('customModelInput').value = $('modelSelect').value || getActiveStation()?.defaultModel || '';
        $('customModelInput').focus();
      }
    });

    $('syncModelsBtn').addEventListener('click', () => syncActiveStation(false));

    // Aspect ratio cards
    $('sizeGrid').addEventListener('click', (e) => {
      const card = e.target.closest('.ratio-card');
      if (!card) return;
      setSizeSelection(card.dataset.size);
    });

    $('customWidthInput').addEventListener('change', updateCustomSizeLabel);
    $('customHeightInput').addEventListener('change', updateCustomSizeLabel);

    document.querySelectorAll('.mini-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('customWidthInput').value = btn.dataset.w;
        $('customHeightInput').value = btn.dataset.h;
        updateCustomSizeLabel();
      });
    });

    // Background + Format auto-coordination
    $('backgroundSelect').addEventListener('change', () => {
      if ($('backgroundSelect').value === 'transparent' && $('formatSelect').value === 'jpeg') {
        $('formatSelect').value = 'png';
        updateCompressionVisibility();
        showToast('透明背景需要支持透明通道的格式，已自动切换为 PNG', 'info');
      }
    });

    $('formatSelect').addEventListener('change', updateCompressionVisibility);

    $('compressionRange').addEventListener('input', (e) => {
      $('compressionValLabel').textContent = `${e.target.value}%`;
    });

    // Count N
    $('countGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      setCountN(Number(btn.dataset.n));
    });

    // Generate Trigger
    $('generateBtn').addEventListener('click', () => submitGeneration());
  }

  function setCreationMode(mode) {
    state.mode = mode === 'edit' ? 'edit' : 'generate';
    document.querySelectorAll('.mode-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === state.mode);
    });
    $('referenceSection').classList.toggle('hidden', state.mode !== 'edit');
    renderReferenceSection();
  }

  function setSizeSelection(sizeVal, customW, customH) {
    state.size = sizeVal;
    document.querySelectorAll('.ratio-card').forEach((c) => {
      c.classList.toggle('active', c.dataset.size === sizeVal);
    });
    $('customSizePanel').classList.toggle('hidden', sizeVal !== 'custom');
    if (customW) $('customWidthInput').value = customW;
    if (customH) $('customHeightInput').value = customH;
    updateCustomSizeLabel();
  }

  function updateCustomSizeLabel() {
    if (state.size === 'custom') {
      const w = Math.max(256, Math.round((Number($('customWidthInput').value) || 1024) / 16) * 16);
      const h = Math.max(256, Math.round((Number($('customHeightInput').value) || 1024) / 16) * 16);
      $('sizePreviewLabel').textContent = `${w} × ${h}`;
    } else if (state.size === 'auto') {
      $('sizePreviewLabel').textContent = 'Auto 自适应';
    } else {
      $('sizePreviewLabel').textContent = state.size.replace('x', ' × ');
    }
  }

  function updateCompressionVisibility() {
    const fmt = $('formatSelect').value;
    $('compressionSection').classList.toggle('hidden', !['webp', 'jpeg'].includes(fmt));
  }

  function setCountN(n) {
    state.n = Math.max(1, Math.min(4, Number(n) || 1));
    document.querySelectorAll('#countGroup .seg-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.n) === state.n);
    });
  }

  function renderModelOptions(preferStationDefault = false) {
    const active = getActiveStation();
    const sel = $('modelSelect');
    const prevVal = preferStationDefault
      ? (active?.defaultModel || '')
      : (sel.value || state.config?.lastParams?.model || active?.defaultModel || '');

    const cached = Array.isArray(active?.cachedModels) ? active.cachedModels : [];
    let list = state.showAllModels ? cached : cached.filter((m) => m.isImage);

    // Fallback defaults if relay hasn't synced or returned 0 image models
    if (list.length === 0) {
      const fallbackIds = Array.from(new Set([active?.defaultModel, 'gpt-image-1'].filter(Boolean)));
      list = cached.length > 0
        ? cached
        : fallbackIds.map((id) => ({ id, isImage: true, priceText: '' }));
    }

    sel.innerHTML = list
      .map((m) => {
        const suffix = m.priceText ? ` · ${m.priceText}` : m.isImage ? '' : ' [通用]';
        return `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}${escapeHtml(suffix)}</option>`;
      })
      .join('');

    if (list.some((m) => m.id === prevVal)) {
      sel.value = prevVal;
    } else if (active?.defaultModel && list.some((m) => m.id === active.defaultModel)) {
      sel.value = active.defaultModel;
    } else if (list[0]) {
      sel.value = list[0].id;
    }

    if (preferStationDefault && state.useCustomModelInput && active?.defaultModel) {
      $('customModelInput').value = active.defaultModel;
    }

    renderChatModelOptions(preferStationDefault);
  }

  async function pickMoreReferences() {
    try {
      const picked = await api.pickReferenceImages();
      if (!picked?.length) return;
      addReferenceItems(picked);
    } catch (err) {
      showToast(`读取参考图失败: ${err.message}`, 'error');
    }
  }

  function addReferenceItems(items) {
    const remaining = 16 - state.referenceImages.length;
    if (remaining <= 0) {
      showToast('最多支持同时添加 16 张参考图', 'error');
      return;
    }
    const slice = items.slice(0, remaining).map((it) => ({
      ...it,
      id: `ref-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    }));
    const firstChanged = state.referenceImages.length === 0;
    state.referenceImages.push(...slice);
    if (firstChanged) {
      state.maskDataUrl = null;
    }
    if (state.mode !== 'edit') {
      setCreationMode('edit');
    } else {
      renderReferenceSection();
    }
  }

  async function handleDroppedFiles(fileList) {
    if (!fileList?.length) return;
    const rawFiles = Array.from(fileList);

    // In Chat View: try Electron native path inspection first so folders, worldbooks (.json/.txt/.md/.docx/.pdf), and images all work!
    if (state.viewMode === 'chat') {
      const osPaths = rawFiles.map((f) => api.getPathForFile?.(f) || '').filter(Boolean);
      const session = getActiveChatSession();
      if (osPaths.length > 0 && session) {
        try {
          const inspected = await api.inspectDroppedPaths(osPaths);
          let didAnything = false;
          if (inspected.folders?.length > 0) {
            for (const dirPath of inspected.folders) {
              const out = await api.addWorkspaceFolderPath(session.id, dirPath);
              replaceSessionInState(out.session);
              state.workspaceTree = out.tree;
            }
            state.workspaceDrawerOpen = true;
            $('workspaceDrawer').classList.remove('collapsed');
            $('toggleWorkspaceDrawerBtn')?.classList.add('active');
            renderChatSidebar();
            await refreshWorkspaceTreeForActive();
            showToast(`已挂载 ${inspected.folders.length} 个本机工作区目录到当前会话`, 'success');
            didAnything = true;
          }
          if (inspected.files?.length > 0) {
            addChatAttachments(inspected.files);
            showToast(`已添加 ${inspected.files.length} 个文件 / 参考图到对话输入框`, 'success');
            didAnything = true;
          }
          if (didAnything) return;
        } catch (err) {
          showToast(`读取拖入文件失败: ${err.message}`, 'error');
          return;
        }
      }
    }

    const imageFiles = rawFiles.filter((f) => /^image\/(png|jpeg|webp|gif|bmp)$/i.test(f.type));
    const docFiles = rawFiles.filter(
      (f) => !/^image\//i.test(f.type) && /\.(json|jsonl|txt|md|markdown|yaml|yml|csv|xml|html|js|ts|py)$/i.test(f.name || '')
    );

    if (imageFiles.length === 0 && (state.viewMode !== 'chat' || docFiles.length === 0)) return;

    const targetList = state.viewMode === 'chat' ? [...imageFiles, ...docFiles].slice(0, 16) : imageFiles.slice(0, 16);
    const readPromises = targetList.map(
      (file) =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () =>
            resolve({
              name: file.name || 'file',
              kind: /^image\//i.test(file.type) ? 'image' : /\.json$/i.test(file.name) ? 'worldbook' : 'document',
              ext: (file.name || '').includes('.') ? '.' + file.name.split('.').pop().toLowerCase() : '',
              sizeBytes: file.size,
              dataUrl: reader.result
            });
          reader.onerror = reject;
          reader.readAsDataURL(file);
        })
    );

    try {
      const loaded = await Promise.all(readPromises);
      if (state.viewMode === 'chat') {
        addChatAttachments(loaded);
        showToast(`已添加 ${loaded.length} 个附件到对话输入框`, 'success');
      } else {
        addReferenceItems(loaded);
        showToast(`已载入 ${loaded.length} 张参考图，自动切换至图生图模式`, 'success');
      }
    } catch (err) {
      showToast('读取拖入文件失败', 'error');
    }
  }

  function renderReferenceSection() {
    const count = state.referenceImages.length;
    $('refCountBadge').textContent = `${count}/16`;
    $('refEmptyHint').classList.toggle('hidden', count > 0);
    $('refThumbsGrid').classList.toggle('hidden', count === 0);
    $('clearRefsBtn').classList.toggle('hidden', count === 0);
    $('openMaskEditorBtn').classList.toggle('hidden', count === 0);
    $('maskActiveBanner').classList.toggle('hidden', !state.maskDataUrl || count === 0);

    if (count > 0) {
      const grid = $('refThumbsGrid');
      const itemsHtml = state.referenceImages
        .map(
          (img, idx) => `
          <div class="ref-thumb-item" title="${escapeHtml(img.name)}">
            <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />
            <button type="button" class="ref-thumb-remove" data-idx="${idx}" title="移除">✕</button>
          </div>
        `
        )
        .join('');

      const addMoreHtml =
        count < 16
          ? `<div class="ref-add-more" title="继续添加参考图">+</div>`
          : '';

      grid.innerHTML = itemsHtml + addMoreHtml;
      grid.querySelectorAll('.ref-thumb-remove').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.idx);
          state.referenceImages.splice(idx, 1);
          if (idx === 0) {
            state.maskDataUrl = null;
          }
          renderReferenceSection();
        });
      });
    }
  }

  // ===========================================================================
  // Generation Queue Execution
  // ===========================================================================
  function collectCurrentParams() {
    const model = state.useCustomModelInput
      ? $('customModelInput').value.trim()
      : $('modelSelect').value;

    return {
      mode: state.mode,
      prompt: $('promptInput').value.trim(),
      model,
      size: state.size,
      customWidth: Number($('customWidthInput').value) || 1536,
      customHeight: Number($('customHeightInput').value) || 864,
      quality: $('qualitySelect').value,
      background: $('backgroundSelect').value,
      output_format: $('formatSelect').value,
      output_compression: Number($('compressionRange').value) || 100,
      n: state.n,
      complexity: $('complexitySelect').value,
      input_fidelity: $('fidelitySelect').value,
      moderation: $('moderationSelect').value,
      response_format: $('responseFormatSelect').value,
      multipartArrayMode: $('multipartModeSelect').value,
      extraJson: $('extraJsonInput').value.trim(),
      skipPreset: !state.studioUseGlobalPreset,
      referenceImages: state.mode === 'edit' ? [...state.referenceImages] : [],
      maskDataUrl: state.mode === 'edit' ? state.maskDataUrl : null
    };
  }

  async function submitGeneration(overrideParams = null) {
    const activeStation = getActiveStation();
    if (!activeStation || !activeStation.key) {
      showToast('请先在【站点与 API 设置】中填写有效的 API Key', 'error');
      openSettingsModal();
      return;
    }

    const params = overrideParams || collectCurrentParams();
    if (!params.prompt) {
      showToast('请先输入画面描述词 (Prompt)', 'error');
      $('promptInput').focus();
      return;
    }
    if (!params.model) {
      showToast('请选择或输入生图模型名称', 'error');
      return;
    }
    if (params.mode === 'edit' && (!params.referenceImages || params.referenceImages.length === 0)) {
      showToast('当前为【图生图 / 重绘】模式，请至少添加 1 张参考图，或切换回【文生图】', 'error');
      return;
    }

    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const taskObj = {
      id: taskId,
      status: 'running',
      prompt: params.prompt,
      model: params.model,
      mode: params.mode,
      stationId: activeStation.id,
      stationName: activeStation.name,
      startedAt: Date.now(),
      errorMsg: '',
      paramsSnapshot: params
    };

    state.tasks.unshift(taskObj);
    renderActiveTasks();

    try {
      const res = await api.generateImages({
        taskId,
        stationId: activeStation.id,
        params
      });

      // Remove completed task from running list and prepend records to gallery
      state.tasks = state.tasks.filter((t) => t.id !== taskId);
      if (Array.isArray(res?.records)) {
        state.history.unshift(...res.records);
      }
      renderActiveTasks();
      renderGallery();
      showToast(
        `🎉 成功生成 ${res.records.length} 张图像（耗时 ${(res.elapsedMs / 1000).toFixed(1)}s）`,
        'success'
      );

      // Refresh quota balance quietly
      syncActiveStation(true);
    } catch (err) {
      const msg = String(err?.message || err || '未知错误').replace(
        /^Error invoking remote method '[^']+': Error:\s*/i,
        ''
      );
      if (msg.includes('已取消')) {
        state.tasks = state.tasks.filter((t) => t.id !== taskId);
        showToast('已取消该生图任务', 'info');
      } else {
        taskObj.status = 'error';
        taskObj.errorMsg = msg;
        showToast(`生图失败: ${msg.slice(0, 80)}`, 'error', 4500);
      }
      renderActiveTasks();
    }
  }

  function renderActiveTasks() {
    const container = $('activeTasksContainer');
    const runningCount = state.tasks.filter((t) => t.status === 'running').length;

    $('generateBtnText').textContent =
      runningCount > 0 ? `继续追加生图 (${runningCount} 个进行中)` : '立即生成图像';

    if (state.tasks.length === 0) {
      container.classList.add('hidden');
      container.innerHTML = '';
      return;
    }

    container.classList.remove('hidden');
    container.innerHTML = state.tasks
      .map((t) => {
        if (t.status === 'running') {
          const sec = ((Date.now() - t.startedAt) / 1000).toFixed(1);
          return `
            <div class="task-card" data-task-id="${t.id}">
              <div class="task-info">
                <div class="task-title-row">
                  <span>🎨 正在渲染 (${t.mode === 'edit' ? '图生图' : '文生图'}) · ${escapeHtml(t.model)}</span>
                  <span class="task-timer" data-timer-for="${t.id}">${sec}s</span>
                </div>
                <div class="task-prompt-preview">${escapeHtml(t.prompt)}</div>
              </div>
              <div class="task-actions">
                <button class="secondary-btn" data-cancel-task="${t.id}">取消</button>
              </div>
            </div>
          `;
        }
        return `
          <div class="task-card error" data-task-id="${t.id}">
            <div class="task-info">
              <div class="task-title-row">
                <span>⚠️ 请求未成功 · ${escapeHtml(t.model)} (${escapeHtml(t.stationName)})</span>
              </div>
              <div class="task-error-msg">${escapeHtml(t.errorMsg)}</div>
            </div>
            <div class="task-actions">
              <button class="secondary-btn" data-retry-task="${t.id}">重试</button>
              <button class="secondary-btn" data-dismiss-task="${t.id}">关闭</button>
            </div>
          </div>
        `;
      })
      .join('');

    container.querySelectorAll('[data-cancel-task]').forEach((btn) => {
      btn.addEventListener('click', () => {
        api.cancelGeneration(btn.dataset.cancelTask);
      });
    });

    container.querySelectorAll('[data-retry-task]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.retryTask;
        const found = state.tasks.find((t) => t.id === id);
        state.tasks = state.tasks.filter((t) => t.id !== id);
        renderActiveTasks();
        if (found?.paramsSnapshot) {
          submitGeneration(found.paramsSnapshot);
        }
      });
    });

    container.querySelectorAll('[data-dismiss-task]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tasks = state.tasks.filter((t) => t.id !== btn.dataset.dismissTask);
        renderActiveTasks();
      });
    });
  }

  function updateTaskTimersDom() {
    const now = Date.now();
    for (const t of state.tasks) {
      if (t.status === 'running') {
        const el = document.querySelector(`[data-timer-for="${t.id}"]`);
        if (el) {
          el.textContent = `${((now - t.startedAt) / 1000).toFixed(1)}s`;
        }
      }
    }
    const activeStream = getActiveStream();
    if (activeStream) {
      const chatTimerEl = document.getElementById('chatStreamTimer');
      if (chatTimerEl) {
        chatTimerEl.textContent = `${((now - activeStream.startedAt) / 1000).toFixed(1)}s`;
      }
    }
    for (const st of Object.values(state.chatStreams)) {
      const secText = `${((now - st.startedAt) / 1000).toFixed(1)}s`;
      document.querySelectorAll(`[data-sidebar-timer="${st.sessionId}"]`).forEach((el) => {
        el.textContent = secText;
      });
    }
    for (const rTask of Object.values(state.rerollingBubbles)) {
      const secText = `${((now - rTask.startedAt) / 1000).toFixed(1)}s`;
      document.querySelectorAll(`[data-reroll-timer="${rTask.key}"]`).forEach((el) => {
        el.textContent = secText;
      });
      document.querySelectorAll(`[data-sidebar-reroll-timer="${rTask.sessionId}"]`).forEach((el) => {
        el.textContent = secText;
      });
    }
  }

  // ===========================================================================
  // Gallery & Sample Cards
  // ===========================================================================
  function bindGalleryEvents() {
    $('galleryFilterTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-tab');
      if (!btn) return;
      state.galleryFilter = btn.dataset.filter;
      document.querySelectorAll('.filter-tab').forEach((b) =>
        b.classList.toggle('active', b.dataset.filter === state.galleryFilter)
      );
      renderGallery();
    });

    $('galleryScopeSelect')?.addEventListener('change', (e) => {
      state.galleryScope = e.target.value || 'all';
      renderGallery();
    });

    $('gallerySearchInput').addEventListener('input', (e) => {
      state.gallerySearch = e.target.value;
      renderGallery();
    });

    document.querySelectorAll('.col-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.galleryCols = Number(btn.dataset.cols);
        document.querySelectorAll('.col-btn').forEach((b) =>
          b.classList.toggle('active', Number(b.dataset.cols) === state.galleryCols)
        );
        const grid = $('galleryGrid');
        grid.className = `gallery-grid cols-${state.galleryCols}`;
      });
    });

    $('clearHistoryBtn').addEventListener('click', async () => {
      const nonFavCount = state.history.filter((h) => !h.favorite).length;
      if (nonFavCount === 0) {
        showToast('没有可清理的未收藏记录', 'info');
        return;
      }
      if (!confirm(`确定清空画廊中 ${nonFavCount} 条未收藏的历史记录吗？（本地磁盘中的图片原文件仍会保留，已加星标收藏的作品不会受影响）`)) {
        return;
      }
      state.history = await api.clearGallery(false);
      renderGallery();
      showToast('已清理未收藏记录', 'success');
    });

    // Sample prompt quick-start cards
    document.querySelectorAll('.sample-card').forEach((card) => {
      card.addEventListener('click', () => {
        setCreationMode('generate');
        $('promptInput').value = card.dataset.prompt || '';
        $('promptCharCount').textContent = `${$('promptInput').value.length} 字`;
        if (card.dataset.bg === 'transparent') {
          $('backgroundSelect').value = 'transparent';
        }
        $('promptInput').focus();
        showToast('已填入示例提示词，点击左下角【立即生成图像】即可体验', 'info');
      });
    });
  }

  function renderGallery() {
    renderGalleryScopeOptions();
    $('countAll').textContent = state.history.length;
    $('countFav').textContent = state.history.filter((h) => h.favorite).length;

    const filtered = getFilteredHistory();
    const emptyEl = $('galleryEmptyState');
    const grid = $('galleryGrid');

    if (filtered.length === 0) {
      grid.innerHTML = '';
      emptyEl.classList.toggle('hidden', state.history.length > 0 && state.galleryFilter === 'all' && !state.gallerySearch);
      if (state.history.length > 0) {
        emptyEl.classList.add('hidden');
        grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;color:var(--text-muted);padding:60px 0;">未找到符合筛选条件的作品</div>`;
      } else {
        emptyEl.classList.remove('hidden');
      }
      return;
    }

    emptyEl.classList.add('hidden');
    grid.innerHTML = filtered
      .map((item, idx) => {
        const imgSrc = mediaUrlForPath(item.filePath);
        const shortModel = (item.model || '').replace(/^gw\//, '');
        return `
          <article class="art-card" data-id="${escapeHtml(item.id)}" data-idx="${idx}">
            <div class="art-thumb-wrap" data-open-lb="${idx}">
              <img src="${imgSrc}" alt="${escapeHtml(item.prompt)}" loading="lazy" />
              <div class="art-badges">
                <span class="art-tag">${escapeHtml(shortModel)}</span>
                ${item.mode === 'edit' ? '<span class="art-tag">改图</span>' : ''}
                ${item.isWorkspaceRedirect ? `<span class="art-tag" title="${escapeHtml(item.outputDir || '')}">工作区图库</span>` : ''}
              </div>
              <button class="art-fav-btn ${item.favorite ? 'favorited' : ''}" data-fav="${escapeHtml(item.id)}" title="收藏">
                ${item.favorite ? '★' : '☆'}
              </button>
              <div class="art-hover-bar">
                <button class="mini-act-btn" data-copy-img="${escapeHtml(item.id)}" title="复制图片到剪贴板">📋 复制</button>
                <button class="mini-act-btn" data-to-edit="${escapeHtml(item.id)}" title="作为参考图送入图生图">🎨 改图</button>
                <button class="mini-act-btn" data-reuse="${escapeHtml(item.id)}" title="复用提示词与参数">🔄 同款</button>
              </div>
            </div>
            <div class="art-meta">
              <div class="art-prompt" title="${escapeHtml(item.prompt)}">${escapeHtml(item.prompt)}</div>
              <div class="art-sub">
                <span>${escapeHtml(item.size || 'auto')} · ${((item.elapsedMs || 0) / 1000).toFixed(1)}s</span>
                <span>${formatDateTime(item.createdAt)}</span>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    // Delegate actions
    grid.querySelectorAll('[data-open-lb]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        openLightbox(Number(el.dataset.openLb));
      });
    });

    grid.querySelectorAll('[data-fav]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const updated = await api.toggleFavorite(btn.dataset.fav);
        if (updated) {
          const target = state.history.find((h) => h.id === updated.id);
          if (target) target.favorite = updated.favorite;
          renderGallery();
        }
      });
    });

    grid.querySelectorAll('[data-copy-img]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const item = state.history.find((h) => h.id === btn.dataset.copyImg);
        if (item) await copyRecordImage(item);
      });
    });

    grid.querySelectorAll('[data-to-edit]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const item = state.history.find((h) => h.id === btn.dataset.toEdit);
        if (item) await sendRecordToEdit(item, false);
      });
    });

    grid.querySelectorAll('[data-reuse]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const item = state.history.find((h) => h.id === btn.dataset.reuse);
        if (item) reuseRecordParams(item);
      });
    });
  }

  async function copyRecordImage(item) {
    try {
      const res = await api.copyImageToClipboard(item.filePath);
      showToast(`✅ ${res.message}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function sendRecordToEdit(item, openMaskImmediately = false) {
    try {
      const imgData = await api.readImageAsDataUrl(item.filePath);
      if (state.viewMode === 'chat') {
        state.chatAttachments = [{ ...imgData, id: `catt-${Date.now()}` }];
        state.chatMaskDataUrl = null;
        renderChatAttachmentStrip();
        if (openMaskImmediately) {
          openMaskEditor('chat');
        } else {
          showToast('已将该图片引用至底部对话输入框，输入修改指令即可改图', 'success');
          $('chatPromptInput').focus();
        }
        return;
      }

      state.referenceImages = [
        {
          ...imgData,
          id: `ref-${Date.now()}`
        }
      ];
      state.maskDataUrl = null;
      setCreationMode('edit');
      showToast('已将该作品载入左侧【图生图 / 重绘】参考图区', 'success');
      if (openMaskImmediately) {
        openMaskEditor('studio');
      } else {
        $('promptInput').focus();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function reuseRecordParams(item) {
    if (state.viewMode === 'chat') {
      $('chatPromptInput').value = item.prompt || '';
      autoResizeChatTextarea();
      if (item.model && Array.from($('chatModelSelect').options).some((o) => o.value === item.model)) {
        $('chatModelSelect').value = item.model;
      }
      showToast('已将该作品提示词填入底部对话输入框', 'success');
      $('chatPromptInput').focus();
      return;
    }

    $('promptInput').value = item.prompt || '';
    $('promptCharCount').textContent = `${$('promptInput').value.length} 字`;
    if (item.paramsSnapshot) {
      hydrateLastParams(item.paramsSnapshot);
    }
    if (item.model) {
      const sel = $('modelSelect');
      const existsInSelect = Array.from(sel.options).some((o) => o.value === item.model);
      if (existsInSelect) {
        state.useCustomModelInput = false;
        $('modelSelectWrap').classList.remove('hidden');
        $('customModelWrap').classList.add('hidden');
        $('toggleCustomModelBtn').textContent = '手填模型';
        sel.value = item.model;
      } else {
        state.useCustomModelInput = true;
        $('modelSelectWrap').classList.add('hidden');
        $('customModelWrap').classList.remove('hidden');
        $('toggleCustomModelBtn').textContent = '下拉选择';
        $('customModelInput').value = item.model;
      }
    }
    setCreationMode('generate');
    showToast('已复用该作品的提示词与参数设置', 'success');
  }

  // ===========================================================================
  // MODAL 1: Multi-Station & API Settings Center
  // ===========================================================================
  function bindSettingsModalEvents() {
    $('openSettingsBtn').addEventListener('click', () => openSettingsModal());
    $('closeSettingsModalBtn').addEventListener('click', () => closeSettingsModal());
    $('settingsModal').addEventListener('click', (e) => {
      if (e.target === $('settingsModal')) closeSettingsModal();
    });

    $('addNewStationBtn').addEventListener('click', () => {
      selectStationForEdit(null);
    });

    // Quick Import JSON / Text
    $('parseImportBtn').addEventListener('click', () => handleQuickImport());
    $('quickImportInput').addEventListener('paste', () => {
      setTimeout(() => {
        if ($('quickImportInput').value.trim().startsWith('{')) {
          handleQuickImport();
        }
      }, 40);
    });

    $('exportConnJsonBtn').addEventListener('click', () => {
      const url = $('stUrlInput').value.trim();
      const key = $('stKeyInput').value.trim();
      if (!url || !key) {
        showToast('请先填写站点 URL 与 API Key', 'error');
        return;
      }
      const exported = JSON.stringify({
        _type: 'newapi_channel_conn',
        key,
        url
      });
      navigator.clipboard.writeText(exported);
      showToast('已复制 NewAPI 连接串 JSON 到剪贴板', 'success');
    });

    // Live endpoint preview
    const updatePreview = () => {
      let raw = $('stUrlInput').value.trim().replace(/\\:/g, ':').replace(/\\\//g, '/');
      if (raw && !/^https?:\/\//i.test(raw)) {
        const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.)/i.test(raw);
        raw = (isLocal ? 'http://' : 'https://') + raw;
      }
      raw = raw.replace(/\/+$/, '').replace(/\/v1$/i, '');
      const base = raw || 'https://your-relay-site.com';
      const mode = $('stApiModeSelect').value;
      const customGen = $('stCustomGenPath').value.trim();
      const pathPart =
        mode === 'chat'
          ? '/v1/chat/completions'
          : customGen
            ? (customGen.startsWith('/') ? customGen : '/' + customGen)
            : '/v1/images/generations';
      $('endpointPreviewText').innerHTML = `实际请求端点：<code>${escapeHtml(base + pathPart)}</code>`;
    };

    $('stUrlInput').addEventListener('input', updatePreview);
    $('stApiModeSelect').addEventListener('change', updatePreview);
    $('stCustomGenPath').addEventListener('input', updatePreview);

    $('openStationWebBtn').addEventListener('click', () => {
      let u = $('stUrlInput').value.trim().replace(/\\:/g, ':');
      if (u && !/^https?:\/\//i.test(u)) {
        const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.)/i.test(u);
        u = (isLocal ? 'http://' : 'https://') + u;
      }
      if (u) api.openExternal(u);
    });

    $('toggleKeyVisBtn').addEventListener('click', () => {
      const inp = $('stKeyInput');
      const isPwd = inp.type === 'password';
      inp.type = isPwd ? 'text' : 'password';
      $('toggleKeyVisBtn').textContent = isPwd ? '隐藏' : '显示';
    });

    $('copyKeyBtn').addEventListener('click', () => {
      const val = $('stKeyInput').value.trim();
      if (!val) return;
      navigator.clipboard.writeText(val);
      showToast('API Key 已复制到剪贴板', 'success');
    });

    $('testStationBtn').addEventListener('click', () => testCurrentDraftStation());
    $('saveStationBtn').addEventListener('click', () => saveCurrentDraftStation({}));
    $('saveAsChatStationBtn').addEventListener('click', () =>
      saveCurrentDraftStation({ setAsChatStation: true })
    );
    $('saveAndActivateStationBtn').addEventListener('click', () =>
      saveCurrentDraftStation({ setActive: true })
    );
    $('deleteStationBtn').addEventListener('click', () => deleteCurrentEditingStation());

    $('roleChatStationSelect')?.addEventListener('change', async (e) => {
      state.config = await api.setChatStation(e.target.value);
      const cur = getActiveChatSession();
      if (cur && e.target.value) {
        const updated = await api.updateChatMeta(cur.id, { chatStationId: e.target.value });
        replaceSessionInState(updated);
      }
      renderStationsSidebar();
      renderAgentDualBar();
      renderChatContextBar();
      showToast('已更新默认聊天 / Agent 中转站', 'success');
    });

    $('roleImageStationSelect')?.addEventListener('change', async (e) => {
      state.config = await api.setActiveStation(e.target.value);
      const cur = getActiveChatSession();
      if (cur && e.target.value) {
        const updated = await api.updateChatMeta(cur.id, { imageStationId: e.target.value });
        replaceSessionInState(updated);
      }
      renderStationsSidebar();
      renderStationHeader();
      renderModelOptions(true);
      renderAgentDualBar();
      showToast('已更新生图引擎中转站', 'success');
    });

    // Output directory controls
    $('changeOutputDirBtn').addEventListener('click', async () => {
      const nextDir = await api.selectOutputDir();
      if (nextDir) {
        state.config.outputDir = nextDir;
        $('outputDirDisplay').textContent = nextDir;
        $('outputDirDisplay').title = nextDir;
        showToast('已更新本地默认保存目录', 'success');
      }
    });

    $('openOutputDirInModalBtn').addEventListener('click', () => api.openOutputDir());
  }

  function openSettingsModal() {
    $('settingsModal').classList.remove('hidden');
    $('outputDirDisplay').textContent = state.config?.outputDir || '';
    $('outputDirDisplay').title = state.config?.outputDir || '';
    const active = getActiveStation();
    selectStationForEdit(active?.id || null);
  }

  function closeSettingsModal() {
    $('settingsModal').classList.add('hidden');
  }

  function renderStationsSidebar() {
    const listEl = $('stationsList');
    const stations = state.config?.stations || [];
    const activeId = state.config?.activeStationId;
    const chatId = state.config?.chatStationId;

    renderDualRoleSelects();

    listEl.innerHTML = stations.length
      ? stations
          .map(
            (s) => `
        <div class="station-item ${s.id === state.editingStationId ? 'selected' : ''}" data-st-id="${escapeHtml(s.id)}">
          <div class="station-item-top">
            <span class="station-item-name">${escapeHtml(s.name)}</span>
            <div style="display:flex;gap:4px;">
              ${s.id === chatId ? '<span class="role-badge-chat">聊天站</span>' : ''}
              ${s.id === activeId ? '<span class="active-tag">生图站</span>' : ''}
            </div>
          </div>
          <div class="station-item-url">${escapeHtml(s.url)}</div>
        </div>
      `
          )
          .join('')
      : '<div style="padding:14px 10px;font-size:12px;color:var(--text-muted);text-align:center;">暂无已保存站点，请在右侧填写或粘贴连接串新增</div>';

    listEl.querySelectorAll('.station-item').forEach((el) => {
      el.addEventListener('click', () => {
        selectStationForEdit(el.dataset.stId);
      });
    });
  }

  function renderDualRoleSelects() {
    const chatSel = $('roleChatStationSelect');
    const imgSel = $('roleImageStationSelect');
    if (!chatSel || !imgSel) return;
    const stations = state.config?.stations || [];
    const activeId = state.config?.activeStationId || '';
    const chatId = state.config?.chatStationId || '';

    chatSel.innerHTML =
      `<option value="">跟随生图站 (${escapeHtml(getActiveStation()?.name || '默认')})</option>` +
      stations
        .map(
          (s) =>
            `<option value="${escapeHtml(s.id)}" ${s.id === chatId ? 'selected' : ''}>${escapeHtml(
              s.name
            )}${s.defaultChatModel ? ` · ${escapeHtml(s.defaultChatModel)}` : ''}</option>`
        )
        .join('');

    imgSel.innerHTML = stations.length
      ? stations
          .map(
            (s) =>
              `<option value="${escapeHtml(s.id)}" ${s.id === activeId ? 'selected' : ''}>${escapeHtml(
                s.name
              )}${s.defaultModel ? ` · ${escapeHtml(s.defaultModel)}` : ''}</option>`
          )
          .join('')
      : '<option value="">未配置站点</option>';
  }

  function selectStationForEdit(stationId) {
    state.editingStationId = stationId;
    state.draftCachedModels = [];
    $('testResultBox').classList.add('hidden');
    $('quickImportInput').value = '';

    const found = stationId
      ? state.config?.stations?.find((s) => s.id === stationId)
      : null;

    if ($('globalAgentPromptInput')) {
      $('globalAgentPromptInput').value = state.config?.defaultAgentSystemPrompt || '';
    }
    if ($('globalImagePresetPromptInput')) {
      $('globalImagePresetPromptInput').value = state.config?.defaultImagePresetPrompt || '';
    }

    if (found) {
      $('stNameInput').value = found.name || '';
      $('stUrlInput').value = found.url || '';
      $('stKeyInput').value = found.key || '';
      $('stApiModeSelect').value = found.apiMode || 'images';
      $('stTimeoutInput').value = found.timeoutSec || 180;
      $('stDefaultModelInput').value = found.defaultModel || 'gpt-image-1';
      $('stDefaultChatModelInput').value = found.defaultChatModel || '';
      $('stVisionSelect').value = found.supportsVision || 'auto';
      $('stToolsSelect').value = found.supportsTools || 'auto';
      if ($('stChatProtocolSelect')) {
        $('stChatProtocolSelect').value = found.chatProtocol || 'auto';
      }
      $('stCustomGenPath').value = found.customGenPath || '';
      $('stCustomEditPath').value = found.customEditPath || '';
      state.draftCachedModels = found.cachedModels || [];
      $('deleteStationBtn').classList.toggle('hidden', (state.config?.stations?.length || 0) <= 1);
    } else {
      $('stNameInput').value = '';
      $('stUrlInput').value = '';
      $('stKeyInput').value = '';
      $('stApiModeSelect').value = 'images';
      $('stTimeoutInput').value = 180;
      $('stDefaultModelInput').value = '';
      $('stDefaultChatModelInput').value = '';
      $('stVisionSelect').value = 'auto';
      $('stToolsSelect').value = 'auto';
      if ($('stChatProtocolSelect')) {
        $('stChatProtocolSelect').value = 'auto';
      }
      $('stCustomGenPath').value = '';
      $('stCustomEditPath').value = '';
      $('deleteStationBtn').classList.add('hidden');
    }

    $('stUrlInput').dispatchEvent(new Event('input'));
    renderStationsSidebar();
  }

  async function handleQuickImport() {
    const raw = $('quickImportInput').value.trim();
    if (!raw) {
      showToast('请先粘贴包含站点 URL 与 API Key 的配置字符串', 'error');
      return;
    }
    try {
      const parsed = await api.parseStationImport(raw);
      if (parsed.url) $('stUrlInput').value = parsed.url;
      if (parsed.key) $('stKeyInput').value = parsed.key;
      if (parsed.name && !$('stNameInput').value.trim()) {
        $('stNameInput').value = parsed.name;
      }
      $('stUrlInput').dispatchEvent(new Event('input'));
      showToast('⚡ 已成功识别并填入站点 URL 和 API Key！正在自动测试连接...', 'success');
      await testCurrentDraftStation();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function getDraftFromForm() {
    return {
      id: state.editingStationId || undefined,
      name: $('stNameInput').value.trim(),
      url: $('stUrlInput').value.trim(),
      key: $('stKeyInput').value.trim(),
      apiMode: $('stApiModeSelect').value,
      timeoutSec: Number($('stTimeoutInput').value) || 180,
      defaultModel: $('stDefaultModelInput').value.trim(),
      defaultChatModel: $('stDefaultChatModelInput').value.trim(),
      supportsVision: $('stVisionSelect').value,
      supportsTools: $('stToolsSelect').value,
      chatProtocol: $('stChatProtocolSelect')?.value || 'auto',
      customGenPath: $('stCustomGenPath').value.trim(),
      customEditPath: $('stCustomEditPath').value.trim()
    };
  }

  async function testCurrentDraftStation() {
    const draft = getDraftFromForm();
    const box = $('testResultBox');
    box.className = 'test-result-box';
    box.textContent = '⏳ 正在连接中转站验证密钥、查询余额与模型列表...';
    box.classList.remove('hidden');

    try {
      const { syncResult } = await api.syncStation({
        draft,
        persist: false
      });

      state.draftCachedModels = syncResult.models || [];

      if (syncResult.systemName && !$('stNameInput').value.trim()) {
        try {
          const host = new URL(draft.url.startsWith('http') ? draft.url : `https://${draft.url}`).host;
          $('stNameInput').value = `${syncResult.systemName} (${host})`;
        } catch (_) {
          $('stNameInput').value = syncResult.systemName;
        }
      }

      const topImgModel = syncResult.models.find((m) => m.isImage);
      if (topImgModel && !$('stDefaultModelInput').value.trim()) {
        $('stDefaultModelInput').value = topImgModel.id;
      }

      if (syncResult.recommendedChatModel && !$('stDefaultChatModelInput').value.trim()) {
        $('stDefaultChatModelInput').value = syncResult.recommendedChatModel;
      }

      const imgPreviewList = syncResult.models
        .filter((m) => m.isImage)
        .slice(0, 5)
        .map((m) => `${m.id}${m.priceText ? ` (${m.priceText})` : ''}`)
        .join('、');

      const chatPreviewList = syncResult.models
        .filter((m) => m.isChatCandidate)
        .slice(0, 6)
        .map((m) => m.id)
        .join('、');

      box.className = 'test-result-box ok';
      box.innerHTML = `
        <div><b>✅ 连接验证通过！</b> 响应延迟 <code>${syncResult.latencyMs}ms</code>${
          syncResult.systemName ? ` · 站点名称：<b>${escapeHtml(syncResult.systemName)}</b>` : ''
        }${
          syncResult.quota?.displayText ? ` · 账户可用余额：<b>${escapeHtml(syncResult.quota.displayText)}</b>` : ''
        }</div>
        <div style="margin-top:4px;">共获取 ${syncResult.totalModelCount} 个模型：聊天模型 <b>${syncResult.chatModelCount || 0}</b> 个（${escapeHtml(chatPreviewList || '无')}）；生图模型 <b>${syncResult.imageModelCount}</b> 个（${escapeHtml(imgPreviewList || '无')}）</div>
      `;
    } catch (err) {
      const msg = String(err?.message || err).replace(
        /^Error invoking remote method '[^']+': Error:\s*/i,
        ''
      );
      box.className = 'test-result-box err';
      box.textContent = `❌ 连接失败：${msg}`;
    }
  }

  async function saveCurrentDraftStation(roleOpts = {}) {
    const { setActive = false, setAsChatStation = false } =
      typeof roleOpts === 'boolean' ? { setActive: roleOpts } : roleOpts;
    try {
      const draft = getDraftFromForm();
      const payload = {
        ...draft,
        setActive,
        setAsChatStation
      };
      if (state.draftCachedModels?.length) {
        payload.cachedModels = state.draftCachedModels;
      }
      if ($('globalAgentPromptInput') || $('globalImagePresetPromptInput')) {
        const globalPatch = {};
        if ($('globalAgentPromptInput')) {
          globalPatch.defaultAgentSystemPrompt = $('globalAgentPromptInput').value;
        }
        if ($('globalImagePresetPromptInput')) {
          globalPatch.defaultImagePresetPrompt = $('globalImagePresetPromptInput').value;
        }
        await api.saveConfig(globalPatch);
      }
      const { station, config } = await api.upsertStation(payload);
      state.config = config;
      state.editingStationId = station.id;

      // Sync active session to newly selected chat/image station if explicitly assigned
      const curChat = getActiveChatSession();
      if (curChat && setAsChatStation) {
        const updated = await api.updateChatMeta(curChat.id, {
          chatStationId: station.id,
          chatModel: station.defaultChatModel || curChat.chatModel
        });
        replaceSessionInState(updated);
      }
      if (curChat && setActive) {
        const updated = await api.updateChatMeta(curChat.id, {
          imageStationId: station.id,
          model: station.defaultModel || curChat.model
        });
        replaceSessionInState(updated);
      }

      renderStationsSidebar();
      renderStationHeader();
      renderModelOptions(setActive);
      renderStudioPresetPill();
      renderAgentDualBar();
      renderChatContextBar();
      renderWorkspaceDrawer();

      if (setAsChatStation) {
        showToast(`已保存并设为【聊天 / Agent 中转站】：${station.name}`, 'success');
        closeSettingsModal();
      } else if (setActive) {
        showToast(`已保存并设为【生图引擎中转站】：${station.name}`, 'success');
        closeSettingsModal();
        syncActiveStation(true);
      } else {
        showToast(`站点【${station.name}】配置已保存`, 'success');
      }
    } catch (err) {
      const msg = String(err?.message || err).replace(
        /^Error invoking remote method '[^']+': Error:\s*/i,
        ''
      );
      showToast(msg, 'error');
    }
  }

  async function deleteCurrentEditingStation() {
    if (!state.editingStationId) return;
    const target = state.config?.stations?.find((s) => s.id === state.editingStationId);
    if (!confirm(`确定要删除站点【${target?.name || ''}】吗？`)) return;

    try {
      state.config = await api.deleteStation(state.editingStationId);
      renderStationHeader();
      renderModelOptions();
      selectStationForEdit(state.config.activeStationId);
      showToast('站点已删除', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ===========================================================================
  // MODAL 2: Lightbox Viewer
  // ===========================================================================
  function bindLightboxEvents() {
    $('closeLightboxBtn').addEventListener('click', closeLightbox);
    $('lightboxModal').addEventListener('click', (e) => {
      if (e.target === $('lightboxModal')) closeLightbox();
    });

    $('lbPrevBtn').addEventListener('click', () => stepLightbox(-1));
    $('lbNextBtn').addEventListener('click', () => stepLightbox(1));

    $('lbZoomInBtn').addEventListener('click', () => setLightboxZoom(state.lbScale * 1.25));
    $('lbZoomOutBtn').addEventListener('click', () => setLightboxZoom(state.lbScale / 1.25));
    $('lbZoomResetBtn').addEventListener('click', () => resetLightboxTransform());

    const wrap = $('lbCanvasWrap');
    wrap.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        setLightboxZoom(state.lbScale * factor);
      },
      { passive: false }
    );

    let dragging = false;
    let startX = 0;
    let startY = 0;
    wrap.addEventListener('mousedown', (e) => {
      dragging = true;
      startX = e.clientX - state.lbPanX;
      startY = e.clientY - state.lbPanY;
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      state.lbPanX = e.clientX - startX;
      state.lbPanY = e.clientY - startY;
      applyLightboxTransform();
    });
    window.addEventListener('mouseup', () => {
      dragging = false;
    });

    $('lbCopyPromptBtn').addEventListener('click', () => {
      const item = getFilteredHistory()[state.lightboxIndex];
      if (!item) return;
      navigator.clipboard.writeText(item.prompt || '');
      showToast('提示词已复制到剪贴板', 'success');
    });

    $('lbCopyImgBtn').addEventListener('click', async () => {
      const item = getFilteredHistory()[state.lightboxIndex];
      if (item) await copyRecordImage(item);
    });

    $('lbToEditBtn').addEventListener('click', async () => {
      const item = getFilteredHistory()[state.lightboxIndex];
      if (!item) return;
      closeLightbox();
      await sendRecordToEdit(item, false);
    });

    $('lbToMaskBtn').addEventListener('click', async () => {
      const item = getFilteredHistory()[state.lightboxIndex];
      if (!item) return;
      closeLightbox();
      await sendRecordToEdit(item, true);
    });

    $('lbReuseParamsBtn').addEventListener('click', () => {
      const item = getFilteredHistory()[state.lightboxIndex];
      if (!item) return;
      closeLightbox();
      reuseRecordParams(item);
    });

    $('lbSaveAsBtn').addEventListener('click', async () => {
      const item = getFilteredHistory()[state.lightboxIndex];
      if (!item) return;
      const res = await api.saveImageAs(item.filePath);
      if (res.saved) showToast(`已另存至: ${res.targetPath}`, 'success');
    });

    $('lbShowFolderBtn').addEventListener('click', () => {
      const item = getFilteredHistory()[state.lightboxIndex];
      if (item) api.showInFolder(item.filePath);
    });

    $('lbDeleteBtn').addEventListener('click', async () => {
      const list = getFilteredHistory();
      const item = list[state.lightboxIndex];
      if (!item) return;
      if (!confirm('确定从画廊删除该作品记录吗？（同时删除本地图片文件）')) return;
      await api.deleteGalleryItem(item.id, true);
      state.history = state.history.filter((h) => h.id !== item.id);
      renderGallery();
      const nextList = getFilteredHistory();
      if (nextList.length === 0) {
        closeLightbox();
      } else {
        openLightbox(Math.min(state.lightboxIndex, nextList.length - 1));
      }
      showToast('已删除该作品', 'info');
    });
  }

  function openLightbox(idx) {
    const list = getFilteredHistory();
    if (idx < 0 || idx >= list.length) return;
    state.lightboxIndex = idx;
    const item = list[idx];

    resetLightboxTransform();
    $('lbImage').src = mediaUrlForPath(item.filePath);
    $('lbPromptText').textContent = item.prompt || '';

    if (item.revisedPrompt) {
      $('lbRevisedSection').classList.remove('hidden');
      $('lbRevisedText').textContent = item.revisedPrompt;
    } else {
      $('lbRevisedSection').classList.add('hidden');
    }

    $('lbSpecsGrid').innerHTML = `
      <div class="spec-box"><span>模型</span><b>${escapeHtml(item.model || '-')}</b></div>
      <div class="spec-box"><span>中转站点</span><b>${escapeHtml(item.stationName || '-')}</b></div>
      <div class="spec-box"><span>尺寸与模式</span><b>${escapeHtml(item.size || 'auto')} (${item.mode === 'edit' ? '图生图' : '文生图'})</b></div>
      <div class="spec-box"><span>画质与背景</span><b>${escapeHtml(item.quality || 'auto')} / ${escapeHtml(item.background || 'auto')}</b></div>
      <div class="spec-box"><span>文件体积</span><b>${escapeHtml((item.ext || 'png').toUpperCase())} · ${formatBytes(item.byteLength)}</b></div>
      <div class="spec-box"><span>生成耗时</span><b>${((item.elapsedMs || 0) / 1000).toFixed(2)}s</b></div>
    `;

    $('lightboxModal').classList.remove('hidden');
  }

  function closeLightbox() {
    $('lightboxModal').classList.add('hidden');
    state.lightboxIndex = -1;
  }

  function stepLightbox(delta) {
    const list = getFilteredHistory();
    if (!list.length) return;
    const next = (state.lightboxIndex + delta + list.length) % list.length;
    openLightbox(next);
  }

  function setLightboxZoom(nextScale) {
    state.lbScale = Math.max(0.25, Math.min(6, nextScale));
    applyLightboxTransform();
  }

  function resetLightboxTransform() {
    state.lbScale = 1;
    state.lbPanX = 0;
    state.lbPanY = 0;
    applyLightboxTransform();
  }

  function applyLightboxTransform() {
    $('lbImage').style.transform = `translate(${state.lbPanX}px, ${state.lbPanY}px) scale(${state.lbScale})`;
    $('lbZoomLabel').textContent = `${Math.round(state.lbScale * 100)}%`;
  }

  // ===========================================================================
  // MODAL 3: Interactive Inpainting Mask Painter
  // ===========================================================================
  function bindMaskEditorEvents() {
    const paintCanvas = $('maskPaintCanvas');
    const ctx = paintCanvas.getContext('2d');

    $('closeMaskModalBtn').addEventListener('click', closeMaskEditor);
    $('cancelMaskBtn').addEventListener('click', closeMaskEditor);

    $('maskBrushBtn').addEventListener('click', () => {
      state.maskTool = 'brush';
      $('maskBrushBtn').classList.add('active');
      $('maskEraserBtn').classList.remove('active');
    });

    $('maskEraserBtn').addEventListener('click', () => {
      state.maskTool = 'eraser';
      $('maskEraserBtn').classList.add('active');
      $('maskBrushBtn').classList.remove('active');
    });

    $('maskBrushSize').addEventListener('input', (e) => {
      state.maskBrushRadius = Number(e.target.value);
      $('maskBrushSizeVal').textContent = `${state.maskBrushRadius}px`;
    });

    $('maskUndoBtn').addEventListener('click', () => {
      if (state.maskUndoStack.length === 0) return;
      const prevImgData = state.maskUndoStack.pop();
      ctx.putImageData(prevImgData, 0, 0);
    });

    $('maskResetBtn').addEventListener('click', () => {
      pushMaskUndo();
      ctx.clearRect(0, 0, paintCanvas.width, paintCanvas.height);
    });

    const getCanvasCoords = (e) => {
      const rect = paintCanvas.getBoundingClientRect();
      const scaleX = paintCanvas.width / rect.width;
      const scaleY = paintCanvas.height / rect.height;
      return {
        x: (e.clientX - rect.left) * scaleX,
        y: (e.clientY - rect.top) * scaleY,
        scale: (scaleX + scaleY) / 2
      };
    };

    const strokeSegment = (fromPt, toPt) => {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = state.maskBrushRadius * (toPt.scale || 1);
      if (state.maskTool === 'eraser') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.strokeStyle = 'rgba(0,0,0,1)';
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = '#ec4899';
      }
      ctx.beginPath();
      ctx.moveTo(fromPt.x, fromPt.y);
      ctx.lineTo(toPt.x, toPt.y);
      ctx.stroke();
      ctx.restore();
    };

    paintCanvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      pushMaskUndo();
      state.maskDrawing = true;
      const pt = getCanvasCoords(e);
      state.maskLastPt = pt;
      strokeSegment(pt, pt);
    });

    window.addEventListener('mousemove', (e) => {
      if (!state.maskDrawing) return;
      const pt = getCanvasCoords(e);
      strokeSegment(state.maskLastPt || pt, pt);
      state.maskLastPt = pt;
    });

    window.addEventListener('mouseup', () => {
      state.maskDrawing = false;
      state.maskLastPt = null;
    });

    $('applyMaskBtn').addEventListener('click', () => {
      exportOpenAiMaskPng();
    });
  }

  function pushMaskUndo() {
    const paintCanvas = $('maskPaintCanvas');
    const ctx = paintCanvas.getContext('2d');
    if (!paintCanvas.width || !paintCanvas.height) return;
    state.maskUndoStack.push(ctx.getImageData(0, 0, paintCanvas.width, paintCanvas.height));
    if (state.maskUndoStack.length > 20) {
      state.maskUndoStack.shift();
    }
  }

  function openMaskEditor(targetMode = 'studio') {
    state.maskTarget = targetMode === 'chat' ? 'chat' : 'studio';
    const firstRef =
      state.maskTarget === 'chat' ? state.chatAttachments[0] : state.referenceImages[0];
    const existingMaskUrl =
      state.maskTarget === 'chat' ? state.chatMaskDataUrl : state.maskDataUrl;

    if (!firstRef || !firstRef.dataUrl) {
      showToast('请先添加至少 1 张参考图', 'error');
      return;
    }

    const baseCanvas = $('maskBaseCanvas');
    const paintCanvas = $('maskPaintCanvas');
    const baseCtx = baseCanvas.getContext('2d');
    const paintCtx = paintCanvas.getContext('2d');

    const img = new Image();
    img.onload = () => {
      baseCanvas.width = img.naturalWidth;
      baseCanvas.height = img.naturalHeight;
      paintCanvas.width = img.naturalWidth;
      paintCanvas.height = img.naturalHeight;

      baseCtx.clearRect(0, 0, img.naturalWidth, img.naturalHeight);
      baseCtx.drawImage(img, 0, 0);

      paintCtx.clearRect(0, 0, img.naturalWidth, img.naturalHeight);
      state.maskUndoStack = [];

      // Restore previously painted mask strokes if user clicked "重画" (re-edit mask)
      if (existingMaskUrl) {
        const prevMaskImg = new Image();
        prevMaskImg.onload = () => {
          const tmp = document.createElement('canvas');
          tmp.width = img.naturalWidth;
          tmp.height = img.naturalHeight;
          const tmpCtx = tmp.getContext('2d');
          tmpCtx.drawImage(prevMaskImg, 0, 0, tmp.width, tmp.height);
          const maskPixels = tmpCtx.getImageData(0, 0, tmp.width, tmp.height);
          const restoreData = paintCtx.createImageData(tmp.width, tmp.height);
          for (let i = 0; i < maskPixels.data.length; i += 4) {
            if (maskPixels.data[i + 3] < 128) {
              restoreData.data[i] = 236;
              restoreData.data[i + 1] = 72;
              restoreData.data[i + 2] = 153;
              restoreData.data[i + 3] = 255;
            }
          }
          paintCtx.putImageData(restoreData, 0, 0);
        };
        prevMaskImg.src = existingMaskUrl;
      }

      $('maskModal').classList.remove('hidden');
    };
    img.src = firstRef.dataUrl;
  }

  function closeMaskEditor() {
    $('maskModal').classList.add('hidden');
  }

  function exportOpenAiMaskPng() {
    const paintCanvas = $('maskPaintCanvas');
    const w = paintCanvas.width;
    const h = paintCanvas.height;
    const paintData = paintCanvas.getContext('2d').getImageData(0, 0, w, h).data;

    let hasPaintedPixel = false;
    for (let i = 3; i < paintData.length; i += 4) {
      if (paintData[i] > 10) {
        hasPaintedPixel = true;
        break;
      }
    }

    if (!hasPaintedPixel) {
      if (state.maskTarget === 'chat') {
        state.chatMaskDataUrl = null;
        renderChatAttachmentStrip();
      } else {
        state.maskDataUrl = null;
        renderReferenceSection();
      }
      closeMaskEditor();
      showToast('未检测到涂抹区域，已清除局部蒙版', 'info');
      return;
    }

    const outCanvas = document.createElement('canvas');
    outCanvas.width = w;
    outCanvas.height = h;
    const outCtx = outCanvas.getContext('2d');
    outCtx.fillStyle = 'rgba(0, 0, 0, 1)';
    outCtx.fillRect(0, 0, w, h);
    outCtx.globalCompositeOperation = 'destination-out';
    outCtx.drawImage(paintCanvas, 0, 0);

    const exportedDataUrl = outCanvas.toDataURL('image/png');
    if (state.maskTarget === 'chat') {
      state.chatMaskDataUrl = exportedDataUrl;
      renderChatAttachmentStrip();
      closeMaskEditor();
      showToast('✅ 已为对话附带局部重绘蒙版！直接输入修改指令按 Enter 发送即可', 'success');
      $('chatPromptInput').focus();
    } else {
      state.maskDataUrl = exportedDataUrl;
      renderReferenceSection();
      closeMaskEditor();
      showToast('✅ 已应用局部重绘蒙版！生成时将仅重绘你涂抹的区域', 'success');
    }
  }

  // ===========================================================================
  // Web-Style Multi-Turn Conversational Image Studio
  // ===========================================================================
  function setViewMode(view, persist = true) {
    state.viewMode = view === 'studio' ? 'studio' : 'chat';
    document.querySelectorAll('#topViewSwitcher .top-view-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === state.viewMode);
    });
    $('chatWorkspace').classList.toggle('hidden', state.viewMode !== 'chat');
    $('studioWorkspace').classList.toggle('hidden', state.viewMode !== 'studio');

    if (state.viewMode === 'studio') {
      renderStudioPresetPill();
      renderGallery();
    } else {
      renderActiveChat();
    }

    if (persist) {
      api.saveConfig({ lastViewMode: state.viewMode }).catch(() => {});
    }
  }

  function renderStudioPresetPill() {
    const pill = $('studioPresetPill');
    if (!pill) return;
    const globalPreset = String(state.config?.defaultImagePresetPrompt || '').trim();
    pill.classList.toggle('hidden', !globalPreset);
    if (globalPreset) {
      pill.classList.toggle('off', !state.studioUseGlobalPreset);
      pill.textContent = state.studioUseGlobalPreset ? '全局预设: 开' : '全局预设: 关';
      pill.title = state.studioUseGlobalPreset
        ? `点击关闭本次生图叠加全局预设（仅发往生图模型）：\n${globalPreset}`
        : `点击开启本次生图叠加全局预设：\n${globalPreset}`;
    }
  }

  function getSessionActiveReroll(sessionId) {
    if (!sessionId) return null;
    for (const rTask of Object.values(state.rerollingBubbles)) {
      if (rTask.sessionId === sessionId) return rTask;
    }
    return null;
  }

  function getActiveChatSession() {
    return state.chats.find((c) => c.id === state.activeChatId) || state.chats[0] || null;
  }

  function renderChatModelOptions(preferStationDefault = false) {
    const activeSt = getActiveStation();
    const curChat = getActiveChatSession();
    const imgStation = getSessionImageStation(curChat) || activeSt;
    const stations = state.config?.stations || [];
    const sel = $('chatModelSelect');
    if (!sel) return;

    // Populate per-session Image Station selectors in both Agent and Direct bars
    const stationOptsHtml = stations.length
      ? stations
          .map(
            (s) =>
              `<option value="${escapeHtml(s.id)}" ${
                s.id === imgStation?.id ? 'selected' : ''
              }>${escapeHtml(s.name)}</option>`
          )
          .join('')
      : '<option value="">未配置生图站</option>';
    if ($('agentImageStationSelect')) $('agentImageStationSelect').innerHTML = stationOptsHtml;
    if ($('directImageStationSelect')) $('directImageStationSelect').innerHTML = stationOptsHtml;

    const prevVal = preferStationDefault
      ? (imgStation?.defaultModel || '')
      : (curChat?.model || imgStation?.defaultModel || '');

    const cached = Array.isArray(imgStation?.cachedModels) ? imgStation.cachedModels : [];
    let list = state.chatShowAllModels ? cached : cached.filter((m) => m.isImage);
    if (list.length === 0) {
      const fallbackIds = Array.from(new Set([imgStation?.defaultModel, 'gpt-image-1'].filter(Boolean)));
      list = cached.length > 0
        ? cached
        : fallbackIds.map((id) => ({ id, isImage: true, priceText: '' }));
    }

    // Ensure curChat.model is always visible in dropdown even if custom
    if (prevVal && !list.some((m) => m.id === prevVal) && !preferStationDefault) {
      list = [{ id: prevVal, isImage: true, priceText: '' }, ...list];
    }

    const optionsHtml = list
      .map((m) => {
        const suffix = m.priceText ? ` · ${m.priceText}` : m.isImage ? '' : ' [对话]';
        return `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}${escapeHtml(suffix)}</option>`;
      })
      .join('');

    sel.innerHTML = optionsHtml;

    const imgOnlyList = cached.filter((m) => m.isImage);
    const agentImgList = imgOnlyList.length ? imgOnlyList : list;
    const agentImgSel = $('agentImageModelSelect');
    if (agentImgSel) {
      const imgListFinal =
        prevVal && !agentImgList.some((m) => m.id === prevVal)
          ? [{ id: prevVal, isImage: true, priceText: '' }, ...agentImgList]
          : agentImgList;
      agentImgSel.innerHTML = imgListFinal
        .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}${m.priceText ? ` · ${escapeHtml(m.priceText)}` : ''}</option>`)
        .join('');
    }

    const chosen = list.some((m) => m.id === prevVal)
      ? prevVal
      : imgStation?.defaultModel && list.some((m) => m.id === imgStation.defaultModel)
        ? imgStation.defaultModel
        : list[0]?.id || '';

    if (chosen) {
      sel.value = chosen;
      if (agentImgSel && Array.from(agentImgSel.options).some((o) => o.value === chosen)) {
        agentImgSel.value = chosen;
      }
      if ($('agentImageModelCustomInput') && state.agentImageCustomMode) {
        $('agentImageModelCustomInput').value = chosen;
      }
    }

    renderAgentDualBar();
  }

  function renderAgentDualBar() {
    const session = getActiveChatSession();
    const stations = state.config?.stations || [];
    const stSel = $('agentChatStationSelect');
    const modSel = $('agentChatModelSelect');
    const customInp = $('agentChatModelCustomInput');
    if (!stSel || !modSel) return;

    const activeChatSt = getChatStation(session);
    stSel.innerHTML = stations.length
      ? stations
          .map(
            (s) =>
              `<option value="${escapeHtml(s.id)}" ${
                s.id === activeChatSt?.id ? 'selected' : ''
              }>${escapeHtml(s.name)}</option>`
          )
          .join('')
      : '<option value="">未配置聊天站</option>';

    const cached = Array.isArray(activeChatSt?.cachedModels) ? activeChatSt.cachedModels : [];
    let chatCandidates = cached
      .filter((m) => m.isChatCandidate || (!m.isImage && !/embed|whisper|tts|moderation/i.test(m.id)))
      .sort((a, b) => (b.chatRank || 0) - (a.chatRank || 0) || a.id.localeCompare(b.id));
    if (chatCandidates.length === 0) {
      chatCandidates = cached;
    }

    const targetChatModel =
      session?.chatModel ||
      activeChatSt?.defaultChatModel ||
      state.config?.defaultChatModel ||
      chatCandidates[0]?.id ||
      '';

    if (targetChatModel && !chatCandidates.some((m) => m.id === targetChatModel)) {
      chatCandidates = [{ id: targetChatModel }, ...chatCandidates];
    }

    modSel.innerHTML = chatCandidates.length
      ? chatCandidates
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}</option>`)
          .join('')
      : '<option value="">请点右侧 ✎ 手填或 ↻ 同步</option>';

    if (targetChatModel && chatCandidates.some((m) => m.id === targetChatModel)) {
      modSel.value = targetChatModel;
    }
    if (customInp && state.agentChatCustomMode) {
      customInp.value = targetChatModel;
    }
  }

  function applyChatModeUI(mode) {
    const isAgent = mode !== 'direct_image';
    document.querySelectorAll('#chatModeSwitch .chat-mode-pill').forEach((b) => {
      b.classList.toggle('active', b.dataset.chatMode === (isAgent ? 'agent' : 'direct_image'));
    });
    $('agentModelControls').classList.toggle('hidden', !isAgent);
    $('directModelControls').classList.toggle('hidden', isAgent);
  }

  async function refreshWorkspaceTreeForActive() {
    const session = getActiveChatSession();
    if (!session) return;
    try {
      const [tree, skillData] = await Promise.all([
        api.getWorkspaceTree(session.id),
        api.listSessionSkills(session.id)
      ]);
      state.workspaceTree = tree || { workspaces: [], uploadedFiles: [], generatedImages: [] };
      state.sessionSkills = skillData?.skills || [];
      state.globalSkillDirs = skillData?.globalSkillDirs || [];
      state.sessionSkillDirs = skillData?.sessionSkillDirs || [];
    } catch (_) {
      state.workspaceTree = { workspaces: [], uploadedFiles: [], generatedImages: [] };
      state.sessionSkills = [];
    }
    renderChatContextBar();
    renderWorkspaceDrawer();
  }

  function renderChatContextBar() {
    const barEl = $('contextBarChips');
    const badgeEl = $('workspaceBadgeCount');
    const cfgChatBtn = $('quickConfigChatStationBtn');
    const session = getActiveChatSession();
    if (!barEl || !session) return;

    const wsList = state.workspaceTree?.workspaces || [];
    const upFiles = state.workspaceTree?.uploadedFiles || [];
    const activeSkillsCount = (state.sessionSkills || []).filter((s) => s.enabled && !s.isEmpty).length;
    const totalSkillsCount = (state.sessionSkills || []).length;
    const totalCount = wsList.length + upFiles.length + totalSkillsCount;
    if (badgeEl) badgeEl.textContent = String(totalCount);

    const hasSeparateChatSt = Boolean(state.config?.chatStationId || session.chatStationId);
    if (cfgChatBtn) {
      cfgChatBtn.classList.toggle('hidden', hasSeparateChatSt);
    }

    const chips = [];
    for (const ws of wsList) {
      chips.push(`
        <span class="ctx-chip ws" data-open-ws="${escapeHtml(ws.dirPath)}" title="已挂载本机目录: ${escapeHtml(ws.dirPath)}（点击打开文件夹）">
          <span>目录: ${escapeHtml(ws.alias)}</span>
          <button type="button" class="ctx-chip-x" data-unmount-ws="${escapeHtml(ws.dirPath)}" title="取消挂载">✕</button>
        </span>
      `);
    }

    if (totalSkillsCount > 0) {
      chips.push(
        `<span class="ctx-chip skill" id="ctxSkillsSummaryBtn" title="点击打开右侧面板管理 Agent Skills（已激活 ${activeSkillsCount} / 共发现 ${totalSkillsCount}）">Skills ${activeSkillsCount}/${totalSkillsCount}</span>`
      );
    }

    if (session.outputDirOverride) {
      const parts = session.outputDirOverride.replace(/\\/g, '/').split('/').filter(Boolean);
      const shortOut = parts.slice(-2).join('/') || session.outputDirOverride;
      chips.push(
        `<span class="ctx-chip gallery" id="ctxGalleryRedirectBtn" title="本会话生图输出已重定向至: ${escapeHtml(session.outputDirOverride)}（点击打开文件夹）">图库 → ${escapeHtml(shortOut)}</span>`
      );
    } else if (wsList.length > 0) {
      chips.push(
        `<span class="ctx-chip" id="ctxGalleryDefaultBtn" style="cursor:pointer;" title="当前使用默认全局图库，点击打开右侧面板一键重定向至工作区目录">图库: 默认 (可重定向至工作区)</span>`
      );
    }

    const sessionPresetEnabled = session.imagePresetEnabled !== false;
    const sessionPreset = sessionPresetEnabled ? String(session.imagePresetPrompt || '').trim() : '';
    const globalPreset = !session.disableGlobalImagePreset
      ? String(state.config?.defaultImagePresetPrompt || '').trim()
      : '';
    if (sessionPreset || globalPreset) {
      const combinedPreview = [globalPreset, sessionPreset].filter(Boolean).join(' / ');
      const shortPreset =
        combinedPreview.length > 18 ? `${combinedPreview.slice(0, 18)}…` : combinedPreview;
      chips.push(
        `<span class="ctx-chip preset" id="ctxImagePresetBtn" title="仅发往生图模型（不发给对话模型），点击管理或开关：\n${escapeHtml(
          combinedPreview
        )}">生图预设: ${escapeHtml(shortPreset)}</span>`
      );
    }

    const docCount = upFiles.filter((f) => f.kind !== 'image').length;
    const imgCount = upFiles.filter((f) => f.kind === 'image').length;
    if (docCount > 0 || imgCount > 0) {
      chips.push(
        `<span class="ctx-chip" id="ctxFilesSummaryBtn" style="cursor:pointer;" title="点击展开右侧工作区面板查看全部上传文件">${
          docCount ? `世界书/文档 ${docCount}` : ''
        }${docCount && imgCount ? ' · ' : ''}${imgCount ? `参考图 ${imgCount}` : ''}</span>`
      );
    }

    if (chips.length === 0) {
      chips.push(
        '<span style="color:var(--text-muted);">未挂载本机目录或文件（可将文件夹、世界书 JSON/TXT/DOCX 或参考图直接拖入聊天窗口）</span>'
      );
    }

    barEl.innerHTML = chips.join('');

    barEl.querySelectorAll('[data-open-ws]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        api.openWorkspaceFolder(el.dataset.openWs);
      });
    });

    barEl.querySelectorAll('[data-unmount-ws]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const out = await api.removeWorkspaceFolder(session.id, btn.dataset.unmountWs);
        replaceSessionInState(out.session);
        state.workspaceTree = out.tree;
        await refreshWorkspaceTreeForActive();
        renderChatSidebar();
        showToast(
          out.resetOutputRedirect ? '已移除挂载目录，图库路径已恢复为默认目录' : '已移除挂载目录',
          'info'
        );
      });
    });

    const openDrawerHandler = () => {
      state.workspaceDrawerOpen = true;
      $('workspaceDrawer').classList.remove('collapsed');
      $('toggleWorkspaceDrawerBtn')?.classList.add('active');
      renderWorkspaceDrawer();
    };
    $('ctxFilesSummaryBtn')?.addEventListener('click', openDrawerHandler);
    $('ctxSkillsSummaryBtn')?.addEventListener('click', openDrawerHandler);
    $('ctxImagePresetBtn')?.addEventListener('click', () => {
      openDrawerHandler();
      setTimeout(() => {
        $('wsImagePresetSection')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        $('wsImagePresetPromptInput')?.focus();
      }, 60);
    });
    $('ctxGalleryRedirectBtn')?.addEventListener('click', () => {
      api.openDirPath(session.outputDirOverride);
    });
    $('ctxGalleryDefaultBtn')?.addEventListener('click', () => {
      openDrawerHandler();
      setTimeout(() => {
        $('wsOutputRedirectBox')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        $('wsOutputRedirectSelect')?.focus();
      }, 60);
    });
  }

  function renderSkillsPanel(session) {
    const dirsEl = $('wsImportedSkillDirsList');
    const listEl = $('wsSkillsList');
    if (!dirsEl || !listEl || !session) return;

    const dirPills = [];
    for (const d of state.globalSkillDirs || []) {
      const label = d.replace(/\\/g, '/').split('/').filter(Boolean).pop() || d;
      dirPills.push(`
        <span class="ws-imported-dir-pill" title="全局导入目录: ${escapeHtml(d)}">
          <span>全局: ${escapeHtml(label)}</span>
          <button type="button" class="ctx-chip-x" data-rm-skill-dir="${escapeHtml(d)}" data-rm-skill-scope="global" title="移除导入目录">✕</button>
        </span>
      `);
    }
    for (const d of state.sessionSkillDirs || []) {
      const label = d.replace(/\\/g, '/').split('/').filter(Boolean).pop() || d;
      dirPills.push(`
        <span class="ws-imported-dir-pill" title="本会话导入目录: ${escapeHtml(d)}">
          <span>会话: ${escapeHtml(label)}</span>
          <button type="button" class="ctx-chip-x" data-rm-skill-dir="${escapeHtml(d)}" data-rm-skill-scope="session" title="移除导入目录">✕</button>
        </span>
      `);
    }
    dirsEl.innerHTML = dirPills.join('');

    dirsEl.querySelectorAll('[data-rm-skill-dir]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api.removeSkillDir(btn.dataset.rmSkillScope, session.id, btn.dataset.rmSkillDir);
        if (res.config) state.config = res.config;
        if (res.session) replaceSessionInState(res.session);
        state.sessionSkills = res.skills || [];
        state.globalSkillDirs = res.globalSkillDirs || [];
        state.sessionSkillDirs = res.sessionSkillDirs || [];
        renderChatContextBar();
        renderSkillsPanel(getActiveChatSession());
        showToast('已移除 Skills 目录', 'info');
      });
    });

    const skills = state.sessionSkills || [];
    if (skills.length === 0) {
      listEl.innerHTML =
        '<div class="ws-empty-note">未发现 Skill。可在挂载工作区下放 <code>.agent/Skills.md</code> 或 <code>.agent/skills/&lt;名称&gt;/SKILL.md</code>，或点右上角直接导入 Skills 目录。</div>';
      return;
    }

    listEl.innerHTML = skills
      .map((sk) => {
        const srcTag = sk.source === 'workspace' ? '工作区' : sk.source === 'session_dir' ? '会话' : '全局';
        const sizeBadge = sk.isEmpty
          ? '<span class="ws-skill-badge empty">待填写</span>'
          : `<span class="ws-skill-badge">${sk.charCount >= 1000 ? `${(sk.charCount / 1000).toFixed(1)}k字` : `${sk.charCount}字`}</span>`;
        return `
          <div class="ws-skill-row ${sk.enabled ? '' : 'disabled'}" title="${escapeHtml(sk.filePath)}">
            <input type="checkbox" class="ws-skill-check" data-toggle-skill="${escapeHtml(sk.id)}" ${sk.enabled ? 'checked' : ''} />
            <div class="ws-skill-body">
              <div class="ws-skill-top">
                <span class="ws-skill-name">${escapeHtml(sk.name)}</span>
                <div class="ws-skill-badges">
                  <span class="ws-skill-badge ${sk.source === 'workspace' ? 'ws' : ''}">${srcTag}</span>
                  ${sizeBadge}
                  <button type="button" class="text-btn" data-edit-skill="${escapeHtml(sk.filePath)}" title="用系统编辑器打开此 Skill 文件">编辑</button>
                </div>
              </div>
              <div class="ws-skill-desc">${escapeHtml(sk.description || '')}</div>
            </div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('[data-toggle-skill]').forEach((cb) => {
      cb.addEventListener('change', async () => {
        const res = await api.toggleSessionSkill(session.id, cb.dataset.toggleSkill, cb.checked);
        if (res.session) replaceSessionInState(res.session);
        state.sessionSkills = res.skills || [];
        renderChatContextBar();
        renderSkillsPanel(getActiveChatSession());
      });
    });

    listEl.querySelectorAll('[data-edit-skill]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api.openSkillFile(btn.dataset.editSkill);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  function renderOutputRedirectBox(session) {
    const sel = $('wsOutputRedirectSelect');
    const pathEl = $('wsOutputRedirectPath');
    if (!sel || !pathEl || !session) return;

    const wsList = state.workspaceTree?.workspaces || [];
    const curOverride = session.outputDirOverride || '';
    const normLower = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();

    const opts = [{ value: 'default::', label: '默认全局图库 (outputs)' }];
    let matchedValue = 'default::';

    for (const ws of wsList) {
      const wsOutputs = `${ws.dirPath.replace(/[\\/]+$/, '')}\\outputs`;
      const valOutputs = `workspace_outputs::${ws.dirPath}`;
      const valRoot = `workspace_root::${ws.dirPath}`;
      opts.push({ value: valOutputs, label: `工作区子目录: ${ws.alias}/outputs (推荐)` });
      opts.push({ value: valRoot, label: `工作区根目录: ${ws.alias}` });
      if (curOverride && normLower(curOverride) === normLower(wsOutputs)) {
        matchedValue = valOutputs;
      } else if (curOverride && normLower(curOverride) === normLower(ws.dirPath)) {
        matchedValue = valRoot;
      }
    }

    if (curOverride && matchedValue === 'default::') {
      const customVal = `custom_current::${curOverride}`;
      const shortName = curOverride.replace(/\\/g, '/').split('/').filter(Boolean).slice(-2).join('/');
      opts.push({ value: customVal, label: `自定义路径: ${shortName}` });
      matchedValue = customVal;
    }
    opts.push({ value: 'pick_custom::', label: '选择其他自定义目录...' });

    sel.innerHTML = opts
      .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`)
      .join('');
    sel.value = matchedValue;

    const activeDisplayPath = curOverride || state.config?.outputDir || '默认图库';
    pathEl.textContent = curOverride ? `重定向: ${curOverride}` : `默认: ${activeDisplayPath}`;
    pathEl.title = activeDisplayPath;
  }

  function syncPresetSaveRowButtons() {
    const nameInp = $('wsPresetNameInput');
    const confirmBtn = $('wsConfirmSavePresetBtn');
    if (!nameInp || !confirmBtn) return;

    const presets = Array.isArray(state.config?.imagePresets) ? state.config.imagePresets : [];
    const typed = nameInp.value.trim();
    const typedLower = typed.toLowerCase();
    const sameNamePreset = typed
      ? presets.find((p) => String(p.name || '').trim().toLowerCase() === typedLower)
      : null;

    if (state.presetSaveMode === 'rename') {
      confirmBtn.textContent = '确认改名';
      confirmBtn.title = '重命名当前选中预设并保存修改';
    } else {
      confirmBtn.textContent = sameNamePreset ? '覆盖同名' : '新建';
      confirmBtn.title = sameNamePreset
        ? `名称与已有预设「${sameNamePreset.name}」相同，确认将直接覆盖更新`
        : '创建新的生图预设模板';
    }
  }

  function syncPresetDirtyState() {
    const updBtn = $('wsUpdatePresetBtn');
    const renBtn = $('wsRenamePresetTriggerBtn');
    const delBtn = $('wsDeletePresetBtn');
    const txtInp = $('wsImagePresetPromptInput');
    const posSel = $('wsImagePresetPositionSelect');
    const enChk = $('wsEnableSessionPresetCheck');
    const presets = Array.isArray(state.config?.imagePresets) ? state.config.imagePresets : [];
    const selectedPreset = state.selectedImagePresetId
      ? presets.find((p) => p.id === state.selectedImagePresetId)
      : null;

    if (delBtn) delBtn.classList.toggle('hidden', !selectedPreset);
    if (renBtn) renBtn.classList.toggle('hidden', !selectedPreset);
    if (txtInp && enChk) {
      txtInp.classList.toggle('preset-disabled', !enChk.checked);
    }
    if (!updBtn) return;

    if (!selectedPreset) {
      updBtn.classList.add('hidden');
      updBtn.classList.remove('dirty');
      return;
    }

    updBtn.classList.remove('hidden');
    const liveText = String(txtInp?.value || '').trim();
    const livePos = posSel?.value === 'prefix' ? 'prefix' : 'suffix';
    const origPos = selectedPreset.position === 'prefix' ? 'prefix' : 'suffix';
    const isDirty = liveText !== String(selectedPreset.text || '').trim() || livePos !== origPos;
    updBtn.classList.toggle('dirty', isDirty);
    updBtn.textContent = isDirty ? '保存修改*' : '保存修改';
  }

  function renderImagePresetControls(session) {
    const libSel = $('wsPresetLibrarySelect');
    const txtInp = $('wsImagePresetPromptInput');
    const posSel = $('wsImagePresetPositionSelect');
    const enChk = $('wsEnableSessionPresetCheck');
    const globalChk = $('wsUseGlobalPresetCheck');
    if (!libSel || !txtInp || !session) return;

    const presets = Array.isArray(state.config?.imagePresets) ? state.config.imagePresets : [];
    const curText = String(session.imagePresetPrompt || '');
    const curTrim = curText.trim();

    const sessionChanged = state.selectedImagePresetSessionId !== session.id;
    const stillExists =
      Boolean(state.selectedImagePresetId) &&
      presets.some((p) => p.id === state.selectedImagePresetId);

    if (sessionChanged || !stillExists) {
      const matchedPreset = curTrim
        ? presets.find((p) => String(p.text || '').trim() === curTrim)
        : null;
      state.selectedImagePresetId = matchedPreset ? matchedPreset.id : '';
      state.selectedImagePresetSessionId = session.id;
    }

    const activeId = state.selectedImagePresetId;
    const opts = [
      `<option value="">-- 选择预设 (${presets.length}) --</option>`,
      ...presets.map(
        (p) =>
          `<option value="${escapeHtml(p.id)}" ${
            activeId === p.id ? 'selected' : ''
          }>${escapeHtml(p.name)}</option>`
      )
    ];
    libSel.innerHTML = opts.join('');
    libSel.value = activeId || '';

    if (document.activeElement !== txtInp || txtInp.dataset.boundSessionId !== session.id) {
      txtInp.value = curText;
      txtInp.dataset.boundSessionId = session.id;
    }
    if (enChk) {
      enChk.checked = session.imagePresetEnabled !== false;
    }
    if (posSel) {
      posSel.value = session.imagePresetPosition === 'prefix' ? 'prefix' : 'suffix';
    }
    if (globalChk) {
      globalChk.checked = !session.disableGlobalImagePreset;
    }
    syncPresetDirtyState();
    syncPresetSaveRowButtons();
  }

  function renderWorkspaceDrawer() {
    const foldersEl = $('wsMountedFoldersList');
    const filesEl = $('wsUploadedFilesList');
    const promptInp = $('wsSessionSystemPromptInput');
    const session = getActiveChatSession();
    if (!foldersEl || !filesEl || !session) return;

    renderSkillsPanel(session);
    renderOutputRedirectBox(session);
    renderImagePresetControls(session);

    if (promptInp && (document.activeElement !== promptInp || promptInp.dataset.boundSessionId !== session.id)) {
      promptInp.value = session.customSystemPrompt || '';
      promptInp.dataset.boundSessionId = session.id;
    }

    const filterQ = state.workspaceFilter.trim().toLowerCase();
    const wsList = state.workspaceTree?.workspaces || [];

    if (wsList.length === 0) {
      foldersEl.innerHTML = '<div class="ws-empty-note">暂无挂载目录。点击「+ 选择文件夹」或直接拖入本机目录，Agent 即可按路径检索读取文件并调用生图。</div>';
    } else {
      foldersEl.innerHTML = wsList
        .map((ws) => {
          const matchedFiles = (ws.files || []).filter(
            (f) => f.type !== 'dir' && (!filterQ || f.name.toLowerCase().includes(filterQ) || f.virtualPath.toLowerCase().includes(filterQ))
          );
          const rowsHtml = matchedFiles.length
            ? matchedFiles
                .slice(0, 60)
                .map((f) => {
                  const tagCls = f.type === 'worldbook' ? 'wb' : f.type === 'image' ? 'img' : '';
                  const tagLabel = f.type === 'worldbook' ? 'JSON' : f.type === 'image' ? 'IMG' : (f.ext || 'TXT').replace('.', '').toUpperCase();
                  return `
                    <div class="ws-file-row" data-insert-vpath="${escapeHtml(f.virtualPath)}" title="点击把 @${escapeHtml(f.virtualPath)} 插入输入框">
                      <span class="ws-file-name">${escapeHtml(f.virtualPath.slice(ws.alias.length + 1) || f.name)}</span>
                      <span class="ws-file-tag ${tagCls}">${escapeHtml(tagLabel)}</span>
                    </div>
                  `;
                })
                .join('')
            : '<div class="ws-empty-note" style="padding:6px 8px;">无匹配文件</div>';

          return `
            <div class="ws-folder-block">
              <div class="ws-folder-head">
                <span class="ws-folder-name" title="${escapeHtml(ws.dirPath)}">${escapeHtml(ws.alias)} ${ws.exists ? '' : '(路径失效)'}</span>
                <div class="ws-folder-ops">
                  <button type="button" class="text-btn" data-ws-open="${escapeHtml(ws.dirPath)}" title="在资源管理器打开">打开</button>
                  <button type="button" class="text-btn danger" data-ws-del="${escapeHtml(ws.dirPath)}" title="移除">移除</button>
                </div>
              </div>
              <div>${rowsHtml}</div>
            </div>
          `;
        })
        .join('');
    }

    const upFiles = (state.workspaceTree?.uploadedFiles || []).filter(
      (f) => !filterQ || (f.name || '').toLowerCase().includes(filterQ)
    );
    if (upFiles.length === 0) {
      filesEl.innerHTML = '<div class="ws-empty-note">暂无上传的世界书、文档或参考图。通过底部按钮或拖拽上传后，会长期保留在本会话供 Agent 随时调阅。</div>';
    } else {
      filesEl.innerHTML = upFiles
        .map((f) => {
          const isWb = f.kind === 'worldbook';
          const isImg = f.kind === 'image';
          const badgeText = isWb && f.entryCount
            ? `${f.entryCount}条`
            : isImg
              ? `${f.width || ''}图`
              : formatBytes(f.sizeBytes);
          return `
            <div class="ws-file-row" data-insert-vpath="${escapeHtml(f.virtualPath)}" title="点击在输入框引用 @${escapeHtml(f.virtualPath)}">
              <span class="ws-file-name">${escapeHtml(f.name)}</span>
              <span class="ws-file-tag ${isWb ? 'wb' : isImg ? 'img' : ''}">${escapeHtml(badgeText)}</span>
              <button type="button" class="ctx-chip-x" data-del-upfile="${escapeHtml(f.id)}" title="从会话资料库移除">✕</button>
            </div>
          `;
        })
        .join('');
    }

    const bindInsert = (container) => {
      container.querySelectorAll('[data-insert-vpath]').forEach((row) => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('button')) return;
          const vPath = row.dataset.insertVpath;
          const inp = $('chatPromptInput');
          const cur = inp.value;
          const token = `@${vPath} `;
          inp.value = cur && !cur.endsWith(' ') && !cur.endsWith('\n') ? `${cur} ${token}` : `${cur}${token}`;
          autoResizeChatTextarea();
          inp.focus();
        });
      });
    };
    bindInsert(foldersEl);
    bindInsert(filesEl);

    foldersEl.querySelectorAll('[data-ws-open]').forEach((btn) => {
      btn.addEventListener('click', () => api.openWorkspaceFolder(btn.dataset.wsOpen));
    });
    foldersEl.querySelectorAll('[data-ws-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const out = await api.removeWorkspaceFolder(session.id, btn.dataset.wsDel);
        replaceSessionInState(out.session);
        state.workspaceTree = out.tree;
        await refreshWorkspaceTreeForActive();
        renderChatSidebar();
        if (out.resetOutputRedirect) {
          showToast('已移除工作区并恢复默认图库路径', 'info');
        }
      });
    });

    filesEl.querySelectorAll('[data-del-upfile]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const out = await api.removeChatUploadedFile(session.id, btn.dataset.delUpfile);
        replaceSessionInState(out.session);
        state.workspaceTree = out.tree;
        renderChatContextBar();
        renderWorkspaceDrawer();
      });
    });
  }

  function bindChatWorkspaceEvents() {
    $('toggleChatSidebarBtn').addEventListener('click', () => {
      $('chatSidebar').classList.toggle('collapsed');
    });

    $('newChatBtn').addEventListener('click', () => createNewChatAndSelect(''));

    $('chatSidebarSearchInput')?.addEventListener('input', (e) => {
      state.sidebarSearch = e.target.value || '';
      renderChatSidebar();
    });

    $('chatHeaderRenameBtn')?.addEventListener('click', () => {
      const cur = getActiveChatSession();
      if (cur) startInlineRenameSession(cur.id, $('chatHeaderTitle'));
    });

    $('chatHeaderTitle')?.addEventListener('dblclick', () => {
      const cur = getActiveChatSession();
      if (cur) startInlineRenameSession(cur.id, $('chatHeaderTitle'));
    });

    document.addEventListener('click', (e) => {
      const pop = $('wsProjectPopover');
      if (!pop || pop.classList.contains('hidden')) return;
      if (e.target.closest('#wsProjectPopover') || e.target.closest('[data-proj-menu]')) return;
      closeWorkspaceProjectPopover();
    });

    $('chatSessionsList')?.addEventListener('scroll', () => {
      closeWorkspaceProjectPopover();
    });

    bindAgentModelSelectorEvents();
    bindWorkspaceDrawerEvents();
    bindImagePresetEvents();
    bindChatComposerActionEvents();
    bindChatStreamListener();
  }

  function bindAgentModelSelectorEvents() {
    // Agent vs Direct-Image Mode Switch
    $('chatModeSwitch')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('.chat-mode-pill');
      if (!btn) return;
      const cur = getActiveChatSession();
      if (!cur) return;
      const nextMode = btn.dataset.chatMode;
      const updated = await api.updateChatMeta(cur.id, { chatMode: nextMode });
      replaceSessionInState(updated);
      applyChatModeUI(nextMode);
    });

    // Agent Dual-Model Bar Controls (strictly per-session — never overwrites other sessions!)
    $('agentChatStationSelect')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const nextStId = e.target.value;
      const st = state.config?.stations?.find((s) => s.id === nextStId);
      const nextModel = st?.defaultChatModel || (st?.cachedModels || []).find((m) => m.isChatCandidate)?.id || '';
      const updated = await api.updateChatMeta(cur.id, {
        chatStationId: nextStId,
        chatModel: nextModel
      });
      replaceSessionInState(updated);
      renderAgentDualBar();
      renderChatContextBar();
      renderChatSidebar();
      showToast(`本会话聊天站点已切换为：${st?.name || nextStId}`, 'info');
    });

    $('agentChatModelSelect')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const updated = await api.updateChatMeta(cur.id, { chatModel: e.target.value });
      replaceSessionInState(updated);
      renderChatSidebar();
    });

    $('toggleAgentChatCustomBtn')?.addEventListener('click', () => {
      state.agentChatCustomMode = !state.agentChatCustomMode;
      $('agentChatModelSelect').classList.toggle('hidden', state.agentChatCustomMode);
      $('agentChatModelCustomInput').classList.toggle('hidden', !state.agentChatCustomMode);
      if (state.agentChatCustomMode) {
        $('agentChatModelCustomInput').value = $('agentChatModelSelect').value || '';
        $('agentChatModelCustomInput').focus();
      }
    });

    $('agentChatModelCustomInput')?.addEventListener('change', async (e) => {
      const val = e.target.value.trim();
      const cur = getActiveChatSession();
      if (cur && val) {
        const updated = await api.updateChatMeta(cur.id, { chatModel: val });
        replaceSessionInState(updated);
        renderAgentDualBar();
        renderChatSidebar();
      }
    });

    $('syncAgentChatStationBtn')?.addEventListener('click', async () => {
      const chatSt = getChatStation(getActiveChatSession());
      if (!chatSt) return;
      try {
        const { syncResult, config } = await api.syncStation({ stationId: chatSt.id });
        state.config = config;
        renderAgentDualBar();
        showToast(`聊天站同步完成 (${syncResult.latencyMs}ms)：发现 ${syncResult.chatModelCount || 0} 个对话模型`, 'success');
      } catch (err) {
        showToast(`同步失败: ${err.message}`, 'error');
      }
    });

    const handleSessionImageStationChange = async (nextStId) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const st = state.config?.stations?.find((s) => s.id === nextStId);
      const nextImgModel =
        st?.defaultModel ||
        (st?.cachedModels || []).find((m) => m.isImage)?.id ||
        st?.cachedModels?.[0]?.id ||
        cur.model ||
        '';
      const updated = await api.updateChatMeta(cur.id, {
        imageStationId: nextStId,
        model: nextImgModel
      });
      replaceSessionInState(updated);
      renderChatModelOptions(false);
      renderChatSidebar();
      showToast(`本会话生图站点已切换为：${st?.name || nextStId}`, 'info');
    };

    $('agentImageStationSelect')?.addEventListener('change', (e) =>
      handleSessionImageStationChange(e.target.value)
    );
    $('directImageStationSelect')?.addEventListener('change', (e) =>
      handleSessionImageStationChange(e.target.value)
    );

    $('agentImageModelSelect')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      $('chatModelSelect').value = e.target.value;
      const updated = await api.updateChatMeta(cur.id, { model: e.target.value });
      replaceSessionInState(updated);
      renderChatSidebar();
    });

    $('toggleAgentImageCustomBtn')?.addEventListener('click', () => {
      state.agentImageCustomMode = !state.agentImageCustomMode;
      $('agentImageModelSelect').classList.toggle('hidden', state.agentImageCustomMode);
      $('agentImageModelCustomInput').classList.toggle('hidden', !state.agentImageCustomMode);
      if (state.agentImageCustomMode) {
        $('agentImageModelCustomInput').value = $('agentImageModelSelect').value || '';
        $('agentImageModelCustomInput').focus();
      }
    });

    $('agentImageModelCustomInput')?.addEventListener('change', async (e) => {
      const val = e.target.value.trim();
      const cur = getActiveChatSession();
      if (cur && val) {
        const updated = await api.updateChatMeta(cur.id, { model: val });
        replaceSessionInState(updated);
        renderChatModelOptions(false);
        renderChatSidebar();
      }
    });

    $('syncAgentImageStationBtn')?.addEventListener('click', async () => {
      const imgSt = getSessionImageStation(getActiveChatSession());
      if (!imgSt) return;
      try {
        const { syncResult, config } = await api.syncStation({ stationId: imgSt.id });
        state.config = config;
        renderChatModelOptions(false);
        showToast(`生图站同步完成 (${syncResult.latencyMs}ms)：发现 ${syncResult.imageModelCount || 0} 个生图模型`, 'success');
      } catch (err) {
        showToast(`同步失败: ${err.message}`, 'error');
      }
    });

    $('chatShowAllModels').addEventListener('change', (e) => {
      state.chatShowAllModels = e.target.checked;
      renderChatModelOptions(false);
    });

    $('chatModelSelect').addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      if ($('agentImageModelSelect')) $('agentImageModelSelect').value = e.target.value;
      const updated = await api.updateChatMeta(cur.id, { model: e.target.value });
      replaceSessionInState(updated);
      renderChatSidebar();
    });

    $('chatAspectSelect').addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const updated = await api.updateChatMeta(cur.id, { aspectHint: e.target.value });
      replaceSessionInState(updated);
    });

    $('chatEngineSelect').addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const updated = await api.updateChatMeta(cur.id, { chatEngine: e.target.value });
      replaceSessionInState(updated);
    });
  }

  function bindWorkspaceDrawerEvents() {
    // Agent Skills Import Controls
    const importSkillDir = async (scope) => {
      const cur = getActiveChatSession();
      const res = await api.pickImportSkillDirs(scope, cur?.id || '');
      if (!res || res.canceled) return;
      if (res.config) state.config = res.config;
      if (res.session) replaceSessionInState(res.session);
      state.sessionSkills = res.skills || [];
      state.globalSkillDirs = res.globalSkillDirs || [];
      state.sessionSkillDirs = res.sessionSkillDirs || [];
      renderChatContextBar();
      renderWorkspaceDrawer();
      showToast(
        `已导入 Skills 目录，当前共发现 ${state.sessionSkills.length} 个 Skill`,
        'success'
      );
    };
    $('wsImportGlobalSkillBtn')?.addEventListener('click', () => importSkillDir('global'));
    $('wsImportSessionSkillBtn')?.addEventListener('click', () => importSkillDir('session'));

    // Per-Session Workspace Gallery Output Redirect Controls
    $('wsOutputRedirectSelect')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const rawVal = e.target.value || 'default::';
      const sepIdx = rawVal.indexOf('::');
      const mode = sepIdx >= 0 ? rawVal.slice(0, sepIdx) : 'default';
      const dirPath = sepIdx >= 0 ? rawVal.slice(sepIdx + 2) : '';
      if (mode === 'custom_current') return;

      try {
        const res = await api.setSessionOutputRedirect({
          sessionId: cur.id,
          mode,
          dirPath
        });
        if (res?.canceled) {
          renderOutputRedirectBox(getActiveChatSession());
          return;
        }
        if (res?.session) {
          replaceSessionInState(res.session);
          state.workspaceTree = res.tree || state.workspaceTree;
        }
        renderChatContextBar();
        renderWorkspaceDrawer();
        renderChatSidebar();
        showToast(
          res?.outputDirOverride
            ? `已将本会话图库重定向至：${res.outputDirOverride}`
            : '已恢复本会话使用默认全局图库',
          'success'
        );
      } catch (err) {
        showToast(`设置图库路径失败: ${err.message}`, 'error');
        renderOutputRedirectBox(getActiveChatSession());
      }
    });

    $('wsOpenSessionOutputBtn')?.addEventListener('click', () => {
      const cur = getActiveChatSession();
      if (cur?.outputDirOverride) {
        api.openDirPath(cur.outputDirOverride);
      } else {
        api.openOutputDir();
      }
    });

    // Workspace Drawer & Context Bar triggers
    const toggleDrawer = (forceOpen) => {
      state.workspaceDrawerOpen = forceOpen !== undefined ? forceOpen : !state.workspaceDrawerOpen;
      $('workspaceDrawer').classList.toggle('collapsed', !state.workspaceDrawerOpen);
      $('toggleWorkspaceDrawerBtn')?.classList.toggle('active', state.workspaceDrawerOpen);
    };

    $('toggleWorkspaceDrawerBtn')?.addEventListener('click', () => toggleDrawer());
    $('wsCloseBtn')?.addEventListener('click', () => toggleDrawer(false));
    $('wsRefreshBtn')?.addEventListener('click', () => refreshWorkspaceTreeForActive());
    $('quickOutputRedirectBtn')?.addEventListener('click', () => {
      toggleDrawer(true);
      renderWorkspaceDrawer();
      setTimeout(() => {
        $('wsOutputRedirectBox')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        $('wsOutputRedirectSelect')?.focus();
      }, 60);
    });
    $('quickImagePresetBtn')?.addEventListener('click', () => {
      toggleDrawer(true);
      renderWorkspaceDrawer();
      setTimeout(() => {
        $('wsImagePresetSection')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        $('wsImagePresetPromptInput')?.focus();
      }, 60);
    });

    const mountViaDialog = async () => {
      const session = getActiveChatSession();
      if (!session) return;
      const res = await api.pickWorkspaceFolders(session.id);
      if (res?.config) {
        state.config = res.config;
      }
      if (res?.session) {
        replaceSessionInState(res.session);
        state.workspaceTree = res.tree;
        toggleDrawer(true);
        renderChatSidebar();
        await refreshWorkspaceTreeForActive();
        showToast('已挂载本机工作区目录（已自动扫描其中的 .agent Skills）', 'success');
      }
    };

    const mountViaInput = async () => {
      const session = getActiveChatSession();
      const inp = $('wsMountPathInput');
      const dirPath = inp?.value.trim();
      if (!session || !dirPath) return;
      try {
        const res = await api.addWorkspaceFolderPath(session.id, dirPath);
        inp.value = '';
        replaceSessionInState(res.session);
        state.workspaceTree = res.tree;
        renderChatSidebar();
        await refreshWorkspaceTreeForActive();
        showToast(`已挂载目录: ${dirPath}`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    };

    $('wsPickFolderBtn')?.addEventListener('click', mountViaDialog);
    $('quickAddWorkspaceBtn')?.addEventListener('click', mountViaDialog);
    $('chatMountFolderBtn')?.addEventListener('click', mountViaDialog);
    $('heroMountFolderBtn')?.addEventListener('click', mountViaDialog);

    $('wsMountPathBtn')?.addEventListener('click', mountViaInput);
    $('wsMountPathInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        mountViaInput();
      }
    });

    $('wsTreeFilterInput')?.addEventListener('input', (e) => {
      state.workspaceFilter = e.target.value;
      renderWorkspaceDrawer();
    });

    $('quickConfigChatStationBtn')?.addEventListener('click', () => {
      openSettingsModal();
      selectStationForEdit(null);
      showToast('请点击【+ 新增站点】导入或填写你的聊天模型中转站，并点击【保存并设为聊天站】', 'info', 4500);
    });

    $('wsSessionSystemPromptInput')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const updated = await api.updateChatMeta(cur.id, { customSystemPrompt: e.target.value });
      replaceSessionInState(updated);
      showToast('已保存本会话 Agent 设定', 'success');
    });
  }

  function bindImagePresetEvents() {
    // Image Preset Prompt Controls
    const persistSessionImagePreset = async (showNotice = false) => {
      const cur = getActiveChatSession();
      const inp = $('wsImagePresetPromptInput');
      if (!cur || !inp) return;
      const nextVal = inp.value;
      if (nextVal === (cur.imagePresetPrompt || '')) return;
      const patch = { imagePresetPrompt: nextVal };
      // If user typed preset text into a previously empty/disabled box, auto-enable for convenience
      if (!String(cur.imagePresetPrompt || '').trim() && nextVal.trim() && cur.imagePresetEnabled === false) {
        patch.imagePresetEnabled = true;
      }
      const updated = await api.updateChatMeta(cur.id, patch);
      replaceSessionInState(updated);
      renderChatContextBar();
      renderImagePresetControls(updated);
      if (showNotice) {
        showToast(nextVal.trim() ? '已保存本会话生图预设提示词' : '已清空本会话生图预设提示词', 'success');
      }
    };
    $('quickPromptPreviewBtn')?.addEventListener('click', () => {
      openPromptOverviewModal('chat');
    });
    $('chatPromptPreviewBtn')?.addEventListener('click', () => {
      openPromptOverviewModal('chat');
    });
    $('wsPreviewImagePromptBtn')?.addEventListener('click', () => {
      openPromptOverviewModal('chat');
    });

    $('wsEnableSessionPresetCheck')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const updated = await api.updateChatMeta(cur.id, {
        imagePresetEnabled: e.target.checked
      });
      replaceSessionInState(updated);
      renderChatContextBar();
      renderImagePresetControls(updated);
      showToast(
        e.target.checked ? '已启用本会话生图预设（仅发往生图模型）' : '已关闭本会话生图预设（保留内容不发送）',
        'info'
      );
    });

    $('wsImagePresetPromptInput')?.addEventListener('input', () => syncPresetDirtyState());
    $('wsImagePresetPromptInput')?.addEventListener('change', () => persistSessionImagePreset(true));
    $('wsImagePresetPromptInput')?.addEventListener('blur', () => persistSessionImagePreset(false));

    $('wsImagePresetPositionSelect')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const updated = await api.updateChatMeta(cur.id, { imagePresetPosition: e.target.value });
      replaceSessionInState(updated);
      syncPresetDirtyState();
      showToast(`预设拼接位置已设为：${e.target.value === 'prefix' ? '提示词开头' : '提示词末尾'}`, 'info');
    });

    $('wsUseGlobalPresetCheck')?.addEventListener('change', async (e) => {
      const cur = getActiveChatSession();
      if (!cur) return;
      const updated = await api.updateChatMeta(cur.id, {
        disableGlobalImagePreset: !e.target.checked
      });
      replaceSessionInState(updated);
      renderChatContextBar();
      showToast(e.target.checked ? '已开启叠加全局生图预设' : '本会话已暂停叠加全局生图预设', 'info');
    });

    $('wsPresetLibrarySelect')?.addEventListener('change', async (e) => {
      const presetId = e.target.value;
      const cur = getActiveChatSession();
      state.selectedImagePresetId = presetId || '';
      state.selectedImagePresetSessionId = cur?.id || '';
      $('wsSavePresetRow')?.classList.add('hidden');
      syncPresetDirtyState();
      syncPresetSaveRowButtons();
      if (!presetId) return;
      const preset = (state.config?.imagePresets || []).find((p) => p.id === presetId);
      if (!preset || !cur) return;
      const updated = await api.updateChatMeta(cur.id, {
        imagePresetPrompt: preset.text,
        imagePresetPosition: preset.position || 'suffix',
        imagePresetEnabled: true
      });
      replaceSessionInState(updated);
      if ($('wsImagePresetPromptInput')) {
        $('wsImagePresetPromptInput').value = preset.text || '';
      }
      renderChatContextBar();
      renderImagePresetControls(updated);
      showToast(`已套用并启用预设「${preset.name}」`, 'success');
    });

    // 1-click overwrite update for the currently selected preset
    $('wsUpdatePresetBtn')?.addEventListener('click', async () => {
      const presets = state.config?.imagePresets || [];
      const selected = presets.find((p) => p.id === state.selectedImagePresetId);
      if (!selected) {
        showToast('请先在上方下拉框选择要修改的预设', 'error');
        return;
      }
      const text = $('wsImagePresetPromptInput')?.value.trim();
      const position = $('wsImagePresetPositionSelect')?.value || 'suffix';
      if (!text) {
        showToast('预设提示词内容不能为空', 'error');
        $('wsImagePresetPromptInput')?.focus();
        return;
      }
      try {
        const res = await api.saveImagePreset({
          id: selected.id,
          name: selected.name,
          text,
          position
        });
        if (res?.config) state.config = res.config;
        state.selectedImagePresetId = res?.preset?.id || selected.id;
        await persistSessionImagePreset(false);
        renderImagePresetControls(getActiveChatSession());
        showToast(`已保存修改到预设「${selected.name}」`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Explicit "+ 新建预设" button (opens clean empty name input; same name overwrites automatically)
    $('wsNewPresetBtn')?.addEventListener('click', () => {
      state.presetSaveMode = 'create';
      $('wsSavePresetRow')?.classList.remove('hidden');
      const nameInp = $('wsPresetNameInput');
      if (nameInp) {
        nameInp.placeholder = '输入新预设名称（同名将覆盖）';
        nameInp.value = '';
        syncPresetSaveRowButtons();
        nameInp.focus();
      }
    });

    // Explicit "改名" button for renaming currently selected preset
    $('wsRenamePresetTriggerBtn')?.addEventListener('click', () => {
      const selected = (state.config?.imagePresets || []).find(
        (p) => p.id === state.selectedImagePresetId
      );
      if (!selected) return;
      state.presetSaveMode = 'rename';
      $('wsSavePresetRow')?.classList.remove('hidden');
      const nameInp = $('wsPresetNameInput');
      if (nameInp) {
        nameInp.placeholder = '输入新的预设名称';
        nameInp.value = selected.name || '';
        syncPresetSaveRowButtons();
        nameInp.focus();
        nameInp.select();
      }
    });

    $('wsPresetNameInput')?.addEventListener('input', () => syncPresetSaveRowButtons());

    $('wsCancelSavePresetBtn')?.addEventListener('click', () => {
      $('wsSavePresetRow')?.classList.add('hidden');
    });

    const confirmSavePreset = async () => {
      const name = $('wsPresetNameInput')?.value.trim();
      const text = $('wsImagePresetPromptInput')?.value.trim();
      const position = $('wsImagePresetPositionSelect')?.value || 'suffix';
      if (!name) {
        showToast('请填写预设名称', 'error');
        $('wsPresetNameInput')?.focus();
        return;
      }
      if (!text) {
        showToast('请先在下方填写预设提示词内容', 'error');
        $('wsImagePresetPromptInput')?.focus();
        return;
      }
      try {
        const isRename = state.presetSaveMode === 'rename' && Boolean(state.selectedImagePresetId);
        const payload = isRename
          ? { id: state.selectedImagePresetId, name, text, position }
          : { name, text, position };
        const res = await api.saveImagePreset(payload);
        if (res?.config) state.config = res.config;
        if (res?.preset?.id) {
          state.selectedImagePresetId = res.preset.id;
          state.selectedImagePresetSessionId = getActiveChatSession()?.id || '';
        }
        $('wsSavePresetRow')?.classList.add('hidden');
        await persistSessionImagePreset(false);
        renderImagePresetControls(getActiveChatSession());
        if (isRename) {
          showToast(`已重命名并更新预设「${name}」`, 'success');
        } else if (res?.overwritten) {
          showToast(`已覆盖更新同名预设「${name}」`, 'success');
        } else {
          showToast(`已新建生图预设「${name}」`, 'success');
        }
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
    $('wsConfirmSavePresetBtn')?.addEventListener('click', confirmSavePreset);
    $('wsPresetNameInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmSavePreset();
      } else if (e.key === 'Escape') {
        $('wsSavePresetRow')?.classList.add('hidden');
      }
    });

    $('wsDeletePresetBtn')?.addEventListener('click', async () => {
      const presetId = state.selectedImagePresetId || $('wsPresetLibrarySelect')?.value;
      if (!presetId) return;
      const target = (state.config?.imagePresets || []).find((p) => p.id === presetId);
      if (!confirm(`确定删除生图预设「${target?.name || ''}」吗？`)) return;
      try {
        state.config = await api.deleteImagePreset(presetId);
        state.selectedImagePresetId = '';
        $('wsSavePresetRow')?.classList.add('hidden');
        renderImagePresetControls(getActiveChatSession());
        showToast('已删除该生图预设', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  function bindChatComposerActionEvents() {
    // Starter cards
    document.querySelectorAll('[data-chat-starter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prompt = btn.dataset.chatStarter || '';
        $('chatPromptInput').value = prompt;
        autoResizeChatTextarea();
        sendChatTurn();
      });
    });

    // Quick tags
    $('chatQuickTags').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tag]');
      if (!btn) return;
      const inp = $('chatPromptInput');
      const cur = inp.value.trim();
      inp.value = cur ? cur + btn.dataset.tag : btn.dataset.tag.replace(/^[，,]+/, '');
      autoResizeChatTextarea();
      inp.focus();
    });

    // Upload Worldbooks / Documents / Any files
    const pickAndAttachDocs = async () => {
      const picked = await api.pickChatFiles();
      if (picked?.length) {
        addChatAttachments(picked);
        $('chatPromptInput').focus();
      }
    };
    const pickAndPersistToLibrary = async () => {
      const session = getActiveChatSession();
      if (!session) return;
      const picked = await api.pickChatFiles();
      if (!picked?.length) return;
      const res = await api.uploadChatFiles({ sessionId: session.id, files: picked });
      replaceSessionInState(res.session);
      state.workspaceTree = res.tree;
      renderChatContextBar();
      renderWorkspaceDrawer();
      showToast(`已将 ${res.addedFiles.length} 个文件存入本会话资料库`, 'success');
    };

    $('chatUploadDocBtn')?.addEventListener('click', pickAndAttachDocs);
    $('heroUploadFileBtn')?.addEventListener('click', pickAndAttachDocs);
    $('wsUploadFilesBtn')?.addEventListener('click', pickAndPersistToLibrary);

    // Attach reference images
    const pickAndAttachImages = async () => {
      const picked = await api.pickReferenceImages();
      if (picked?.length) {
        addChatAttachments(picked.map((p) => ({ ...p, kind: 'image' })));
        $('chatPromptInput').focus();
      }
    };
    $('chatAttachBtn').addEventListener('click', pickAndAttachImages);
    $('heroAttachImgBtn')?.addEventListener('click', pickAndAttachImages);

    // Visual dragover outline on chat-main
    const dropHost = $('chatMainDropArea');
    dropHost?.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropHost.classList.add('dragover-active');
    });
    dropHost?.addEventListener('dragleave', (e) => {
      if (!dropHost.contains(e.relatedTarget)) {
        dropHost.classList.remove('dragover-active');
      }
    });
    dropHost?.addEventListener('drop', () => {
      dropHost.classList.remove('dragover-active');
    });

    $('chatPaintMaskBtn').addEventListener('click', () => {
      openMaskEditor('chat');
    });

    // Auto-expanding textarea & Enter to send
    const chatInp = $('chatPromptInput');
    chatInp.addEventListener('input', autoResizeChatTextarea);
    chatInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChatTurn();
      }
    });

    $('chatSendBtn').addEventListener('click', () => sendChatTurn());
    $('chatStopBtn').addEventListener('click', () => {
      const activeSt = getActiveStream();
      if (activeSt?.taskId) {
        api.cancelGeneration(activeSt.taskId);
      }
    });
  }

  function bindChatStreamListener() {
    // Listen for real-time SSE & Agent tool streaming progress across any running session
    api.onChatStreamProgress((prog) => {
      if ((prog?.type === 'reroll_stage' || prog?.type === 'reroll_image_ready') && prog.sessionId && prog.messageId) {
        const rKey = `${prog.sessionId}:${prog.messageId}`;
        const rTask = state.rerollingBubbles[rKey];
        if (!rTask || prog.taskId !== rTask.taskId) return;

        if (typeof prog.completedCount === 'number') rTask.completedCount = prog.completedCount;
        if (typeof prog.totalCount === 'number') rTask.totalCount = prog.totalCount;
        if (prog.displayText) rTask.stageText = prog.displayText;

        if (prog.type === 'reroll_image_ready') {
          if (prog.session) {
            replaceSessionInState(prog.session);
          }
          if (Array.isArray(prog.galleryRecords) && prog.galleryRecords.length > 0) {
            for (const rec of prog.galleryRecords) {
              if (!state.history.some((h) => h.id === rec.id)) {
                state.history.unshift(rec);
              }
            }
          }
          if (!rTask.userSwitchedThumb && prog.session) {
            const msgNow = prog.session.messages?.find((m) => m.id === prog.messageId);
            if (msgNow?.images?.length) {
              state.bubbleSelectedImageIdx[prog.messageId] = msgNow.images.length - 1;
            }
          }
          if (prog.sessionId === state.activeChatId) {
            refreshBubbleDeckDom(prog.sessionId, prog.messageId);
          }
          return;
        }

        if (prog.sessionId === state.activeChatId) {
          const stageEl = document.querySelector(`[data-reroll-stage="${rKey}"]`);
          if (stageEl) stageEl.textContent = rTask.stageText;
          const progEl = document.querySelector(`[data-reroll-progress="${rKey}"]`);
          if (progEl) {
            progEl.textContent =
              rTask.totalCount > 1
                ? `抽卡 ${rTask.completedCount || 0}/${rTask.totalCount}`
                : '抽卡中';
          }
        }
        return;
      }

      const st = prog?.sessionId ? state.chatStreams[prog.sessionId] : null;
      if (!st || prog.taskId !== st.taskId) return;
      const isViewingThisSession = prog.sessionId === state.activeChatId;

      if (prog.type === 'reasoning') {
        st.reasoningText = prog.fullReasoning || '';
        if (isViewingThisSession) {
          const box = document.getElementById('chatStreamReasoning');
          if (box) {
            box.classList.remove('hidden');
            const body = box.querySelector('.agent-reasoning-body');
            if (body) body.textContent = st.reasoningText;
          }
        }
      } else if (prog.type === 'tool_start' && prog.step) {
        st.toolSteps.push(prog.step);
        if (isViewingThisSession) updateStreamingToolsDom();
      } else if (prog.type === 'tool_end' && prog.step) {
        const idx = st.toolSteps.findIndex((s) => s.id === prog.step.id);
        if (idx >= 0) st.toolSteps[idx] = prog.step;
        else st.toolSteps.push(prog.step);
        if (isViewingThisSession) updateStreamingToolsDom();
      } else if (prog.type === 'image_generated' && Array.isArray(prog.images)) {
        st.generatedImages.push(...prog.images);
        state.bubbleSelectedImageIdx['__streaming__'] = st.generatedImages.length - 1;
        if (Array.isArray(prog.galleryRecords) && prog.galleryRecords.length > 0) {
          for (const rec of prog.galleryRecords) {
            if (!state.history.some((h) => h.id === rec.id)) {
              state.history.unshift(rec);
            }
          }
        }
        if (isViewingThisSession) updateStreamingImagesDom();
      } else if (prog.type === 'text') {
        st.streamText = prog.fullText || '';
        if (isViewingThisSession) {
          const txtEl = document.getElementById('chatStreamText');
          if (txtEl) {
            txtEl.classList.remove('hidden');
            txtEl.innerHTML = renderMarkdownSafe(st.streamText);
          }
        }
      }

      if (prog.displayText) {
        st.stageText = prog.displayText;
        if (isViewingThisSession) {
          const stageEl = document.getElementById('chatStreamStageText');
          if (stageEl) stageEl.textContent = st.stageText;
        }
      }

      if (isViewingThisSession) {
        const scroller = $('chatMessagesScroll');
        if (scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 180) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      }
    });
  }

  function renderToolStepsHtml(toolSteps) {
    if (!Array.isArray(toolSteps) || toolSteps.length === 0) return '';
    return `<div class="agent-tool-steps">${toolSteps
      .map(
        (step) => `
        <details class="agent-tool-step">
          <summary>
            <div class="tool-step-left">
              <span class="tool-dot ${escapeHtml(step.status || 'done')}"></span>
              <span class="tool-step-summary">${escapeHtml(step.summary || step.name)}</span>
            </div>
            <span class="tool-step-time">${step.elapsedMs ? `${(step.elapsedMs / 1000).toFixed(1)}s` : ''}</span>
          </summary>
          <div class="agent-tool-detail">参数:\n${escapeHtml(step.argsSummary || '{}')}${
            step.outputSummary ? `\n\n返回:\n${escapeHtml(step.outputSummary)}` : ''
          }</div>
        </details>
      `
      )
      .join('')}</div>`;
  }

  function renderAssistantImagesHtml(images, opts = {}) {
    const {
      messageId = '__streaming__',
      allowReroll = false,
      isRerolling = false,
      pendingReroll = null
    } = opts || {};
    const imgList = Array.isArray(images) ? images : [];
    if (imgList.length === 0 && !pendingReroll) return '';

    const deckKey = messageId || '__streaming__';
    const rawViewMode = state.bubbleDeckViewMode[deckKey] || 'stage';
    const viewMode = imgList.length > 1 ? rawViewMode : 'stage';
    const storedIdx = state.bubbleSelectedImageIdx[deckKey];
    const safeIdx =
      imgList.length === 0
        ? 0
        : Math.max(
            0,
            Math.min(
              imgList.length - 1,
              typeof storedIdx === 'number' ? storedIdx : imgList.length - 1
            )
          );
    const activeImg = imgList[safeIdx] || null;
    const shortM = activeImg
      ? (activeImg.model || activeImg.genParams?.model || '').replace(/^gw\//, '')
      : '';
    const showHeader = imgList.length > 1 || Boolean(pendingReroll) || Boolean(activeImg?.title);

    const headHtml = showHeader
      ? `
        <div class="chat-deck-head">
          <div class="chat-deck-meta">
            ${
              imgList.length > 0
                ? `<span class="chat-deck-counter">#${safeIdx + 1} / ${imgList.length}</span>`
                : `<span class="chat-deck-counter">抽卡中</span>`
            }
            ${activeImg?.isReroll ? '<span class="chat-deck-tag">抽卡</span>' : ''}
            ${
              activeImg?.title || shortM
                ? `<span class="chat-deck-title" title="${escapeHtml(
                    [activeImg?.title, shortM].filter(Boolean).join(' · ')
                  )}">${escapeHtml([activeImg?.title, shortM].filter(Boolean).join(' · '))}</span>`
                : ''
            }
          </div>
          <div class="chat-deck-controls">
            ${
              imgList.length > 1 && viewMode === 'stage'
                ? `<button type="button" class="chat-deck-nav-mini" data-deck-step="-1" data-deck-msg="${escapeHtml(
                    deckKey
                  )}" title="上一张">‹</button>
                   <button type="button" class="chat-deck-nav-mini" data-deck-step="1" data-deck-msg="${escapeHtml(
                     deckKey
                   )}" title="下一张">›</button>`
                : ''
            }
            ${
              imgList.length > 1
                ? `<div class="chat-deck-mode-tabs">
                     <button type="button" class="chat-deck-mode-btn ${
                       viewMode === 'stage' ? 'active' : ''
                     }" data-deck-view="stage" data-deck-msg="${escapeHtml(
                       deckKey
                     )}" title="固定高度单图切换 + 底部缩略条">单图</button>
                     <button type="button" class="chat-deck-mode-btn ${
                       viewMode === 'grid' ? 'active' : ''
                     }" data-deck-view="grid" data-deck-msg="${escapeHtml(
                       deckKey
                     )}" title="紧凑多列平铺对比（限高滚动）">平铺</button>
                   </div>`
                : ''
            }
          </div>
        </div>
      `
      : '';

    const pendingLabel = pendingReroll
      ? pendingReroll.totalCount > 1
        ? `抽卡 ${pendingReroll.completedCount || 0}/${pendingReroll.totalCount}`
        : '抽卡中'
      : '';
    const pendingSec = pendingReroll
      ? `${((Date.now() - pendingReroll.startedAt) / 1000).toFixed(1)}s`
      : '';

    let bodyHtml = '';
    if (viewMode === 'grid' && imgList.length > 1) {
      const tilesHtml = imgList
        .map((im, idx) => {
          const src = mediaUrlForPath(im.filePath);
          const isSel = idx === safeIdx;
          return `
            <div class="chat-deck-grid-item ${isSel ? 'active' : ''}">
              <div class="chat-deck-grid-imgwrap">
                <img src="${src}" alt="Generated #${idx + 1}" data-chat-open-lb="${escapeHtml(
                  im.recordId || ''
                )}" data-chat-fpath="${escapeHtml(im.filePath)}" />
                ${
                  allowReroll
                    ? `<button type="button" class="chat-img-card-del" style="top:5px;right:5px;width:20px;height:20px;opacity:0.85;" data-chat-del-img="${idx}" data-del-msg="${escapeHtml(
                        deckKey
                      )}" title="从气泡隐藏此图">✕</button>`
                    : ''
                }
              </div>
              <div class="chat-deck-grid-foot">
                <span style="font-variant-numeric:tabular-nums;">#${idx + 1}${
                  im.isReroll ? '·抽' : ''
                }</span>
                <div class="chat-deck-grid-foot-ops">
                  <button type="button" class="chat-deck-grid-mini-btn" data-deck-pick-stage="${idx}" data-deck-msg="${escapeHtml(
                    deckKey
                  )}" title="切换到大图查看与操作">大图</button>
                  ${
                    allowReroll
                      ? `<button type="button" class="chat-deck-grid-mini-btn" data-chat-reroll-img="${idx}" data-reroll-msg="${escapeHtml(
                          deckKey
                        )}" ${isRerolling ? 'disabled' : ''} title="基于此图再抽 ${
                          state.preferredRerollCount
                        } 张">🎲</button>`
                      : ''
                  }
                </div>
              </div>
            </div>
          `;
        })
        .join('');

      const gridPendingHtml = pendingReroll
        ? `
          <div class="chat-deck-grid-pending">
            <div class="reroll-pending-head">
              <span class="sess-running-dot"></span>
              <span data-reroll-progress="${escapeHtml(pendingReroll.key)}">${escapeHtml(
                pendingLabel
              )}</span>
              <span data-reroll-timer="${escapeHtml(pendingReroll.key)}">${pendingSec}</span>
            </div>
            <div class="reroll-pending-stage" data-reroll-stage="${escapeHtml(
              pendingReroll.key
            )}">${escapeHtml(pendingReroll.stageText)}</div>
            <button type="button" class="reroll-stop-btn" data-cancel-reroll="${escapeHtml(
              pendingReroll.taskId
            )}">⏹ 停止</button>
          </div>
        `
        : '';

      bodyHtml = `<div class="chat-deck-grid">${tilesHtml}${gridPendingHtml}</div>`;
    } else {
      const isTransparent =
        activeImg?.background === 'transparent' ||
        activeImg?.genParams?.background === 'transparent';
      const stageHtml = activeImg
        ? `
          <div class="chat-deck-stage ${isTransparent ? 'checkerboard' : ''}">
            ${
              imgList.length > 1
                ? `<button type="button" class="chat-stage-arrow prev" data-deck-step="-1" data-deck-msg="${escapeHtml(
                    deckKey
                  )}" title="上一张">‹</button>`
                : ''
            }
            <img src="${mediaUrlForPath(activeImg.filePath)}" alt="Generated" data-chat-open-lb="${escapeHtml(
              activeImg.recordId || ''
            )}" data-chat-fpath="${escapeHtml(activeImg.filePath)}" />
            ${
              imgList.length > 1
                ? `<button type="button" class="chat-stage-arrow next" data-deck-step="1" data-deck-msg="${escapeHtml(
                    deckKey
                  )}" title="下一张">›</button>`
                : ''
            }
            ${
              allowReroll && imgList.length > 1
                ? `<button type="button" class="chat-img-card-del" data-chat-del-img="${safeIdx}" data-del-msg="${escapeHtml(
                    deckKey
                  )}" title="从本条气泡隐藏此图（原图仍保存在本地图库）">✕</button>`
                : ''
            }
          </div>
        `
        : '';

      const showFilmstrip = imgList.length > 1 || Boolean(pendingReroll);
      const filmstripHtml = showFilmstrip
        ? `
          <div class="chat-deck-strip">
            ${imgList
              .map(
                (im, idx) => `
              <div class="chat-deck-thumb ${idx === safeIdx ? 'active' : ''}" data-deck-select="${idx}" data-deck-msg="${escapeHtml(
                deckKey
              )}" title="#${idx + 1}${im.title ? ` ${escapeHtml(im.title)}` : ''}${
                im.isReroll ? ' (抽卡)' : ''
              }">
                <img src="${mediaUrlForPath(im.filePath)}" alt="#${idx + 1}" />
                <span class="chat-deck-thumb-idx ${im.isReroll ? 'reroll' : ''}">#${idx + 1}</span>
                ${
                  allowReroll && imgList.length > 1
                    ? `<button type="button" class="chat-deck-thumb-del" data-chat-del-img="${idx}" data-del-msg="${escapeHtml(
                        deckKey
                      )}" title="从气泡隐藏此图">✕</button>`
                    : ''
                }
              </div>
            `
              )
              .join('')}
            ${
              pendingReroll
                ? `
              <div class="chat-deck-thumb-pending" title="${escapeHtml(pendingReroll.stageText)}">
                <div class="chat-deck-thumb-pending-top">
                  <span class="sess-running-dot"></span>
                  <span data-reroll-progress="${escapeHtml(pendingReroll.key)}">${escapeHtml(
                    pendingLabel
                  )}</span>
                  <span data-reroll-timer="${escapeHtml(pendingReroll.key)}">${pendingSec}</span>
                </div>
                <div class="chat-deck-thumb-pending-bot">
                  <span data-reroll-stage="${escapeHtml(
                    pendingReroll.key
                  )}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:78px;">${escapeHtml(
                    (pendingReroll.model || '').replace(/^gw\//, '') || '生图中'
                  )}</span>
                  <button type="button" class="reroll-stop-mini" data-cancel-reroll="${escapeHtml(
                    pendingReroll.taskId
                  )}">⏹ 停</button>
                </div>
              </div>
            `
                : ''
            }
          </div>
        `
        : '';

      bodyHtml = stageHtml + filmstripHtml;
    }

    const promptForCopy = activeImg ? activeImg.appliedPrompt || activeImg.genPrompt || '' : '';
    const countOptionsHtml = [1, 2, 3, 4, 6, 8]
      .map(
        (n) =>
          `<option value="${n}" ${n === state.preferredRerollCount ? 'selected' : ''}>×${n}</option>`
      )
      .join('');

    const actionsHtml = activeImg
      ? `
        <div class="chat-img-actions">
          ${
            allowReroll
              ? `<div class="reroll-split-group">
                   <button type="button" class="chat-img-btn reroll" data-chat-reroll-img="${safeIdx}" data-reroll-msg="${escapeHtml(
                     deckKey
                   )}" ${
                     isRerolling ? 'disabled' : ''
                   } title="不重跑对话模型，使用当前生图模型与预设按右侧张数重新抽卡">🎲 抽卡重画</button>
                   <select class="reroll-count-select" data-reroll-count-select="1" ${
                     isRerolling ? 'disabled' : ''
                   } title="选择单次抽卡生成张数">${countOptionsHtml}</select>
                 </div>`
              : ''
          }
          <button type="button" class="chat-img-btn" data-chat-mask="${escapeHtml(
            activeImg.filePath
          )}" title="在这张图上涂抹需要局部修改的区域">🖌️ 涂抹改图</button>
          <button type="button" class="chat-img-btn" data-chat-quote="${escapeHtml(
            activeImg.filePath
          )}" title="引用这张图到输入框继续修改">📎 引用微调</button>
          ${
            promptForCopy
              ? `<button type="button" class="chat-img-btn" data-chat-inspect-prompt="1" data-inspect-msg="${escapeHtml(
                  deckKey
                )}" data-inspect-idx="${safeIdx}" data-chat-copy-prompt="${escapeHtml(
                  promptForCopy
                )}" title="点击查看原始与含预设的完整生图提示词，并支持一键复制">📝 提示词</button>`
              : ''
          }
          <button type="button" class="chat-img-btn" data-chat-copy="${escapeHtml(
            activeImg.filePath
          )}">📋 复制</button>
          <button type="button" class="chat-img-btn" data-chat-save="${escapeHtml(
            activeImg.filePath
          )}">💾 另存</button>
        </div>
      `
      : '';

    return `<div class="chat-img-deck ${
      viewMode === 'grid' ? 'mode-grid' : 'mode-stage'
    }">${headHtml}${bodyHtml}${actionsHtml}</div>`;
  }

  function refreshBubbleDeckDom(sessionId, messageId) {
    if (messageId === '__streaming__') {
      updateStreamingImagesDom();
      return;
    }
    const session = state.chats.find((c) => c.id === sessionId);
    if (!session) return;
    const msg = (session.messages || []).find((m) => m.id === messageId);
    if (!msg) return;
    const host = document.querySelector(`[data-deck-host="${messageId}"]`);
    if (!host) {
      renderActiveChat(false);
      return;
    }
    const rKey = `${sessionId}:${messageId}`;
    const pendingReroll = state.rerollingBubbles[rKey] || null;
    host.innerHTML = renderAssistantImagesHtml(msg.images, {
      messageId: msg.id,
      allowReroll: true,
      isRerolling: Boolean(pendingReroll),
      pendingReroll
    });
    bindChatImageCardEvents(host);
  }

  function syncPreferredRerollCountDom() {
    document.querySelectorAll('[data-reroll-count-select]').forEach((sel) => {
      sel.value = String(state.preferredRerollCount);
    });
    document.querySelectorAll('[data-reroll-bubble]').forEach((btn) => {
      const n = state.preferredRerollCount;
      btn.textContent =
        n > 1 ? `🎲 仅重画图片 ×${n} (不耗对话额度)` : '🎲 仅重画图片 (不耗对话额度)';
    });
  }

  function getStreamForSession(sessionId) {
    return sessionId ? state.chatStreams[sessionId] || null : null;
  }

  function getActiveStream() {
    return getStreamForSession(state.activeChatId);
  }

  function saveCurrentChatDraft() {
    if (!state.activeChatId) return;
    state.chatDrafts[state.activeChatId] = {
      text: $('chatPromptInput')?.value || '',
      attachments: [...state.chatAttachments],
      maskDataUrl: state.chatMaskDataUrl,
      pendingTruncateMsgId: state.pendingTruncateMsgId || null
    };
  }

  function restoreChatDraft(sessionId) {
    const draft = sessionId ? state.chatDrafts[sessionId] : null;
    $('chatPromptInput').value = draft?.text || '';
    autoResizeChatTextarea();
    state.chatAttachments = Array.isArray(draft?.attachments) ? [...draft.attachments] : [];
    state.chatMaskDataUrl = draft?.maskDataUrl || null;
    state.pendingTruncateMsgId = draft?.pendingTruncateMsgId || null;
    renderChatAttachmentStrip();
  }

  function syncComposerStreamingControls() {
    const activeStream = getActiveStream();
    $('chatSendBtn').disabled = Boolean(activeStream);
    $('chatStopBtn').classList.toggle('hidden', !activeStream);
  }

  function updateStreamingToolsDom() {
    const el = document.getElementById('chatStreamTools');
    const st = getActiveStream();
    if (el && st) {
      el.innerHTML = renderToolStepsHtml(st.toolSteps);
    }
  }

  function updateStreamingImagesDom() {
    const el = document.getElementById('chatStreamImages');
    const st = getActiveStream();
    if (el && st) {
      el.innerHTML = renderAssistantImagesHtml(st.generatedImages, {
        messageId: '__streaming__',
        allowReroll: false
      });
      bindChatImageCardEvents(el);
    }
  }

  function autoResizeChatTextarea() {
    const el = $('chatPromptInput');
    el.style.height = 'auto';
    el.style.height = `${Math.min(160, el.scrollHeight)}px`;
  }

  function replaceSessionInState(updatedSession) {
    if (!updatedSession) return;
    const idx = state.chats.findIndex((c) => c.id === updatedSession.id);
    if (idx >= 0) {
      state.chats[idx] = updatedSession;
    } else {
      state.chats.unshift(updatedSession);
    }
  }

  function normWsKey(dirPath) {
    return String(dirPath || '')
      .trim()
      .replace(/[\\/]+$/, '')
      .toLowerCase();
  }

  function getDirBaseName(dirPath) {
    const clean = String(dirPath || '').replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || clean || '未命名工作区';
  }

  async function createNewChatAndSelect(initWorkspaceDir = '') {
    saveCurrentChatDraft();
    closeWorkspaceProjectPopover();

    const wsKey = initWorkspaceDir ? normWsKey(initWorkspaceDir) : '';
    const siblingInWs = wsKey
      ? state.chats.find((c) => normWsKey(c.workspaceDirs?.[0]) === wsKey)
      : null;

    const baseSession = siblingInWs || getActiveChatSession();
    const {
      activeSt: curImgSt,
      chatSt: curChatSt,
      imageModel: model,
      chatModel
    } = getSelectedSessionModels(baseSession, { readLiveDom: !siblingInWs });

    const created = await api.createChat({
      chatMode: siblingInWs?.chatMode || 'agent',
      chatStationId: curChatSt?.id || '',
      chatModel,
      imageStationId: curImgSt?.id || '',
      model,
      workspaceDirs: initWorkspaceDir ? [initWorkspaceDir] : [],
      outputDirOverride: siblingInWs?.outputDirOverride || '',
      imagePresetPrompt: siblingInWs?.imagePresetPrompt || '',
      imagePresetEnabled: siblingInWs ? siblingInWs.imagePresetEnabled !== false : false,
      imagePresetPosition: siblingInWs?.imagePresetPosition || 'suffix',
      disableGlobalImagePreset: Boolean(siblingInWs?.disableGlobalImagePreset)
    });

    // Auto-expand the workspace project if it was collapsed so user sees their new chat right away
    if (initWorkspaceDir) {
      const collapsed = Array.isArray(state.config?.collapsedWorkspaces)
        ? state.config.collapsedWorkspaces
        : [];
      if (collapsed.some((p) => normWsKey(p) === wsKey)) {
        state.config = await api.toggleWorkspaceCollapsed(initWorkspaceDir, false);
      }
    }

    state.chats.unshift(created);
    state.activeChatId = created.id;
    state.unreadCompletedSessions.delete(created.id);
    restoreChatDraft(created.id);
    syncComposerStreamingControls();
    renderChatSidebar();
    await refreshWorkspaceTreeForActive();
    renderActiveChat();
    $('chatPromptInput').focus();
    if (initWorkspaceDir) {
      showToast(`已在工作区「${getDirBaseName(initWorkspaceDir)}」下新建会话`, 'success');
    }
  }

  function addChatAttachments(items) {
    const remaining = 16 - state.chatAttachments.length;
    if (remaining <= 0) {
      showToast('单轮对话最多附带 16 个文件 / 参考图', 'error');
      return;
    }
    const added = items.slice(0, remaining).map((it) => {
      const inferKind =
        it.kind ||
        (/\.(json|jsonl)$/i.test(it.name || it.filePath || '')
          ? 'worldbook'
          : /\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(it.name || it.filePath || '') ||
              /^data:image\//i.test(it.dataUrl || '')
            ? 'image'
            : 'document');
      return {
        ...it,
        kind: inferKind,
        id: `catt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      };
    });
    const hadImagesBefore = state.chatAttachments.some((a) => a.kind === 'image');
    state.chatAttachments.push(...added);
    if (!hadImagesBefore && added.some((a) => a.kind === 'image')) {
      state.chatMaskDataUrl = null;
    }
    renderChatAttachmentStrip();
  }

  function renderChatAttachmentStrip() {
    const strip = $('chatAttachStrip');
    const count = state.chatAttachments.length;
    const hasImages = state.chatAttachments.some((a) => a.kind === 'image');
    $('chatPaintMaskBtn').classList.toggle('hidden', !hasImages);

    if (count === 0 && !state.chatMaskDataUrl) {
      strip.classList.add('hidden');
      strip.innerHTML = '';
      return;
    }

    strip.classList.remove('hidden');
    const chipsHtml = state.chatAttachments
      .map((att, idx) => {
        if (att.kind === 'image') {
          const src = att.dataUrl || (att.filePath ? mediaUrlForPath(att.filePath) : '');
          return `
            <div class="chat-att-chip" title="${escapeHtml(att.name || '参考图')}">
              <img src="${src}" alt="ref" />
              <button type="button" class="chat-att-del" data-del-catt="${idx}" title="移除">✕</button>
            </div>
          `;
        }
        const badge =
          att.kind === 'worldbook' && att.entryCount
            ? `世界书 ${att.entryCount}条`
            : att.kind === 'worldbook'
              ? '世界书'
              : (att.ext || 'DOC').replace('.', '').toUpperCase();
        return `
          <div class="chat-doc-chip" title="${escapeHtml(att.preview || att.name || '')}">
            <span class="chat-doc-chip-badge">${escapeHtml(badge)}</span>
            <span class="chat-doc-chip-name">${escapeHtml(att.name || '文档')}</span>
            <button type="button" class="chat-doc-chip-del" data-del-catt="${idx}" title="移除">✕</button>
          </div>
        `;
      })
      .join('');

    const maskHtml = state.chatMaskDataUrl
      ? `
        <div class="chat-mask-pill">
          <span>🖌️ 已设置局部重绘蒙版</span>
          <button type="button" class="text-btn" id="reEditChatMaskBtn">重画</button>
          <button type="button" class="text-btn danger" id="clearChatMaskBtn">清除</button>
        </div>
      `
      : '';

    strip.innerHTML = chipsHtml + maskHtml;

    strip.querySelectorAll('[data-del-catt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.delCatt);
        state.chatAttachments.splice(idx, 1);
        if (!state.chatAttachments.some((a) => a.kind === 'image')) {
          state.chatMaskDataUrl = null;
        }
        renderChatAttachmentStrip();
      });
    });

    $('reEditChatMaskBtn')?.addEventListener('click', () => openMaskEditor('chat'));
    $('clearChatMaskBtn')?.addEventListener('click', () => {
      state.chatMaskDataUrl = null;
      renderChatAttachmentStrip();
    });
  }

  function closeWorkspaceProjectPopover() {
    const pop = $('wsProjectPopover');
    if (pop) {
      pop.classList.add('hidden');
      pop.innerHTML = '';
    }
    if (state.openProjectPopoverDir) {
      state.openProjectPopoverDir = '';
      document.querySelectorAll('.ws-proj-header.menu-open').forEach((el) =>
        el.classList.remove('menu-open')
      );
    }
  }

  function openWorkspaceProjectPopover(proj, anchorEl) {
    const pop = $('wsProjectPopover');
    if (!pop || !proj || !anchorEl) return;

    if (state.openProjectPopoverDir && normWsKey(state.openProjectPopoverDir) === proj.key) {
      closeWorkspaceProjectPopover();
      return;
    }

    closeWorkspaceProjectPopover();
    state.openProjectPopoverDir = proj.dirPath;
    const headerRow = anchorEl.closest('.ws-proj-header');
    headerRow?.classList.add('menu-open');

    const folderSvg = `<svg class="ws-proj-folder-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke-linejoin="round"/></svg>`;
    pop.innerHTML = `
      <div class="ws-proj-pop-head">
        <div class="ws-proj-pop-title" title="${escapeHtml(proj.dirPath)}">
          ${folderSvg}
          <span>${escapeHtml(proj.name)}</span>
        </div>
        <button type="button" class="ws-proj-pop-pin ${proj.pinned ? 'pinned' : ''}" id="wsPopPinBtn" title="${
          proj.pinned ? '取消置顶工作区' : '置顶此工作区到项目顶部'
        }">📌</button>
      </div>
      <div class="ws-proj-pop-stat">💬 ${proj.sessions.length} 次对话</div>
      <div class="ws-proj-pop-divider"></div>
      <button type="button" class="ws-proj-pop-action" id="wsPopOpenDirBtn" title="在资源管理器打开 ${escapeHtml(
        proj.dirPath
      )}">
        ${folderSvg}
        <span>${escapeHtml(proj.dirPath)}</span>
      </button>
      <div class="ws-proj-pop-divider"></div>
      <button type="button" class="ws-proj-pop-action" id="wsPopNewChatBtn">
        <span>＋</span>
        <span>在此工作区新建对话</span>
      </button>
      ${
        proj.sessions.length === 0
          ? `<button type="button" class="ws-proj-pop-action danger" id="wsPopRemoveProjBtn">
               <span>✕</span>
               <span>从侧栏移除空项目</span>
             </button>`
          : ''
      }
    `;

    const rect = anchorEl.getBoundingClientRect();
    const popLeft = Math.min(window.innerWidth - 262, rect.right + 8);
    const popTop = Math.min(window.innerHeight - 210, Math.max(54, rect.top - 10));
    pop.style.left = `${popLeft}px`;
    pop.style.top = `${popTop}px`;
    pop.classList.remove('hidden');

    $('wsPopPinBtn')?.addEventListener('click', async () => {
      state.config = await api.toggleWorkspacePin(proj.dirPath);
      closeWorkspaceProjectPopover();
      renderChatSidebar();
      showToast(proj.pinned ? `已取消置顶工作区「${proj.name}」` : `已置顶工作区「${proj.name}」`, 'info');
    });

    $('wsPopOpenDirBtn')?.addEventListener('click', () => {
      api.openWorkspaceFolder(proj.dirPath);
      closeWorkspaceProjectPopover();
    });

    $('wsPopNewChatBtn')?.addEventListener('click', () => {
      createNewChatAndSelect(proj.dirPath);
    });

    $('wsPopRemoveProjBtn')?.addEventListener('click', async () => {
      state.config = await api.removeWorkspaceProject(proj.dirPath);
      closeWorkspaceProjectPopover();
      renderChatSidebar();
      showToast(`已移除工作区项目「${proj.name}」`, 'info');
    });
  }

  function startInlineRenameSession(sessionId, titleEl) {
    const target = state.chats.find((c) => c.id === sessionId);
    if (!target || !titleEl) return;
    if (titleEl.querySelector('.chat-inline-rename-input')) return;

    const origTitle = target.title || '新对话生图';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'chat-inline-rename-input';
    inp.value = origTitle;
    inp.maxLength = 80;

    const prevHtml = titleEl.innerHTML;
    titleEl.innerHTML = '';
    titleEl.appendChild(inp);

    let finished = false;
    const restoreOrCommit = async (shouldSave) => {
      if (finished) return;
      finished = true;
      const nextVal = inp.value.trim();
      if (shouldSave && nextVal && nextVal !== origTitle) {
        try {
          const updated = await api.updateChatMeta(target.id, { title: nextVal });
          replaceSessionInState(updated);
          if (target.id === state.activeChatId && $('chatHeaderTitle')) {
            $('chatHeaderTitle').textContent = updated.title;
          }
          renderChatSidebar();
          showToast(`已重命名为「${updated.title}」`, 'success');
          return;
        } catch (err) {
          showToast(`重命名失败: ${err.message}`, 'error');
        }
      }
      titleEl.innerHTML = prevHtml;
      if (target.id === state.activeChatId && titleEl === $('chatHeaderTitle')) {
        $('chatHeaderTitle').textContent = target.title || '新对话生图';
      }
    };

    inp.addEventListener('click', (e) => e.stopPropagation());
    inp.addEventListener('mousedown', (e) => e.stopPropagation());
    inp.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        restoreOrCommit(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        restoreOrCommit(false);
      }
    });
    inp.addEventListener('blur', () => restoreOrCommit(true));

    inp.focus();
    inp.select();
  }

  function buildSessionItemHtml(c, { showWsMiniTag = false } = {}) {
    const msgCount = (c.messages || []).filter((m) => !m.isError).length;
    const stream = state.chatStreams[c.id];
    const activeReroll = !stream ? getSessionActiveReroll(c.id) : null;
    const isUnread = !stream && !activeReroll && state.unreadCompletedSessions.has(c.id);
    const subHtml = stream
      ? `<span class="sess-running-pill"><span class="sess-running-dot"></span>生成中 <span data-sidebar-timer="${escapeHtml(c.id)}">${((Date.now() - stream.startedAt) / 1000).toFixed(1)}s</span></span>`
      : activeReroll
        ? `<span class="sess-running-pill"><span class="sess-running-dot"></span>抽卡重画 <span data-sidebar-reroll-timer="${escapeHtml(c.id)}">${((Date.now() - activeReroll.startedAt) / 1000).toFixed(1)}s</span></span>`
        : `${msgCount} 条消息 · ${formatDateTime(c.updatedAt)}`;
    const shortImgM = (c.model || '').replace(/^gw\//, '');
    const modelLabel =
      (c.chatMode || 'agent') === 'agent' && c.chatModel
        ? `${c.chatModel} → ${shortImgM || '生图'}`
        : shortImgM || '直连生图';
    const wsMiniTag =
      showWsMiniTag && c.workspaceDirs?.[0]
        ? `<span class="sess-ws-mini-tag" title="所属工作区: ${escapeHtml(c.workspaceDirs[0])}">${escapeHtml(
            getDirBaseName(c.workspaceDirs[0])
          )}</span>`
        : '';
    const redirectTag = c.outputDirOverride
      ? `<span class="sess-redirect-tag" title="图库已重定向至: ${escapeHtml(c.outputDirOverride)}">工作区图库</span>`
      : '';
    return `
      <div class="chat-session-item ${c.id === state.activeChatId ? 'active' : ''} ${
        c.pinned ? 'is-pinned' : ''
      }" data-chat-id="${escapeHtml(c.id)}">
        <div class="chat-session-info">
          <div class="chat-session-title">${isUnread ? '<span class="sess-done-dot" title="后台已完成生成"></span>' : ''}${wsMiniTag}${escapeHtml(
            c.title || '新对话生图'
          )}</div>
          <div class="chat-session-models" title="${escapeHtml(modelLabel)}">${escapeHtml(modelLabel)}${redirectTag}</div>
          <div class="chat-session-sub">${subHtml}</div>
        </div>
        <div class="chat-session-ops">
          <button type="button" class="sess-op-btn pin-btn" data-pin-chat="${escapeHtml(c.id)}" title="${
            c.pinned ? '取消置顶' : '置顶会话'
          }">📌</button>
          <button type="button" class="sess-op-btn" data-rename-chat="${escapeHtml(c.id)}" title="重命名">✎</button>
          <button type="button" class="sess-op-btn" data-del-chat="${escapeHtml(c.id)}" title="删除对话">✕</button>
        </div>
      </div>
    `;
  }

  function renderChatSidebar() {
    const listEl = $('chatSessionsList');
    if (!listEl) return;

    const searchQ = (state.sidebarSearch || '').trim().toLowerCase();
    const matchesSearch = (c) => {
      if (!searchQ) return true;
      const hay = [
        c.title || '',
        c.model || '',
        c.chatModel || '',
        ...(c.workspaceDirs || [])
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(searchQ);
    };

    const filteredChats = state.chats.filter(matchesSearch);
    const pinnedChats = filteredChats
      .filter((c) => Boolean(c.pinned))
      .sort((a, b) => (b.pinnedAt || b.updatedAt || 0) - (a.pinnedAt || a.updatedAt || 0));

    // Build Workspace Project groups (Codex-style)
    const pinnedWsSet = new Set((state.config?.pinnedWorkspaces || []).map(normWsKey));
    const collapsedWsSet = new Set((state.config?.collapsedWorkspaces || []).map(normWsKey));
    const projMap = new Map();

    const ensureProject = (dirPath) => {
      const key = normWsKey(dirPath);
      if (!key) return null;
      if (!projMap.has(key)) {
        projMap.set(key, {
          key,
          dirPath,
          name: getDirBaseName(dirPath),
          pinned: pinnedWsSet.has(key),
          collapsed: collapsedWsSet.has(key),
          sessions: [],
          latestTs: 0
        });
      }
      return projMap.get(key);
    };

    for (const savedDir of state.config?.savedWorkspaces || []) {
      if (!searchQ || savedDir.toLowerCase().includes(searchQ)) {
        ensureProject(savedDir);
      }
    }

    const standaloneChats = [];
    for (const c of filteredChats) {
      const primaryWs = Array.isArray(c.workspaceDirs) && c.workspaceDirs[0] ? c.workspaceDirs[0] : '';
      if (primaryWs) {
        const proj = ensureProject(primaryWs);
        if (proj) {
          proj.sessions.push(c);
          proj.latestTs = Math.max(proj.latestTs, c.updatedAt || 0);
        }
      } else if (!c.pinned) {
        standaloneChats.push(c);
      }
    }

    const projects = Array.from(projMap.values());
    for (const p of projects) {
      p.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    projects.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.latestTs || 0) - (a.latestTs || 0) || a.name.localeCompare(b.name);
    });
    standaloneChats.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const folderSvg = `<svg class="ws-proj-folder-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke-linejoin="round"/></svg>`;
    const sections = [];

    // 1. Pinned Section
    if (pinnedChats.length > 0) {
      sections.push(`
        <div class="sidebar-group-sec">
          <div class="sidebar-group-head">
            <span>置顶 (${pinnedChats.length})</span>
          </div>
          ${pinnedChats.map((c) => buildSessionItemHtml(c, { showWsMiniTag: true })).join('')}
        </div>
      `);
    }

    // 2. Workspace Projects Section (Codex-style)
    const projBlocksHtml = projects
      .map((p) => {
        const isCollapsed = !searchQ && p.collapsed;
        const isExpandedAll = Boolean(searchQ) || state.expandedWorkspaceProjects.has(p.key);
        const visibleSessions = isExpandedAll ? p.sessions : p.sessions.slice(0, 5);
        const hasMore = p.sessions.length > 5;
        const hasActiveChild = p.sessions.some((c) => c.id === state.activeChatId);
        const isMenuOpen = state.openProjectPopoverDir && normWsKey(state.openProjectPopoverDir) === p.key;

        return `
          <div class="ws-proj-block" data-proj-key="${escapeHtml(p.key)}">
            <div class="ws-proj-header ${hasActiveChild ? 'has-active' : ''} ${
              isMenuOpen ? 'menu-open' : ''
            }" data-proj-toggle="${escapeHtml(p.dirPath)}" title="${escapeHtml(p.dirPath)}">
              <div class="ws-proj-left">
                <span class="ws-proj-chevron">${isCollapsed ? '▸' : '▾'}</span>
                ${folderSvg}
                <span class="ws-proj-name">${escapeHtml(p.name)}</span>
                ${p.pinned ? '<span class="ws-proj-pin-dot" title="已置顶工作区">📌</span>' : ''}
              </div>
              <div class="ws-proj-ops">
                <button type="button" class="sess-op-btn" data-proj-menu="${escapeHtml(
                  p.dirPath
                )}" title="工作区详情与置顶">…</button>
                <button type="button" class="sess-op-btn" data-proj-new-chat="${escapeHtml(
                  p.dirPath
                )}" title="在此工作区下新建会话">✎</button>
              </div>
            </div>
            ${
              !isCollapsed
                ? `<div class="ws-proj-children">
                     ${
                       visibleSessions.length > 0
                         ? visibleSessions
                             .map((c) => buildSessionItemHtml(c, { showWsMiniTag: false }))
                             .join('')
                         : `<div class="ws-proj-empty-hint" data-proj-new-chat="${escapeHtml(
                             p.dirPath
                           )}">＋ 点击在此工作区新建对话</div>`
                     }
                     ${
                       hasMore
                         ? `<button type="button" class="ws-proj-more-btn" data-proj-expand="${escapeHtml(
                             p.key
                           )}">${
                             isExpandedAll ? '收起' : `展开显示 (共 ${p.sessions.length} 条)`
                           }</button>`
                         : ''
                     }
                   </div>`
                : ''
            }
          </div>
        `;
      })
      .join('');

    sections.push(`
      <div class="sidebar-group-sec">
        <div class="sidebar-group-head">
          <span>项目 · 工作区</span>
          <button type="button" class="sidebar-group-add-btn" id="sidebarAddProjectBtn" title="添加本机文件夹作为工作区项目">+ 添加</button>
        </div>
        ${
          projBlocksHtml ||
          '<div class="ws-proj-empty-hint" id="sidebarAddProjectEmptyHint">点击「+ 添加」或挂载本机目录即可按工作区分组</div>'
        }
      </div>
    `);

    // 3. Recent Standalone Chats Section
    if (standaloneChats.length > 0) {
      sections.push(`
        <div class="sidebar-group-sec">
          <div class="sidebar-group-head">
            <span>最近</span>
          </div>
          ${standaloneChats.map((c) => buildSessionItemHtml(c, { showWsMiniTag: false })).join('')}
        </div>
      `);
    }

    if (searchQ && pinnedChats.length === 0 && projects.length === 0 && standaloneChats.length === 0) {
      listEl.innerHTML = '<div class="ws-empty-note" style="padding:14px 8px;">未找到匹配的会话或工作区</div>';
      return;
    }

    listEl.innerHTML = sections.join('');

    // Project group events
    const addProjectHandler = async () => {
      try {
        const res = await api.pickWorkspaceProjectDir();
        if (!res || res.canceled || !res.dirPath) return;
        state.config = res.config;
        renderChatSidebar();
        await createNewChatAndSelect(res.dirPath);
      } catch (err) {
        showToast(`添加工作区失败: ${err.message}`, 'error');
      }
    };
    $('sidebarAddProjectBtn')?.addEventListener('click', addProjectHandler);
    $('sidebarAddProjectEmptyHint')?.addEventListener('click', addProjectHandler);

    listEl.querySelectorAll('[data-proj-toggle]').forEach((row) => {
      row.addEventListener('click', async (e) => {
        if (e.target.closest('button')) return;
        const dirPath = row.dataset.projToggle;
        if (!dirPath) return;
        state.config = await api.toggleWorkspaceCollapsed(dirPath);
        renderChatSidebar();
      });
    });

    listEl.querySelectorAll('[data-proj-menu]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const dirPath = btn.dataset.projMenu;
        const proj = projects.find((p) => p.key === normWsKey(dirPath));
        if (proj) openWorkspaceProjectPopover(proj, btn);
      });
    });

    listEl.querySelectorAll('[data-proj-new-chat]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const dirPath = btn.dataset.projNewChat;
        if (dirPath) createNewChatAndSelect(dirPath);
      });
    });

    listEl.querySelectorAll('[data-proj-expand]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.dataset.projExpand;
        if (state.expandedWorkspaceProjects.has(key)) {
          state.expandedWorkspaceProjects.delete(key);
        } else {
          state.expandedWorkspaceProjects.add(key);
        }
        renderChatSidebar();
      });
    });

    // Session item events
    listEl.querySelectorAll('.chat-session-item').forEach((el) => {
      el.addEventListener('click', async (e) => {
        if (e.target.closest('button') || e.target.closest('input')) return;
        const targetId = el.dataset.chatId;
        if (!targetId || targetId === state.activeChatId) return;
        closeWorkspaceProjectPopover();
        saveCurrentChatDraft();
        state.activeChatId = targetId;
        state.unreadCompletedSessions.delete(targetId);
        restoreChatDraft(targetId);
        syncComposerStreamingControls();
        renderChatSidebar();
        await refreshWorkspaceTreeForActive();
        renderActiveChat();
      });
    });

    listEl.querySelectorAll('[data-pin-chat]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const target = state.chats.find((c) => c.id === btn.dataset.pinChat);
        if (!target) return;
        const nextPinned = !target.pinned;
        const updated = await api.updateChatMeta(target.id, { pinned: nextPinned });
        replaceSessionInState(updated);
        renderChatSidebar();
        showToast(nextPinned ? '已置顶该会话' : '已取消置顶', 'info');
      });
    });

    listEl.querySelectorAll('[data-rename-chat]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = btn.closest('.chat-session-item');
        const titleEl = row?.querySelector('.chat-session-title');
        if (titleEl) {
          startInlineRenameSession(btn.dataset.renameChat, titleEl);
        }
      });
    });

    listEl.querySelectorAll('[data-del-chat]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const delId = btn.dataset.delChat;
        if (state.chatStreams[delId] || getSessionActiveReroll(delId)) {
          showToast('该会话正在生成或抽卡重画中，请先进入该会话点击停止', 'error');
          return;
        }
        if (!confirm('确定删除该对话记录吗？（对话中已生成的本地图库图片仍会保留）')) return;
        delete state.chatDrafts[delId];
        state.unreadCompletedSessions.delete(delId);
        state.chats = await api.deleteChat(delId);
        if (state.chats.length === 0) {
          const fresh = await api.createChat({});
          state.chats = [fresh];
        }
        if (!state.chats.some((c) => c.id === state.activeChatId)) {
          state.activeChatId = state.chats[0].id;
          restoreChatDraft(state.activeChatId);
        }
        syncComposerStreamingControls();
        renderChatSidebar();
        await refreshWorkspaceTreeForActive();
        renderActiveChat();
      });
    });
  }

  function bindChatImageCardEvents(container) {
    if (!container) return;
    container.querySelectorAll('[data-chat-open-lb]').forEach((imgEl) => {
      imgEl.addEventListener('click', () => {
        const recId = imgEl.dataset.chatOpenLb;
        openLightboxForRecordId(recId, imgEl.dataset.chatFpath);
      });
    });

    container.querySelectorAll('[data-chat-copy]').forEach((btn) => {
      btn.addEventListener('click', () => copyRecordImage({ filePath: btn.dataset.chatCopy }));
    });

    container.querySelectorAll('[data-chat-inspect-prompt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msgId = btn.dataset.inspectMsg;
        const idx = Number(btn.dataset.inspectIdx);
        const curSession = getActiveChatSession();
        let imgObj = null;
        if (msgId === '__streaming__') {
          imgObj = getActiveStream()?.generatedImages?.[idx] || null;
        } else {
          const msg = (curSession?.messages || []).find((m) => m.id === msgId);
          imgObj = msg?.images?.[idx] || null;
        }
        if (imgObj) {
          openImageRecordPromptModal(imgObj);
        } else {
          navigator.clipboard.writeText(btn.dataset.chatCopyPrompt || '');
          showToast('已复制该图片的生成提示词', 'success');
        }
      });
    });

    container.querySelectorAll('[data-chat-save]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api.saveImageAs(btn.dataset.chatSave);
        if (res.saved) showToast(`已另存至: ${res.targetPath}`, 'success');
      });
    });

    container.querySelectorAll('[data-chat-quote]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const loaded = await api.readImageAsDataUrl(btn.dataset.chatQuote);
          state.chatAttachments = [{ ...loaded, kind: 'image', id: `catt-${Date.now()}` }];
          state.chatMaskDataUrl = null;
          renderChatAttachmentStrip();
          showToast('已引用该图片！直接输入你想修改的细节并按 Enter 即可', 'info');
          $('chatPromptInput').focus();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    container.querySelectorAll('[data-chat-mask]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const loaded = await api.readImageAsDataUrl(btn.dataset.chatMask);
          state.chatAttachments = [{ ...loaded, kind: 'image', id: `catt-${Date.now()}` }];
          state.chatMaskDataUrl = null;
          renderChatAttachmentStrip();
          openMaskEditor('chat');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    container.querySelectorAll('[data-deck-select]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        const msgId = el.dataset.deckMsg;
        const idx = Number(el.dataset.deckSelect);
        if (!msgId || Number.isNaN(idx)) return;
        state.bubbleSelectedImageIdx[msgId] = idx;
        const curSession = getActiveChatSession();
        if (curSession) {
          const rTask = state.rerollingBubbles[`${curSession.id}:${msgId}`];
          if (rTask) rTask.userSwitchedThumb = true;
          refreshBubbleDeckDom(curSession.id, msgId);
        }
      });
    });

    container.querySelectorAll('[data-deck-step]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const msgId = btn.dataset.deckMsg;
        const delta = Number(btn.dataset.deckStep) || 0;
        const curSession = getActiveChatSession();
        if (!msgId || !curSession) return;
        let len = 0;
        if (msgId === '__streaming__') {
          len = getActiveStream()?.generatedImages?.length || 0;
        } else {
          const m = (curSession.messages || []).find((x) => x.id === msgId);
          len = m?.images?.length || 0;
        }
        if (len <= 1) return;
        const curIdx =
          typeof state.bubbleSelectedImageIdx[msgId] === 'number'
            ? state.bubbleSelectedImageIdx[msgId]
            : len - 1;
        state.bubbleSelectedImageIdx[msgId] = (curIdx + delta + len) % len;
        const rTask = state.rerollingBubbles[`${curSession.id}:${msgId}`];
        if (rTask) rTask.userSwitchedThumb = true;
        refreshBubbleDeckDom(curSession.id, msgId);
      });
    });

    container.querySelectorAll('[data-deck-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const msgId = btn.dataset.deckMsg;
        const nextView = btn.dataset.deckView === 'grid' ? 'grid' : 'stage';
        const curSession = getActiveChatSession();
        if (!msgId || !curSession) return;
        state.bubbleDeckViewMode[msgId] = nextView;
        refreshBubbleDeckDom(curSession.id, msgId);
      });
    });

    container.querySelectorAll('[data-deck-pick-stage]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const msgId = btn.dataset.deckMsg;
        const idx = Number(btn.dataset.deckPickStage);
        const curSession = getActiveChatSession();
        if (!msgId || Number.isNaN(idx) || !curSession) return;
        state.bubbleSelectedImageIdx[msgId] = idx;
        state.bubbleDeckViewMode[msgId] = 'stage';
        refreshBubbleDeckDom(curSession.id, msgId);
      });
    });

    container.querySelectorAll('[data-reroll-count-select]').forEach((sel) => {
      sel.addEventListener('change', (e) => {
        const nextN = Math.max(1, Math.min(8, Number(e.target.value) || 1));
        state.preferredRerollCount = nextN;
        syncPreferredRerollCountDom();
      });
    });

    container.querySelectorAll('[data-chat-reroll-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const curSession = getActiveChatSession();
        if (!curSession) return;
        const msgId = btn.dataset.rerollMsg;
        const imgIdx = Number(btn.dataset.chatRerollImg);
        if (!msgId || Number.isNaN(imgIdx)) return;
        rerollBubbleImages(curSession.id, msgId, imgIdx, state.preferredRerollCount);
      });
    });

    container.querySelectorAll('[data-chat-del-img]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const curSession = getActiveChatSession();
        if (!curSession) return;
        const msgId = btn.dataset.delMsg;
        const imgIdx = Number(btn.dataset.chatDelImg);
        if (!msgId || Number.isNaN(imgIdx)) return;
        try {
          const updated = await api.removeChatMessageImage(curSession.id, msgId, imgIdx);
          replaceSessionInState(updated);
          const updatedMsg = (updated.messages || []).find((m) => m.id === msgId);
          const nextLen = updatedMsg?.images?.length || 0;
          if (nextLen > 0) {
            const curSel = state.bubbleSelectedImageIdx[msgId] ?? nextLen;
            state.bubbleSelectedImageIdx[msgId] = Math.max(0, Math.min(nextLen - 1, curSel >= imgIdx ? curSel - 1 : curSel));
          }
          refreshBubbleDeckDom(curSession.id, msgId);
          showToast('已从本条气泡移除该图（原图仍保存在本地图库）', 'info');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    container.querySelectorAll('[data-cancel-reroll]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tid = btn.dataset.cancelReroll;
        if (tid) api.cancelGeneration(tid);
      });
    });
  }

  function renderActiveChat(scrollToBottom = true) {
    const session = getActiveChatSession();
    if (!session) return;

    $('chatHeaderTitle').textContent = session.title || '新对话生图';
    $('chatAspectSelect').value = session.aspectHint || 'auto';
    $('chatEngineSelect').value = session.chatEngine || 'auto';
    applyChatModeUI(session.chatMode || 'agent');
    renderChatModelOptions(false);
    renderChatAttachmentStrip();
    renderChatContextBar();
    renderWorkspaceDrawer();
    syncComposerStreamingControls();

    const activeStream = getStreamForSession(session.id);
    const msgs = [...(session.messages || [])];
    const isStreamingHere = Boolean(activeStream);
    if (isStreamingHere && activeStream.tempUserMsg) {
      msgs.push(activeStream.tempUserMsg);
    }

    $('chatWelcomeHero').classList.toggle('hidden', msgs.length > 0 || Boolean(isStreamingHere));

    const listEl = $('chatMessagesList');
    let html = msgs
      .map((m, idx) => {
        if (m.role === 'user') {
          const atts = Array.isArray(m.attachments) ? m.attachments : [];
          const imgAtts = atts.filter((a) => a.kind === 'image' || (!a.kind && (a.dataUrl?.startsWith('data:image') || /\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(a.filePath || a.name || ''))));
          const docAtts = atts.filter((a) => !imgAtts.includes(a));

          const imgHtml =
            imgAtts.length > 0
              ? `<div class="user-att-grid">${imgAtts
                  .map((at) => {
                    const src = at.dataUrl || mediaUrlForPath(at.filePath);
                    return `<img class="user-att-img" src="${src}" alt="参考图" data-preview-path="${escapeHtml(at.filePath || '')}" />`;
                  })
                  .join('')}</div>`
              : '';

          const docHtml =
            docAtts.length > 0
              ? `<div class="user-doc-list">${docAtts
                  .map(
                    (at) =>
                      `<span class="user-doc-pill">${
                        at.kind === 'worldbook' ? '世界书' : '文件'
                      } · ${escapeHtml(at.name || '文档')}${
                        at.entryCount ? ` (${at.entryCount}条)` : ''
                      }</span>`
                  )
                  .join('')}</div>`
              : '';

          const maskBadge = m.hasMask
            ? `<div style="margin-bottom:5px;"><span class="chat-mask-pill">🖌️ 含局部涂抹蒙版</span></div>`
            : '';

          return `
            <div class="chat-row user" data-msg-id="${escapeHtml(m.id)}">
              <div class="user-bubble">${imgHtml}${docHtml}${maskBadge}${escapeHtml(m.text)}</div>
              ${
                !m.isTemp
                  ? `<div class="bubble-row-ops">
                      <button type="button" class="text-btn" data-copy-utext="${idx}">复制</button>
                      <button type="button" class="text-btn accent" data-resend-user="${escapeHtml(m.id)}">✏️ 修改重发</button>
                    </div>`
                  : ''
              }
            </div>
          `;
        }

        // Assistant error bubble
        if (m.isError) {
          return `
            <div class="chat-row assistant" data-msg-id="${escapeHtml(m.id)}">
              <div class="assistant-head">
                <span class="ai-avatar">AI</span>
                <b>请求未完成 · ${escapeHtml((m.model || '').replace(/^gw\//, ''))}</b>
              </div>
              <div class="assistant-body">
                <div class="chat-error-bubble">⚠️ ${escapeHtml(m.text)}</div>
                <div class="bubble-row-ops" style="opacity:1;">
                  <button type="button" class="secondary-btn" data-retry-from="${escapeHtml(m.retryUserMsgId || m.id)}">🔄 重试本轮</button>
                </div>
              </div>
            </div>
          `;
        }

        // Normal Assistant bubble
        const shortModel = (m.model || '').replace(/^gw\//, '');
        const headLabel = m.chatModel
          ? `${m.chatModel}${Array.isArray(m.images) && m.images.length ? ` → ${shortModel}` : ''}`
          : shortModel || 'GPT Image';
        const reasoningHtml = m.reasoning
          ? `<details class="agent-reasoning"><summary>思考过程（点击展开）</summary><div class="agent-reasoning-body">${escapeHtml(m.reasoning)}</div></details>`
          : '';
        const toolsHtml = renderToolStepsHtml(m.toolSteps);
        const textHtml = m.text
          ? m.mode === 'agent'
            ? `<div class="assistant-text md-rendered">${renderMarkdownSafe(m.text)}</div>`
            : `<div class="assistant-text">${escapeHtml(m.text)}</div>`
          : '';
        const rKey = `${session.id}:${m.id}`;
        const pendingReroll = state.rerollingBubbles[rKey] || null;
        const hasImages = Array.isArray(m.images) && m.images.length > 0;
        const imgsHtml = renderAssistantImagesHtml(m.images, {
          messageId: m.id,
          allowReroll: true,
          isRerolling: Boolean(pendingReroll),
          pendingReroll
        });

        // Find preceding user message id so "重新生成" can re-run cleanly
        let prevUserMsgId = '';
        for (let k = idx - 1; k >= 0; k--) {
          if (msgs[k].role === 'user') {
            prevUserMsgId = msgs[k].id;
            break;
          }
        }

        const footerButtons = [];
        if (hasImages) {
          const n = state.preferredRerollCount;
          footerButtons.push(
            `<button type="button" class="bubble-op-pill reroll" data-reroll-bubble="${escapeHtml(
              m.id
            )}" ${
              pendingReroll ? 'disabled' : ''
            } title="保留本轮对话 Agent 的回复内容，不消耗对话模型额度，仅调用当前生图模型与预设重画并收入紧凑画廊">${
              n > 1 ? `🎲 仅重画图片 ×${n} (不耗对话额度)` : '🎲 仅重画图片 (不耗对话额度)'
            }</button>`
          );
        }
        if (prevUserMsgId) {
          footerButtons.push(
            `<button type="button" class="bubble-op-pill" data-regen-turn="${escapeHtml(
              prevUserMsgId
            )}" title="清空本轮回复，由对话模型与生图模型完整重新生成本轮">🔄 重新生成本轮 (含对话)</button>`
          );
        }

        const stoppedBadge = m.isStopped
          ? '<span class="chat-stopped-badge">已手动停止</span>'
          : '';
        const stoppedNotice =
          m.isStopped && !m.text && !hasImages
            ? '<div class="chat-stopped-notice">⏹ 已手动停止本轮生成（你发送的内容已保留，可点下方重试或点击上方消息修改重发）</div>'
            : '';

        return `
          <div class="chat-row assistant" data-msg-id="${escapeHtml(m.id)}">
            <div class="assistant-head">
              <span class="ai-avatar">${m.mode === 'agent' ? 'A' : '✨'}</span>
              <b>${escapeHtml(headLabel)}</b>
              ${stoppedBadge}
              <span>· ${((m.elapsedMs || 0) / 1000).toFixed(1)}s</span>
              <span>· ${formatDateTime(m.createdAt)}</span>
            </div>
            <div class="assistant-body">
              ${reasoningHtml}
              ${toolsHtml}
              ${textHtml}
              ${stoppedNotice}
              ${
                imgsHtml
                  ? `<div class="chat-img-deck-host" data-deck-host="${escapeHtml(m.id)}">${imgsHtml}</div>`
                  : ''
              }
              ${
                footerButtons.length > 0
                  ? `<div class="bubble-row-ops assistant-ops">${footerButtons.join('')}</div>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');

    if (isStreamingHere) {
      const st = activeStream;
      const sec = ((Date.now() - st.startedAt) / 1000).toFixed(1);
      const streamHeadModel = st.chatModel || ($('chatModelSelect').value || '').replace(/^gw\//, '');
      html += `
        <div class="chat-row assistant">
          <div class="assistant-head">
            <span class="ai-avatar">A</span>
            <b>${escapeHtml(streamHeadModel)}</b>
            <span class="task-timer" id="chatStreamTimer">${sec}s</span>
          </div>
          <div class="assistant-body">
            <div class="chat-streaming-card">
              <div id="chatStreamStageText" style="font-weight:600;color:#e0e7ff;">${escapeHtml(st.stageText)}</div>
            </div>
            <details id="chatStreamReasoning" class="agent-reasoning ${st.reasoningText ? '' : 'hidden'}">
              <summary>正在思考中（点击查看推演过程）</summary>
              <div class="agent-reasoning-body">${escapeHtml(st.reasoningText || '')}</div>
            </details>
            <div id="chatStreamTools">${renderToolStepsHtml(st.toolSteps)}</div>
            <div id="chatStreamText" class="assistant-text md-rendered ${st.streamText ? '' : 'hidden'}">${
              st.streamText ? renderMarkdownSafe(st.streamText) : ''
            }</div>
            <div id="chatStreamImages">${renderAssistantImagesHtml(st.generatedImages, {
              messageId: '__streaming__',
              allowReroll: false
            })}</div>
          </div>
        </div>
      `;
    }

    listEl.innerHTML = html;
    bindChatImageCardEvents(listEl);

    listEl.querySelectorAll('[data-copy-utext]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = msgs[Number(btn.dataset.copyUtext)];
        if (m?.text) {
          navigator.clipboard.writeText(m.text);
          showToast('已复制消息文本', 'success');
        }
      });
    });

    listEl.querySelectorAll('[data-resend-user]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (getStreamForSession(session.id)) return;
        const uMsg = session.messages.find((x) => x.id === btn.dataset.resendUser);
        if (!uMsg) return;
        $('chatPromptInput').value = uMsg.text || '';
        autoResizeChatTextarea();
        state.chatAttachments = [];
        if (Array.isArray(uMsg.attachments)) {
          for (const at of uMsg.attachments) {
            if (at.kind && at.kind !== 'image') {
              state.chatAttachments.push({ ...at, id: `catt-${Date.now()}-${Math.random().toString(36).slice(2, 5)}` });
            } else {
              try {
                const d = await api.readImageAsDataUrl(at.filePath);
                state.chatAttachments.push({ ...d, kind: 'image', id: `catt-${Date.now()}-${Math.random().toString(36).slice(2, 5)}` });
              } catch (_) {}
            }
          }
        }
        state.chatMaskDataUrl = null;
        renderChatAttachmentStrip();
        state.pendingTruncateMsgId = uMsg.id;
        showToast('已载入原消息与附件，修改后按 Enter 将从该处重新分支生成', 'info');
        $('chatPromptInput').focus();
      });
    });

    listEl.querySelectorAll('[data-reroll-bubble]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msgId = btn.dataset.rerollBubble;
        if (msgId) rerollBubbleImages(session.id, msgId, null, state.preferredRerollCount);
      });
    });

    listEl.querySelectorAll('[data-regen-turn], [data-retry-from]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (getStreamForSession(session.id)) return;
        const targetUserId = btn.dataset.regenTurn || btn.dataset.retryFrom;
        const uMsg = session.messages.find((x) => x.id === targetUserId && x.role === 'user');
        if (!uMsg) return;
        await sendChatTurn({
          overrideText: uMsg.text,
          overrideAttachments: uMsg.attachments || [],
          truncateFromMsgId: uMsg.id
        });
      });
    });

    if (scrollToBottom) {
      const scroller = $('chatMessagesScroll');
      scroller.scrollTop = scroller.scrollHeight;
    }
  }

  function openLightboxForRecordId(recordId, fallbackFilePath) {
    // Ensure gallery filter / scope doesn't hide this item
    if (state.galleryFilter !== 'all' || state.gallerySearch || state.galleryScope !== 'all') {
      state.galleryFilter = 'all';
      state.galleryScope = 'all';
      state.gallerySearch = '';
      $('gallerySearchInput').value = '';
      if ($('galleryScopeSelect')) $('galleryScopeSelect').value = 'all';
      document.querySelectorAll('.filter-tab').forEach((b) =>
        b.classList.toggle('active', b.dataset.filter === 'all')
      );
      renderGallery();
    }
    const list = getFilteredHistory();
    let idx = list.findIndex((x) => x.id === recordId);
    if (idx === -1 && fallbackFilePath) {
      idx = list.findIndex((x) => x.filePath === fallbackFilePath);
    }
    if (idx >= 0) {
      openLightbox(idx);
    }
  }

  async function rerollBubbleImages(
    sessionId,
    messageId,
    targetImageIndex = null,
    explicitCount = null
  ) {
    const rKey = `${sessionId}:${messageId}`;
    if (state.rerollingBubbles[rKey]) {
      showToast('该消息正在抽卡重画中，请稍候', 'info');
      return;
    }

    const session = state.chats.find((c) => c.id === sessionId);
    if (!session) return;
    const imgStation = getSessionImageStation(session);
    if (!imgStation || !imgStation.key) {
      showToast('请先在【站点与 API 设置】中配置可用的生图引擎中转站与 API Key', 'error');
      openSettingsModal();
      return;
    }

    const isActiveSession = state.activeChatId === sessionId;
    if (isActiveSession && $('wsImagePresetPromptInput')) {
      const livePreset = $('wsImagePresetPromptInput').value;
      const liveEnabled = $('wsEnableSessionPresetCheck')
        ? $('wsEnableSessionPresetCheck').checked
        : session.imagePresetEnabled !== false;
      if (livePreset !== (session.imagePresetPrompt || '') || liveEnabled !== (session.imagePresetEnabled !== false)) {
        const synced = await api.updateChatMeta(session.id, {
          imagePresetPrompt: livePreset,
          imagePresetEnabled: liveEnabled
        });
        replaceSessionInState(synced);
      }
    }
    const drawCount = Math.max(
      1,
      Math.min(8, Number(explicitCount || state.preferredRerollCount) || 1)
    );
    const { imageModel: selectedImageModel } = getSelectedSessionModels(session, {
      readLiveDom: isActiveSession
    });

    const taskId = `rtask-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    state.rerollingBubbles[rKey] = {
      key: rKey,
      taskId,
      sessionId,
      messageId,
      targetImageIndex,
      totalCount: drawCount,
      completedCount: 0,
      userSwitchedThumb: false,
      startedAt: Date.now(),
      stageText: `正在用 ${selectedImageModel} 抽卡重画${drawCount > 1 ? ` (共 ${drawCount} 张)` : ''}...`,
      model: selectedImageModel
    };

    renderChatSidebar();
    if (isActiveSession) {
      refreshBubbleDeckDom(sessionId, messageId);
      const footerBtn = document.querySelector(`[data-reroll-bubble="${messageId}"]`);
      if (footerBtn) footerBtn.disabled = true;
    }

    try {
      const res = await api.rerollChatImages({
        taskId,
        sessionId,
        messageId,
        targetImageIndex,
        count: drawCount,
        stationId: imgStation.id,
        model: selectedImageModel
      });

      const rTaskBeforeDel = state.rerollingBubbles[rKey];
      if (rTaskBeforeDel?.taskId === taskId) {
        delete state.rerollingBubbles[rKey];
      }
      if (res?.session) {
        replaceSessionInState(res.session);
        if (!rTaskBeforeDel?.userSwitchedThumb && res.ok && res.newImages?.length) {
          const updatedMsg = (res.session.messages || []).find((m) => m.id === messageId);
          if (updatedMsg?.images?.length) {
            state.bubbleSelectedImageIdx[messageId] = updatedMsg.images.length - 1;
          }
        }
      }

      const finishedInBackground = state.activeChatId !== sessionId;
      if (res?.ok && Array.isArray(res.galleryRecords) && res.galleryRecords.length > 0) {
        for (const rec of res.galleryRecords) {
          if (!state.history.some((h) => h.id === rec.id)) {
            state.history.unshift(rec);
          }
        }
        syncActiveStation(true);
      }

      if (finishedInBackground) {
        if (res?.ok) {
          state.unreadCompletedSessions.add(sessionId);
          showToast(
            `后台会话「${res.session?.title || session.title}」抽卡重画完成 (+${res.newImages?.length || 1} 张)`,
            'success'
          );
        } else if (res?.canceled) {
          showToast(`后台会话「${session.title}」已停止抽卡重画`, 'info');
        } else if (res?.error) {
          showToast(`后台抽卡失败: ${res.error.slice(0, 60)}`, 'error', 4200);
        }
      } else {
        if (res?.ok && res?.partial) {
          showToast(
            `⏹ 已停止，保留已完成的新增 ${res.newImages?.length || 0} 张抽卡结果`,
            'info',
            3800
          );
          await refreshWorkspaceTreeForActive();
        } else if (res?.ok) {
          showToast(
            `🎲 抽卡完成！新增 ${res.newImages?.length || 1} 张（耗时 ${(
              (res.elapsedMs || 0) /
              1000
            ).toFixed(1)}s，未消耗对话额度）`,
            'success'
          );
          await refreshWorkspaceTreeForActive();
        } else if (res?.canceled) {
          showToast('已停止抽卡重画', 'info');
        } else if (res?.error) {
          showToast(`抽卡重画失败: ${res.error.slice(0, 80)}`, 'error', 4500);
        }
      }
    } catch (err) {
      if (state.rerollingBubbles[rKey]?.taskId === taskId) {
        delete state.rerollingBubbles[rKey];
      }
      const msg = String(err?.message || err).replace(
        /^Error invoking remote method '[^']+': Error:\s*/i,
        ''
      );
      showToast(`抽卡重画异常: ${msg}`, 'error', 4500);
    } finally {
      if (state.rerollingBubbles[rKey]?.taskId === taskId) {
        delete state.rerollingBubbles[rKey];
      }
      renderChatSidebar();
      if (state.activeChatId === sessionId) {
        refreshBubbleDeckDom(sessionId, messageId);
        const footerBtn = document.querySelector(`[data-reroll-bubble="${messageId}"]`);
        if (footerBtn) footerBtn.disabled = false;
      }
    }
  }

  async function sendChatTurn(retryOpts = null) {
    const session = getActiveChatSession();
    if (!session) return;
    if (state.chatStreams[session.id]) {
      showToast('当前会话正在生成中，你可以先切换或新建其他会话并发进行', 'info');
      return;
    }

    const activeSt = getSessionImageStation(session);
    const chatSt = getChatStation(session);
    const chatMode = session.chatMode || 'agent';

    if (chatMode === 'direct_image' && (!activeSt || !activeSt.key)) {
      showToast('请先在顶部【站点与 API 设置】中配置可用的生图引擎中转站或号池 Key', 'error');
      openSettingsModal();
      return;
    }
    if (chatMode === 'agent' && (!chatSt || !chatSt.key)) {
      showToast('请先在【站点与 API 设置】中配置可用的聊天模型中转站与 API Key', 'error');
      openSettingsModal();
      return;
    }

    const text = retryOpts ? retryOpts.overrideText : $('chatPromptInput').value.trim();
    const attachments = retryOpts ? retryOpts.overrideAttachments : [...state.chatAttachments];
    const maskDataUrl = retryOpts ? null : state.chatMaskDataUrl;
    const truncateFromMsgId =
      retryOpts?.truncateFromMsgId || state.pendingTruncateMsgId || null;

    if (!text && attachments.length === 0) {
      $('chatPromptInput').focus();
      return;
    }

    const {
      imageModel: selectedImageModel,
      chatModel: selectedChatModel
    } = getSelectedSessionModels(session, { readLiveDom: true });
    const aspectHint = $('chatAspectSelect').value || 'auto';
    const chatEngine = $('chatEngineSelect').value || 'auto';

    const targetSessionId = session.id;
    const targetSessionTitle = session.title || '新对话生图';

    // Clear input bar & draft immediately just like ChatGPT Web!
    if (!retryOpts) {
      $('chatPromptInput').value = '';
      autoResizeChatTextarea();
      state.chatAttachments = [];
      state.chatMaskDataUrl = null;
      renderChatAttachmentStrip();
      delete state.chatDrafts[targetSessionId];
    }
    state.pendingTruncateMsgId = null;

    if (truncateFromMsgId) {
      const cutIdx = session.messages.findIndex((m) => m.id === truncateFromMsgId);
      if (cutIdx !== -1) {
        session.messages = session.messages.slice(0, cutIdx);
      }
    }

    const taskId = `ctask-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    state.chatStreams[targetSessionId] = {
      taskId,
      sessionId: targetSessionId,
      chatModel: chatMode === 'agent' ? selectedChatModel || chatSt?.name : selectedImageModel,
      startedAt: Date.now(),
      stageText: chatMode === 'agent' ? `正在由 ${selectedChatModel || '聊天模型'} 思考规划...` : '💭 正在理解上下文并构思画面...',
      reasoningText: '',
      streamText: '',
      toolSteps: [],
      generatedImages: [],
      tempUserMsg: {
        id: 'temp-u',
        isTemp: true,
        role: 'user',
        text: text || '（请查阅我附带的文件/参考图）',
        attachments,
        hasMask: Boolean(maskDataUrl)
      }
    };

    syncComposerStreamingControls();
    renderChatSidebar();
    renderActiveChat(true);

    try {
      const res = await api.sendChatMessage({
        taskId,
        sessionId: targetSessionId,
        stationId: activeSt?.id,
        chatStationId: chatSt?.id,
        text: text || '请查看我附带的资料或参考图并处理',
        attachments,
        maskDataUrl,
        truncateFromMsgId,
        sessionPatch: {
          chatMode,
          chatStationId: chatSt?.id || '',
          chatModel: selectedChatModel,
          imageStationId: activeSt?.id || '',
          model: selectedImageModel,
          aspectHint,
          chatEngine,
          ...( $('wsImagePresetPromptInput') ? { imagePresetPrompt: $('wsImagePresetPromptInput').value } : {} ),
          ...( $('wsEnableSessionPresetCheck') ? { imagePresetEnabled: $('wsEnableSessionPresetCheck').checked } : {} )
        }
      });

      if (state.chatStreams[targetSessionId]?.taskId === taskId) {
        delete state.chatStreams[targetSessionId];
      }
      if (res?.config) {
        state.config = res.config;
      }
      if (res?.session) {
        replaceSessionInState(res.session);
        state.chats.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      }

      const finishedInBackground = state.activeChatId !== targetSessionId;
      if (Array.isArray(res?.galleryRecords) && res.galleryRecords.length > 0) {
        for (const rec of res.galleryRecords) {
          if (!state.history.some((h) => h.id === rec.id)) {
            state.history.unshift(rec);
          }
        }
        syncActiveStation(true);
      }

      if (finishedInBackground) {
        if (res?.ok) {
          state.unreadCompletedSessions.add(targetSessionId);
          showToast(`后台会话「${res.session?.title || targetSessionTitle}」已完成生成`, 'success');
        } else if (res?.canceled) {
          showToast(`后台会话「${targetSessionTitle}」已停止，发送内容已保留`, 'info');
        } else if (res?.error) {
          showToast(`后台会话「${targetSessionTitle}」未完成: ${res.error.slice(0, 60)}`, 'error', 4200);
        }
      } else {
        if (res?.canceled) {
          showToast('已停止本轮生成，你发送的内容已保留', 'info');
        } else if (res?.error) {
          showToast(`请求未完成: ${res.error.slice(0, 80)}`, 'error', 4200);
        }
      }

      if (state.activeChatId === targetSessionId) {
        await refreshWorkspaceTreeForActive();
      }
    } catch (err) {
      if (state.chatStreams[targetSessionId]?.taskId === taskId) {
        delete state.chatStreams[targetSessionId];
      }
      const msg = String(err?.message || err).replace(
        /^Error invoking remote method '[^']+': Error:\s*/i,
        ''
      );
      showToast(`对话请求异常: ${msg}`, 'error', 4500);
    } finally {
      if (state.chatStreams[targetSessionId]?.taskId === taskId) {
        delete state.chatStreams[targetSessionId];
      }
      syncComposerStreamingControls();
      renderChatSidebar();
      if (state.activeChatId === targetSessionId) {
        renderActiveChat(true);
      }
    }
  }

  // ===========================================================================
  // Global Keyboard Shortcuts & Clipboard Image Paste
  // ===========================================================================
  function bindGlobalShortcutsAndPaste() {
    window.addEventListener('keydown', (e) => {
      // Ctrl+N for New Chat when in chat mode
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n' && state.viewMode === 'chat') {
        e.preventDefault();
        createNewChatAndSelect();
        return;
      }

      // Ctrl+Enter or Cmd+Enter to generate in Studio mode
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && state.viewMode === 'studio') {
        if (
          $('settingsModal').classList.contains('hidden') &&
          $('maskModal').classList.contains('hidden')
        ) {
          e.preventDefault();
          submitGeneration();
        }
      }

      // Lightbox navigation
      if (!$('lightboxModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeLightbox();
        else if (e.key === 'ArrowLeft') stepLightbox(-1);
        else if (e.key === 'ArrowRight') stepLightbox(1);
        return;
      }

      if (e.key === 'Escape') {
        if (!$('promptOverviewModal').classList.contains('hidden')) closePromptOverviewModal();
        else if (!$('maskModal').classList.contains('hidden')) closeMaskEditor();
        else if (!$('settingsModal').classList.contains('hidden')) closeSettingsModal();
        else closeWorkspaceProjectPopover();
      }

      // Ctrl+Z inside Mask Editor
      if (!$('maskModal').classList.contains('hidden') && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        $('maskUndoBtn').click();
      }
    });

    // Global paste image from clipboard -> attach as reference image!
    window.addEventListener('paste', async (e) => {
      if (!$('settingsModal').classList.contains('hidden')) return;
      const items = e.clipboardData?.items;
      if (!items) return;

      const imgFiles = [];
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imgFiles.push(file);
        }
      }

      if (imgFiles.length > 0) {
        e.preventDefault();
        await handleDroppedFiles(imgFiles);
      }
    });

    // Global drag & drop onto window
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', async (e) => {
      if (e.target.closest('#refDropZone')) return;
      e.preventDefault();
      if (e.dataTransfer?.files?.length) {
        await handleDroppedFiles(e.dataTransfer.files);
      }
    });
  }

  // ===========================================================================
  // Modal 4: Prompt Overview & Pre-Send Payload Inspector
  // ===========================================================================
  function closePromptOverviewModal() {
    $('promptOverviewModal')?.classList.add('hidden');
  }

  function bindPromptOverviewModalEvents() {
    $('closePromptOverviewBtn')?.addEventListener('click', closePromptOverviewModal);
    $('closePromptOverviewFootBtn')?.addEventListener('click', closePromptOverviewModal);
    $('promptOverviewModal')?.addEventListener('click', (e) => {
      if (e.target === $('promptOverviewModal')) closePromptOverviewModal();
    });
    $('poRefreshBtn')?.addEventListener('click', () => {
      if (state.promptOverviewMode === 'studio') openPromptOverviewModal('studio');
      else if (state.promptOverviewMode === 'chat') openPromptOverviewModal('chat');
    });

    $('poCopyImageFinalBtn')?.addEventListener('click', () => {
      const txt = $('poImageFinalBox')?.textContent || '';
      if (!txt) return;
      navigator.clipboard.writeText(txt);
      showToast('已复制最终生图提示词', 'success');
    });
    $('poCopyRawImagePromptBtn')?.addEventListener('click', () => {
      const txt = $('poRawImagePromptBox')?.textContent || '';
      if (!txt) return;
      navigator.clipboard.writeText(txt);
      showToast('已复制原始提示词', 'success');
    });
    $('poCopyUserTurnBtn')?.addEventListener('click', () => {
      const txt = $('poUserTurnBox')?.textContent || '';
      if (!txt) return;
      navigator.clipboard.writeText(txt);
      showToast('已复制本轮用户输入内容', 'success');
    });
    $('poCopySystemPromptBtn')?.addEventListener('click', () => {
      const txt = $('poSystemPromptBox')?.textContent || '';
      if (!txt) return;
      navigator.clipboard.writeText(txt);
      showToast('已复制完整 System Prompt', 'success');
    });
  }

  async function openPromptOverviewModal(source = 'chat') {
    state.promptOverviewMode = source;
    $('poRefreshBtn')?.classList.remove('hidden');

    try {
      let data = null;
      if (source === 'studio') {
        const activeSt = getActiveStation();
        const model = state.useCustomModelInput
          ? $('customModelInput')?.value.trim()
          : $('modelSelect')?.value || activeSt?.defaultModel || '';
        const sizeVal =
          state.size === 'custom'
            ? `${$('customWidthInput')?.value || 1024}x${$('customHeightInput')?.value || 1024}`
            : state.size;
        data = await api.previewChatPrompt({
          studioMode: true,
          stationId: activeSt?.id,
          draftText: $('promptInput')?.value || '',
          studioParams: {
            model,
            mode: state.mode,
            size: sizeVal,
            quality: $('qualitySelect')?.value || 'auto',
            n: state.n,
            referenceCount: state.referenceImages.length,
            hasMask: Boolean(state.maskDataUrl),
            useGlobalPreset: state.studioUseGlobalPreset
          }
        });
      } else {
        const session = getActiveChatSession();
        const {
          activeSt,
          chatSt,
          chatMode,
          imageModel: selectedImageModel,
          chatModel: selectedChatModel
        } = getSelectedSessionModels(session, { readLiveDom: true });

        const sessionOverrides = {
          chatMode,
          chatStationId: chatSt?.id || '',
          chatModel: selectedChatModel,
          imageStationId: activeSt?.id || '',
          model: selectedImageModel,
          aspectHint: $('chatAspectSelect')?.value || session?.aspectHint || 'auto',
          chatEngine: $('chatEngineSelect')?.value || session?.chatEngine || 'auto',
          ...( $('wsImagePresetPromptInput') ? { imagePresetPrompt: $('wsImagePresetPromptInput').value } : {} ),
          ...( $('wsEnableSessionPresetCheck') ? { imagePresetEnabled: $('wsEnableSessionPresetCheck').checked } : {} ),
          ...( $('wsImagePresetPositionSelect') ? { imagePresetPosition: $('wsImagePresetPositionSelect').value } : {} ),
          ...( $('wsUseGlobalPresetCheck') ? { disableGlobalImagePreset: !$('wsUseGlobalPresetCheck').checked } : {} ),
          ...( $('wsSessionSystemPromptInput') ? { customSystemPrompt: $('wsSessionSystemPromptInput').value } : {} )
        };

        data = await api.previewChatPrompt({
          studioMode: false,
          sessionId: session?.id,
          stationId: activeSt?.id,
          chatStationId: chatSt?.id,
          draftText: $('chatPromptInput')?.value || '',
          draftAttachments: (state.chatAttachments || []).map((a) => ({
            name: a.name || '未命名文件',
            kind: a.kind || 'image'
          })),
          maskDataUrl: state.chatMaskDataUrl ? 'has_mask' : null,
          sessionOverrides
        });
      }

      state.lastPromptPreviewData = data;
      renderPromptOverviewModal(data);
      $('promptOverviewModal')?.classList.remove('hidden');
    } catch (err) {
      showToast(`生成提示词概览失败: ${err.message}`, 'error');
    }
  }

  function renderPromptOverviewModal(data) {
    if (!data) return;
    const isStudio = data.mode === 'studio';
    const isAgent = data.mode === 'agent';

    $('poModalTitle').textContent = isStudio
      ? '🔍 专业生图台 · 最终提示词概览'
      : '🔍 本轮提示词概览与发包预览';

    const badge = $('poModeBadge');
    if (isStudio) {
      badge.textContent = data.studioModeType === 'edit' ? '专业台 · 图生图' : '专业台 · 文生图';
      badge.className = 'po-badge emerald';
    } else if (isAgent) {
      badge.textContent = 'Agent 双模型协同';
      badge.className = 'po-badge';
    } else {
      badge.textContent = '直连生图模式';
      badge.className = 'po-badge emerald';
    }

    $('poSubLine').textContent = isAgent
      ? 'Agent 模式下：对话模型仅接收下方 System Prompt 与用户输入（不含生图预设）；生图预设只在调用生图模型时按开关状态拼接'
      : '直连 / 专业生图模式下：以下「最终提示词」即为本轮即将直接发往生图模型接口的完整 Prompt';

    // Top specs grid
    const specs = isStudio
      ? [
          { label: '目标生图站', val: data.imageStationName },
          { label: '生图模型', val: data.imageModel },
          { label: '尺寸 / 质量 / 张数', val: `${data.size} · ${data.quality} · ×${data.n}` },
          { label: '参考图 / 蒙版', val: `${data.referenceCount} 张${data.hasMask ? ' + 局部蒙版' : ''}` }
        ]
      : [
          { label: '对话模型 (站点)', val: isAgent ? `${data.chatModel} (${data.chatStationName})` : '未启用 (直连生图)' },
          { label: '生图模型 (站点)', val: `${data.imageModel} (${data.imageStationName})` },
          { label: '画幅 / 协议', val: `${data.aspectHint || 'auto'} · ${isAgent ? data.agentContext?.chatProtocol || '-' : data.imageEngine}` },
          {
            label: '预设 / Skills / 附件',
            val: `${data.imagePreset?.hasAnyPreset ? '已启用预设' : '无生图预设'} · ${data.agentContext ? `${data.agentContext.activeSkills.length} Skills` : '直连'} · ${data.pendingAttachments?.length || 0} 附件`
          }
        ];

    $('poSpecsGrid').innerHTML = specs
      .map(
        (s) => `
        <div class="po-spec-card">
          <span>${escapeHtml(s.label)}</span>
          <b title="${escapeHtml(s.val)}">${escapeHtml(s.val)}</b>
        </div>
      `
      )
      .join('');

    // Preset pills
    const ip = data.imagePreset || {};
    const presetPills = [];
    if (ip.globalPreset) {
      presetPills.push(
        `<span class="po-pill ${ip.globalEnabled ? 'on' : ''}" title="${escapeHtml(ip.globalPreset)}">全局预设：${
          ip.globalEnabled ? `已叠加 (${ip.globalPreset.length}字)` : '本会话已暂停'
        }</span>`
      );
    } else {
      presetPills.push(`<span class="po-pill">全局预设：未设置</span>`);
    }
    if (!isStudio) {
      if (ip.sessionPreset) {
        presetPills.push(
          `<span class="po-pill ${ip.sessionEnabled ? 'on' : ''}" title="${escapeHtml(ip.sessionPreset)}">会话预设：${
            ip.sessionEnabled ? `已启用 (${ip.sessionPreset.length}字)` : '已关闭（不发送）'
          }</span>`
        );
      } else {
        presetPills.push(`<span class="po-pill">会话预设：未设置</span>`);
      }
      presetPills.push(
        `<span class="po-pill">拼接位置：${ip.position === 'prefix' ? '置于开头' : '追加末尾'}</span>`
      );
    }
    if (isAgent) {
      presetPills.push(`<span class="po-pill">仅发往生图模型，不发给对话模型</span>`);
    }
    if (data.aspectSuffix) {
      presetPills.push(`<span class="po-pill warn">附带画幅指令：${escapeHtml(data.aspectSuffix.trim())}</span>`);
    }
    $('poPresetStatusRow').innerHTML = presetPills.join('');

    // Image prompt box
    $('poImagePromptLabel').textContent = isAgent
      ? '🎨 生图模型最终提示词模板（调用 generate_image 时自动按此结构拼接）'
      : '🎨 预计发往生图模型的最终完整提示词';

    if (!isAgent && data.hasDraftText && ip.hasAnyPreset) {
      $('poRawImagePromptWrap').classList.remove('hidden');
      $('poRawImagePromptBox').textContent = data.rawDraft;
    } else {
      $('poRawImagePromptWrap').classList.add('hidden');
    }

    $('poImageFinalBox').textContent = isAgent
      ? ip.agentImageTemplate || '（未设置生图预设，将直接发送对话模型生成的画面描述词）'
      : ip.directFinalPrompt || '（当前输入框为空）';

    // User Turn section
    if (!isStudio) {
      $('poUserTurnSection').classList.remove('hidden');
      $('poUserTurnBox').textContent = data.currentTurnUserText || '（当前输入框为空）';
    } else {
      $('poUserTurnSection').classList.add('hidden');
    }

    // Agent section
    const ac = data.agentContext;
    if (isAgent && ac) {
      $('poAgentSection').classList.remove('hidden');
      $('poSysStatsBadge').textContent = `${ac.systemPromptChars.toLocaleString()} 字 · 约 ${ac.approxSystemTokens.toLocaleString()} tokens`;

      const skillPills = [];
      if (ac.activeSkills.length > 0) {
        for (const sk of ac.activeSkills) {
          skillPills.push(
            `<span class="po-pill skill" title="${escapeHtml(sk.description || sk.skillMdPath)}">Skill: ${escapeHtml(sk.name)}</span>`
          );
        }
      } else {
        skillPills.push(`<span class="po-pill">Agent Skills：当前会话未激活</span>`);
      }
      skillPills.push(
        `<span class="po-pill">挂载工作区：${ac.workspaceDirs.length} 个 · 会话上传文件：${ac.uploadedFilesCount} 个</span>`
      );
      if (ac.customSystemPrompt) {
        skillPills.push(`<span class="po-pill on">已注入本会话 Agent 设定</span>`);
      }
      if (ac.globalAgentSystemPrompt) {
        skillPills.push(`<span class="po-pill on">已注入全局 Agent 指令</span>`);
      }
      $('poSkillsRow').innerHTML = skillPills.join('');
      $('poSystemPromptBox').textContent = ac.systemPrompt || '';

      $('poHistoryCountLabel').textContent = `📜 本轮将携带的历史对话上下文 (${ac.historyCount} 条消息，上限 ${ac.maxTurns} 轮)`;
      $('poHistoryDetails').open = false;
      if (ac.historyDigest.length === 0) {
        $('poHistoryList').innerHTML = `<div class="po-history-row" style="color:var(--text-muted);">当前为首轮对话，无历史消息上下文</div>`;
      } else {
        $('poHistoryList').innerHTML = ac.historyDigest
          .map((h, i) => {
            const roleLabel = h.role === 'user' ? '用户' : '助手';
            const extras = [];
            if (h.attachmentsCount > 0) extras.push(`${h.attachmentsCount} 附件`);
            if (h.imagesCount > 0) extras.push(`${h.imagesCount} 出图`);
            const extraStr = extras.length ? ` [${extras.join(' · ')}]` : '';
            return `
              <div class="po-history-row">
                <span class="po-history-role ${h.role === 'user' ? 'user' : 'assistant'}">#${i + 1} ${roleLabel}</span>
                <span>${escapeHtml(h.preview || '（无文字内容）')}${escapeHtml(extraStr)}</span>
              </div>
            `;
          })
          .join('');
      }
    } else {
      $('poAgentSection').classList.add('hidden');
    }
  }

  function openImageRecordPromptModal(imgObj) {
    state.promptOverviewMode = 'image_record';
    $('poRefreshBtn')?.classList.add('hidden');

    const rawPrompt = String(imgObj.genPrompt || imgObj.genParams?.prompt || '').trim();
    const appliedPrompt = String(imgObj.appliedPrompt || imgObj.genParams?.appliedPrompt || rawPrompt).trim();
    const presetApplied = Boolean(rawPrompt && appliedPrompt && rawPrompt !== appliedPrompt);

    $('poModalTitle').textContent = '📝 该图片实际发送的生图提示词';
    const badge = $('poModeBadge');
    badge.textContent = presetApplied ? '已拼接生图预设' : '已发提示词';
    badge.className = `po-badge ${presetApplied ? 'emerald' : 'amber'}`;
    $('poSubLine').textContent = imgObj.title
      ? `画面标题：${imgObj.title}`
      : '以下展示该图片生成时实际发往生图模型的提示词内容';

    const specs = [
      { label: '生图模型', val: imgObj.model || imgObj.genParams?.model || '-' },
      { label: '生图站点', val: imgObj.stationName || '-' },
      { label: '画幅 / 尺寸', val: imgObj.genParams?.size || imgObj.genParams?.aspectRatio || 'auto' },
      { label: '参考图数量', val: `${imgObj.genParams?.referenceImages?.length || 0} 张` }
    ];
    $('poSpecsGrid').innerHTML = specs
      .map(
        (s) => `
        <div class="po-spec-card">
          <span>${escapeHtml(s.label)}</span>
          <b>${escapeHtml(s.val)}</b>
        </div>
      `
      )
      .join('');

    $('poPresetStatusRow').innerHTML = presetApplied
      ? `<span class="po-pill on">生图预设已自动拼接</span><span class="po-pill">原词 ${rawPrompt.length} 字 → 最终 ${appliedPrompt.length} 字</span>`
      : `<span class="po-pill">最终发送提示词 (${appliedPrompt.length} 字)</span>`;

    $('poImagePromptLabel').textContent = '🎨 实际发往生图模型的完整提示词';
    if (presetApplied) {
      $('poRawImagePromptWrap').classList.remove('hidden');
      $('poRawImagePromptBox').textContent = rawPrompt;
    } else {
      $('poRawImagePromptWrap').classList.add('hidden');
    }
    $('poImageFinalBox').textContent = appliedPrompt || '（无提示词记录）';

    $('poUserTurnSection').classList.add('hidden');
    $('poAgentSection').classList.add('hidden');
    $('promptOverviewModal')?.classList.remove('hidden');
  }

  document.addEventListener('DOMContentLoaded', init);
})();
