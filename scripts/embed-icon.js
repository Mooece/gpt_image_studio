const fs = require('fs');
const path = require('path');
const PELibrary = require('pe-library');
const ResEdit = require('resedit');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const projectDir = context.packager?.projectDir || path.resolve(__dirname, '..');
  const iconPath = path.join(projectDir, 'assets', 'icon.ico');
  if (!fs.existsSync(iconPath)) {
    console.warn('[embed-icon] assets/icon.ico not found, skipping');
    return;
  }

  const exeName = `${context.packager.appInfo.productFilename}.exe`;
  const exePath = path.join(context.appOutDir, exeName);
  if (!fs.existsSync(exePath)) {
    console.warn('[embed-icon] executable not found:', exePath);
    return;
  }

  const exeBuf = fs.readFileSync(exePath);
  const exe = PELibrary.NtExecutable.from(exeBuf, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));
  const existingGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const targets =
    existingGroups.length > 0
      ? existingGroups.map((g) => ({ id: g.id, lang: g.lang }))
      : [{ id: 1, lang: 1033 }];

  for (const t of targets) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      t.id,
      t.lang,
      iconFile.icons.map((item) => item.data)
    );
  }

  // Update PE VersionInfo strings so Windows Explorer & Task Manager show GPT Image Studio
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (viList.length > 0) {
    const vi = viList[0];
    const langs = vi.getAllLanguagesForStringValues();
    const targetLang = langs[0] || { lang: 1033, codepage: 1200 };
    vi.setStringValues(targetLang, {
      FileDescription: 'GPT Image Studio',
      ProductName: 'GPT Image Studio',
      InternalName: 'GPT Image Studio',
      OriginalFilename: exeName
    });
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  const outBuf = Buffer.from(exe.generate());
  const tmpPath = `${exePath}.icon.tmp`;
  fs.writeFileSync(tmpPath, outBuf);
  fs.renameSync(tmpPath, exePath);
  console.log(
    `[embed-icon] Embedded ${iconFile.icons.length}-size icon into ${exeName} (${outBuf.length} bytes)`
  );
};
