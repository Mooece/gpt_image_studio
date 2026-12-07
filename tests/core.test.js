const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  StorageManager,
  parseChannelConnectionInput,
  normalizeBaseUrl,
  composePromptWithPreset
} = require('../electron/storage');
const { buildPromptPreview } = require('../electron/agentService');
const {
  isPathInsideDir,
  resolveAuthorizedPath,
  parseWorldbookJson
} = require('../electron/workspaceService');
const {
  parseSkillMarkdown,
  discoverSkillsForSession
} = require('../electron/skillsService');

function createTempStorage() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-image-studio-test-'));
  const fakeApp = {
    getPath: (name) => path.join(tmpRoot, name || 'userData')
  };
  const storage = new StorageManager(fakeApp, tmpRoot);
  return {
    tmpRoot,
    storage,
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true })
  };
}

test('fresh storage starts clean with no hardcoded stations or keys', () => {
  const { storage, cleanup } = createTempStorage();
  try {
    const cfg = storage.getConfig();
    assert.deepEqual(cfg.stations, []);
    assert.equal(cfg.activeStationId, '');
    assert.ok(!JSON.stringify(cfg).includes('sk-'));
  } finally {
    cleanup();
  }
});

test('packaged portable exe stores data/outputs in PORTABLE_EXECUTABLE_DIR instead of temp unpack dir', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-image-studio-portable-'));
  const prevPortableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  try {
    const fakePortableHost = path.join(tmpRoot, 'user-folder');
    const fakeTempExe = path.join(tmpRoot, 'temp-unpack', 'GPT Image Studio.exe');
    fs.mkdirSync(fakePortableHost, { recursive: true });
    process.env.PORTABLE_EXECUTABLE_DIR = fakePortableHost;

    const fakeApp = {
      getPath: (name) => (name === 'exe' ? fakeTempExe : path.join(tmpRoot, name || 'userData'))
    };
    const storage = new StorageManager(fakeApp, path.join(tmpRoot, 'temp-unpack', 'resources', 'app.asar'));
    assert.equal(storage.dataDir, path.join(fakePortableHost, 'data'));
    assert.equal(storage.defaultOutputDir, path.join(fakePortableHost, 'outputs'));
  } finally {
    if (prevPortableDir === undefined) delete process.env.PORTABLE_EXECUTABLE_DIR;
    else process.env.PORTABLE_EXECUTABLE_DIR = prevPortableDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('parseChannelConnectionInput parses NewAPI JSON, escaped JSON, and plain text', () => {
  const r1 = parseChannelConnectionInput(
    '{"_type":"newapi_channel_conn","key":"sk-demo123456","url":"https://api.example.com/v1"}'
  );
  assert.equal(r1.url, 'https://api.example.com');
  assert.equal(r1.key, 'sk-demo123456');

  const r2 = parseChannelConnectionInput(
    '{"\\_type":"newapi_channel_conn","url":"https\\://relay.example.org/","key":"sk-escaped999"}'
  );
  assert.equal(r2.url, 'https://relay.example.org');
  assert.equal(r2.key, 'sk-escaped999');

  const r3 = parseChannelConnectionInput('接口 https://img.example.net 密钥 sk-plain_demo_8888');
  assert.equal(r3.url, 'https://img.example.net');
  assert.equal(r3.key, 'sk-plain_demo_8888');
  assert.equal(normalizeBaseUrl('https://img.example.net/v1/images/generations'), 'https://img.example.net');
});

test('image preset CRUD supports create, edit by id, same-name overwrite, rename, and delete', () => {
  const { storage, cleanup } = createTempStorage();
  try {
    const c1 = storage.saveImagePreset({
      name: '日系厚涂',
      text: 'anime impasto illustration',
      position: 'suffix'
    });
    assert.equal(c1.overwritten, false);
    assert.equal(c1.config.imagePresets.length, 1);

    // Edit by id
    const c2 = storage.saveImagePreset({
      id: c1.preset.id,
      name: '日系厚涂',
      text: 'anime impasto, rim lighting',
      position: 'prefix'
    });
    assert.equal(c2.overwritten, true);
    assert.equal(c2.preset.id, c1.preset.id);
    assert.equal(c2.preset.position, 'prefix');
    assert.equal(c2.config.imagePresets.length, 1);

    // Overwrite by same name (without id)
    const c3 = storage.saveImagePreset({
      name: '  日系厚涂  ',
      text: 'soft oil painting anime',
      position: 'suffix'
    });
    assert.equal(c3.overwritten, true);
    assert.equal(c3.preset.id, c1.preset.id);
    assert.equal(c3.config.imagePresets.length, 1);

    // Create distinct second preset
    const c4 = storage.saveImagePreset({
      name: '赛博雨夜',
      text: 'cyberpunk neon rain',
      position: 'prefix'
    });
    assert.equal(c4.overwritten, false);
    assert.equal(c4.config.imagePresets.length, 2);

    // Rename first preset
    const c5 = storage.saveImagePreset({
      id: c1.preset.id,
      name: '厚涂V2',
      text: 'soft oil painting v2',
      position: 'suffix'
    });
    assert.equal(c5.preset.name, '厚涂V2');
    assert.equal(c5.config.imagePresets.length, 2);

    // Delete second preset
    const afterDel = storage.deleteImagePreset(c4.preset.id);
    assert.equal(afterDel.imagePresets.length, 1);
    assert.equal(afterDel.imagePresets[0].id, c1.preset.id);
  } finally {
    cleanup();
  }
});

test('image presets respect enable toggle and are strictly isolated from chat LLM system prompt', () => {
  const { storage, cleanup } = createTempStorage();
  try {
    storage.saveConfig({
      defaultImagePresetPrompt: 'GLOBAL_IMG_ONLY_TAG',
      defaultAgentSystemPrompt: '全局对话规则'
    });

    const session = storage.createChatSession({
      title: '隔离测试',
      chatMode: 'agent',
      chatModel: 'gpt-5',
      model: 'gpt-image-1',
      imagePresetPrompt: 'SESSION_IMG_ONLY_TAG',
      imagePresetEnabled: true,
      imagePresetPosition: 'prefix',
      disableGlobalImagePreset: false,
      customSystemPrompt: '角色瞳色为琥珀色'
    });

    const pvOn = buildPromptPreview({
      chatStation: { name: 'ChatStation', chatProtocol: 'responses', supportsTools: 'auto' },
      imageStation: { name: 'ImageStation', defaultModel: 'gpt-image-1' },
      session,
      storage,
      draftText: '绘制古风角色立绘'
    });

    // Image template gets both presets
    assert.equal(pvOn.imagePreset.hasAnyPreset, true);
    assert.ok(pvOn.imagePreset.agentImageTemplate.includes('GLOBAL_IMG_ONLY_TAG'));
    assert.ok(pvOn.imagePreset.agentImageTemplate.includes('SESSION_IMG_ONLY_TAG'));

    // Chat system prompt MUST NOT include image preset text or mention
    assert.ok(!pvOn.agentContext.systemPrompt.includes('GLOBAL_IMG_ONLY_TAG'));
    assert.ok(!pvOn.agentContext.systemPrompt.includes('SESSION_IMG_ONLY_TAG'));
    assert.ok(!pvOn.agentContext.systemPrompt.includes('生图预设提示词'));
    assert.ok(pvOn.agentContext.systemPrompt.includes('角色瞳色为琥珀色'));
    assert.ok(pvOn.agentContext.systemPrompt.includes('全局对话规则'));

    // Toggle session & global presets OFF while keeping text stored
    const offSession = storage.updateChatSessionMeta(session.id, {
      imagePresetEnabled: false,
      disableGlobalImagePreset: true
    });
    assert.equal(offSession.imagePresetPrompt, 'SESSION_IMG_ONLY_TAG');
    assert.equal(
      composePromptWithPreset('原始提示词', { session: offSession, config: storage.getConfig() }),
      '原始提示词'
    );
  } finally {
    cleanup();
  }
});

test('workspace path sandbox blocks traversal and skills discovery loads SKILL.md', () => {
  const { tmpRoot, storage, cleanup } = createTempStorage();
  try {
    const wsDir = path.join(tmpRoot, 'my-project');
    const skillDir = path.join(wsDir, '.agent', 'skills', 'anime-style');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'notes.md'), '# Character Notes\nWhite hair.', 'utf8');
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: anime-style\ndescription: >\n  Clean anime line art helper\n---\nAlways describe lighting.\n',
      'utf8'
    );

    const parsedSkill = parseSkillMarkdown(
      fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'),
      path.join(skillDir, 'SKILL.md')
    );
    assert.equal(parsedSkill.name, 'anime-style');
    assert.match(parsedSkill.description, /Clean anime line art helper/);

    let session = storage.createChatSession({ title: '工作区测试' });
    session = storage.addChatWorkspaceDir(session.id, wsDir);
    session = storage.setChatOutputDir(session.id, path.join(wsDir, 'out'));
    assert.ok(isPathInsideDir(session.outputDirOverride, wsDir));

    // Valid authorized path resolves
    const okRes = resolveAuthorizedPath('my-project/notes.md', { session, storage });
    assert.equal(path.basename(okRes.realPath), 'notes.md');

    // Path traversal outside authorized root must throw
    assert.throws(() => {
      resolveAuthorizedPath('../../etc/passwd', { session, storage });
    });

    // Discover skills in mounted workspace
    const discovered = discoverSkillsForSession(session, storage.getConfig());
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].name, 'anime-style');
    assert.equal(discovered[0].enabled, true);

    // Removing workspace resets redirected gallery back to default
    const afterRemove = storage.removeChatWorkspaceDir(session.id, wsDir);
    assert.equal(afterRemove.outputDirOverride, '');

    // Worldbook parser handles SillyTavern entries object
    const wb = parseWorldbookJson(
      JSON.stringify({
        name: 'TestBook',
        entries: {
          0: { comment: '主角', key: ['龙娘'], content: '白发红瞳' }
        }
      })
    );
    assert.equal(wb.isWorldbook, true);
    assert.equal(wb.entries.length, 1);
    assert.equal(wb.entries[0].title, '主角');
  } finally {
    cleanup();
  }
});
