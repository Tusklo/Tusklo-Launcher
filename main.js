const { app, BrowserWindow, ipcMain, shell, net, dialog } = require('electron');
const dns = require('dns');
// Prefer IPv4 first for older request-based launch/download dependencies on dual-stack networks.
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
const path = require('path');
const fs = require('fs');
const { Client, Authenticator } = require('minecraft-launcher-core');
const { Auth } = require('msmc');
const { spawn } = require('child_process');
const zlib = require('zlib');

const UA = 'TuskloLauncher/1.0';
const crypto = require('crypto');
const root = path.join(app.getPath('userData'), 'game');
const cfgFile = path.join(app.getPath('userData'), 'config.json');
const versionManifestCache = path.join(app.getPath('userData'), 'version-manifest-cache.json');
const defaultCfg = {
  profile: { name: 'main', version: '1.20.1', loader: 'fabric', loaderVersion: null },
  installs: [{ id: 'main', name: 'Основная', version: '1.20.1', loader: 'fabric', loaderVersion: null }], sel: 'main',
  mode: 'offline', nick: 'Player', account: null, accounts: [], activeAccountId: null,
  onboardingComplete: false, curseKey: '', ram: 4,
  lang: 'ru', closeOnLaunch: true, javaPreset: 'default', javaArgs: '', playBackground: null,
};
let storedCfg = {};
let configExisted = fs.existsSync(cfgFile);
try { storedCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch {}
let cfg = { ...defaultCfg, ...storedCfg, profile: { ...defaultCfg.profile, ...(storedCfg.profile || {}) } };
// Миграция старого формата: существующий аккаунт сохраняется при обновлении лаунчера.
if (configExisted && !Array.isArray(storedCfg.accounts)) {
  const oldMode = storedCfg.mode === 'ms' && storedCfg.account ? 'ms' : 'offline';
  cfg.accounts = [{
    id: crypto.randomUUID(), mode: oldMode, nick: storedCfg.nick || 'Player',
    ...(oldMode === 'ms' ? { auth: storedCfg.account, uuid: storedCfg.account?.profile?.id || null } : {}),
  }];
  cfg.activeAccountId = cfg.accounts[0].id;
  cfg.onboardingComplete = true;
}
if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
if (cfg.accounts.length && !cfg.accounts.some(a => a.id === cfg.activeAccountId)) cfg.activeAccountId = cfg.accounts[0].id;
function syncLegacyAccountFields() {
  const active = cfg.accounts.find(a => a.id === cfg.activeAccountId);
  if (!active) return;
  cfg.mode = active.mode;
  cfg.nick = active.nick;
  cfg.account = active.mode === 'ms' ? active.auth : null;
  cfg.onboardingComplete = true;
}
syncLegacyAccountFields();
function publicConfig() {
  const out = { ...cfg, accounts: cfg.accounts.map(({ id, mode, nick }) => ({ id, mode, nick })) };
  delete out.account;
  return out;
}
// Ключ CurseForge API. Чтобы заменить, поменяй значение здесь.
const CF_KEY = '$2a$10$97RosohuBjHvm8dPXRBED.tWFuiQcJrKVIGQq0so6Fl1EZ2o6t3Ja';
const save = () => { fs.mkdirSync(path.dirname(cfgFile), { recursive: true }); fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2)); };
const BACKGROUNDS = ['wallpaper-1.jpg','wallpaper-2.jpg','wallpaper-3.jpg','wallpaper-4.jpg','wallpaper-5.jpg'];
function rotateBackground() {
  const choices = BACKGROUNDS.filter(name => name !== cfg.playBackground);
  cfg.playBackground = choices[Math.floor(Math.random() * choices.length)] || BACKGROUNDS[0];
  save();
}

let win;
const send = (ch, d) => win && !win.isDestroyed() && win.webContents.send(ch, d);

const nf = (u, o) => (net && net.fetch ? net.fetch(u, o) : fetch(u, o));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = async (url, headers = {}, tries = 3) => {
  for (let a = 1; ; a++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const r = await nf(url, { headers: { 'User-Agent': UA, ...headers }, signal: controller.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      const reason = e?.name === 'AbortError' ? 'Превышено время ожидания ответа сервера' : e.message;
      if (a >= tries) throw new Error(`${reason} (${url})`);
      await sleep(500 * a);
    } finally { clearTimeout(timeout); }
  }
};
const dl = async (url, file, tries = 4, timeoutMs = 90000) => {
  for (let a = 1; ; a++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const r = await nf(url, { headers: { 'User-Agent': UA }, signal: controller.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const body = Buffer.from(await r.arrayBuffer());
      if (!body.length) throw new Error('Сервер вернул пустой файл');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + '.part', body);
      fs.renameSync(file + '.part', file);
      return;
    } catch (e) {
      try { fs.rmSync(file + '.part', { force: true }); } catch {}
      const reason = e?.name === 'AbortError' ? 'Истекло время ожидания загрузки' : e.message;
      if (a >= tries) throw new Error(`${reason} (${url})`);
      await sleep(600 * a);
    } finally { clearTimeout(timeout); }
  }
};
const gameDir = () => path.join(root, 'instances', cfg.profile.name);
const modsDir = () => {
  const d = path.join(gameDir(), 'mods');
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const packsDir = () => {
  const d = path.join(gameDir(), 'resourcepacks');
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const CF_LOADER = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 };
const CF_CLASS = { mod: 6, resourcepack: 12, shader: 6552, modpack: 4471 };
const MR_TYPE = { mod: 'mod', resourcepack: 'resourcepack', shader: 'shader', modpack: 'modpack' };
const MOD_LOADERS = new Set(['fabric', 'quilt', 'forge', 'neoforge']);
const KIND_DIR = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' };
const KIND_EXT = { mod: '.jar', resourcepack: '.zip', shader: '.zip' };
const instancePath = name => path.join(root, 'instances', name);
const dirForKind = (kind, base = gameDir()) => {
  const dir = path.join(base, KIND_DIR[kind] || 'mods');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

/* ---------- Modrinth ---------- */
async function mrSearch(q, offset, kind = 'mod') {
  const { version, loader } = cfg.profile;
  const facets = [[`project_type:${MR_TYPE[kind] || 'mod'}`]];
  if (kind !== 'modpack') facets.push([`versions:${version}`]);
  if (kind === 'mod' && MOD_LOADERS.has(loader)) facets.push([`categories:${loader}`]);
  const u = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(q)}&limit=20&offset=${offset}&index=${q ? 'relevance' : 'downloads'}&facets=${encodeURIComponent(JSON.stringify(facets))}`;
  const j = await get(u);
  return j.hits.map(h => ({ id: h.project_id, slug: h.slug, src: 'modrinth', title: h.title,
    desc: h.description, icon: h.icon_url, downloads: h.downloads, author: h.author }));
}
async function mrInstall(id, kind = 'mod', seen = new Set(), base = gameDir()) {
  if (seen.has(id)) return [];
  seen.add(id);
  const { version, loader } = cfg.profile;
  let qs = `game_versions=${encodeURIComponent(JSON.stringify([version]))}`;
  if (kind === 'mod' && MOD_LOADERS.has(loader)) qs += `&loaders=${encodeURIComponent(JSON.stringify([loader]))}`;
  const vs = await get(`https://api.modrinth.com/v2/project/${id}/version?${qs}`);
  if (!vs.length) throw new Error(`Нет версии для ${version} / ${loader}`);
  const ver = vs[0], f = ver.files.find(x => x.primary) || ver.files[0];
  if (!f?.url) throw new Error('В Modrinth не найден файл для скачивания.');
  await dl(f.url, path.join(dirForKind(kind, base), path.basename(f.filename)));
  let out = [f.filename];
  for (const d of kind === 'mod' ? ver.dependencies || [] : []) {
    if (d.dependency_type === 'required' && d.project_id) {
      try { out = out.concat(await mrInstall(d.project_id, 'mod', seen, base)); }
      catch (e) { send('log', `Зависимость ${d.project_id}: ${e.message}`); }
    }
  }
  return out;
}

/* ---------- CurseForge ---------- */
const cf = async p => {
  try { return await get('https://api.curseforge.com/v1' + p, { 'x-api-key': CF_KEY }); }
  catch (e) { throw new Error('CurseForge недоступен, попробуй Modrinth. ' + e.message); }
};
async function cfSearch(q, offset, kind = 'mod') {
  const { version, loader } = cfg.profile;
  let p = `/mods/search?gameId=432&classId=${CF_CLASS[kind] || CF_CLASS.mod}&pageSize=20&index=${offset}&sortField=${q ? 1 : 2}&sortOrder=desc`;
  if (kind !== 'modpack') p += `&gameVersion=${encodeURIComponent(version)}`;
  if (q) p += `&searchFilter=${encodeURIComponent(q)}`;
  if (kind === 'mod' && CF_LOADER[loader]) p += `&modLoaderType=${CF_LOADER[loader]}`;
  const j = await cf(p);
  return j.data.map(m => ({ id: String(m.id), slug: m.slug || '', src: 'curseforge', title: m.name,
    desc: m.summary, icon: m.logo && m.logo.thumbnailUrl, downloads: m.downloadCount, mainFileId: m.mainFileId || null,
    author: (m.authors && m.authors[0] && m.authors[0].name) || '' }));
}
async function cfInstall(id, kind = 'mod', base = gameDir()) {
  const { version, loader } = cfg.profile;
  let p = `/mods/${id}/files?gameVersion=${encodeURIComponent(version)}&pageSize=1`;
  if (kind === 'mod' && CF_LOADER[loader]) p += `&modLoaderType=${CF_LOADER[loader]}`;
  const j = await cf(p), f = j.data[0];
  if (!f) throw new Error(`Нет версии для ${version} / ${loader}`);
  if (!f.downloadUrl) throw new Error('Автор отключил скачивание вне сайта CurseForge');
  await dl(f.downloadUrl, path.join(dirForKind(kind, base), path.basename(f.fileName)));
  return [f.fileName];
}

/* ---------- ZIP / modpack support ---------- */
function zipEntries(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || eocd + 22 > buffer.length) throw new Error('Некорректный ZIP-архив модпака.');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Error('ZIP64-модпаки пока не поддерживаются.');
  if (count > 20000) throw new Error('В ZIP слишком много файлов для безопасного импорта.');
  let expandedTotal = 0;
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (offset < 0 || offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('Повреждённый каталог ZIP.');
    const flags = buffer.readUInt16LE(offset + 8), method = buffer.readUInt16LE(offset + 10);
    const size = buffer.readUInt32LE(offset + 20), nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30), commentLen = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    if (offset + 46 + nameLen + extraLen + commentLen > buffer.length) throw new Error('Повреждённая запись ZIP.');
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    offset += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/')) continue;
    if (flags & 1) throw new Error('Зашифрованные ZIP-модпаки не поддерживаются.');
    if (local < 0 || local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw new Error('Повреждённый файл внутри ZIP.');
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (dataStart < 0 || dataStart + size > buffer.length) throw new Error('Файл ZIP обрезан или повреждён.');
    const compressed = buffer.subarray(dataStart, dataStart + size);
    const data = method === 0 ? Buffer.from(compressed) : method === 8 ? zlib.inflateRawSync(compressed, { maxOutputLength: 256 * 1024 * 1024 }) : null;
    if (!data) throw new Error(`Неподдерживаемый тип сжатия ZIP: ${method}`);
    expandedTotal += data.length;
    if (expandedTotal > 512 * 1024 * 1024) throw new Error('Распакованный модпак превышает лимит 512 МБ.');
    entries.set(name, data);
  }
  return entries;
}
function safeTarget(base, relative) {
  const clean = String(relative || '').replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.split('/').includes('..'))
    throw new Error('Архив содержит небезопасный путь: ' + clean);
  const target = path.resolve(base, ...clean.split('/'));
  const rel = path.relative(path.resolve(base), target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Путь файла выходит за пределы сборки.');
  return target;
}
function copyZipPrefix(entries, prefix, destination) {
  let count = 0;
  const marker = prefix.replace(/\\/g, '/').replace(/\/$/, '') + '/';
  for (const [name, data] of entries) {
    if (!name.startsWith(marker)) continue;
    const relative = name.slice(marker.length);
    if (!relative) continue;
    const target = safeTarget(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data); count++;
  }
  return count;
}
function verifyHash(buffer, hashes = {}) {
  for (const algorithm of ['sha1', 'sha512']) {
    if (hashes[algorithm]) {
      const actual = crypto.createHash(algorithm).update(buffer).digest('hex');
      if (actual.toLowerCase() !== String(hashes[algorithm]).toLowerCase()) return false;
    }
  }
  return true;
}
function newInstance(name, version, loader, loaderVersion) {
  const id = 'pack-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const installation = { id, name: String(name || 'Modpack').slice(0, 48), version, loader, loaderVersion: loaderVersion || null, type: 'modpack' };
  cfg.installs.push(installation); cfg.sel = id;
  cfg.profile = { name: id, version, loader, loaderVersion: loaderVersion || null };
  save(); fs.mkdirSync(gameDir(), { recursive: true });
  send('packInstance', { installs: cfg.installs, sel: cfg.sel });
  return installation;
}
function parsePackLoader(deps) {
  if (deps.forge) return { loader: 'forge', loaderVersion: deps.forge };
  if (deps.neoforge) return { loader: 'neoforge', loaderVersion: deps.neoforge };
  if (deps['fabric-loader']) return { loader: 'fabric', loaderVersion: deps['fabric-loader'] };
  if (deps['quilt-loader']) return { loader: 'quilt', loaderVersion: deps['quilt-loader'] };
  return { loader: 'vanilla', loaderVersion: null };
}
function parseCfLoader(manifest) {
  const item = (manifest.minecraft?.modLoaders || []).find(x => x.primary) || manifest.minecraft?.modLoaders?.[0];
  if (!item?.id) return { loader: 'vanilla', loaderVersion: null };
  const m = /^(forge|neoforge|fabric|quilt)-(.+)$/i.exec(item.id);
  if (!m) throw new Error('Неподдерживаемый загрузчик в CurseForge-модпаке: ' + item.id);
  return { loader: m[1].toLowerCase(), loaderVersion: m[2] };
}
async function preparePackInstallation(name, version, loader, loaderVersion) {
  const previous = { sel: cfg.sel, profile: { ...cfg.profile } };
  const inst = newInstance(name, version, loader, loaderVersion);
  try {
    send('packProgress', 'Скачиваем Minecraft и подготавливаем загрузчик…');
    await downloadVersion(version); await ensureJava(version);
    if (loader !== 'vanilla') await ensureSelectedLoader(version, loader, loaderVersion);
    return inst;
  } catch (error) {
    cfg.installs = cfg.installs.filter(item => item.id !== inst.id);
    cfg.sel = previous.sel;
    cfg.profile = previous.profile;
    save();
    try { fs.rmSync(instancePath(inst.id), { recursive: true, force: true }); } catch {}
    send('packInstance', { installs: cfg.installs, sel: cfg.sel });
    throw error;
  }
}
async function installMrPackArchive(buffer, name) {
  const entries = zipEntries(buffer), raw = entries.get('modrinth.index.json');
  if (!raw) throw new Error('В архиве нет modrinth.index.json.');
  const index = JSON.parse(raw.toString('utf8'));
  if (index.formatVersion !== 1 || index.game !== 'minecraft') throw new Error('Неподдерживаемый формат Modrinth-модпака.');
  const deps = index.dependencies || {}, version = deps.minecraft;
  if (!version) throw new Error('В модпаке не указана версия Minecraft.');
  const loaderData = parsePackLoader(deps);
  const inst = await preparePackInstallation(name || index.name || 'Modpack', version, loaderData.loader, loaderData.loaderVersion);
  const dest = gameDir(), files = (index.files || []).filter(f => f.env?.client !== 'unsupported');
  let done = 0; const failed = [];
  for (const item of files) {
    try {
      const target = safeTarget(dest, item.path);
      const url = (item.downloads || []).find(u => /^https:\/\//i.test(u));
      if (!url) throw new Error('В манифесте нет HTTPS-ссылки на файл.');
      await dl(url, target);
      const data = fs.readFileSync(target);
      if (!verifyHash(data, item.hashes)) { fs.rmSync(target, { force: true }); throw new Error('Не совпала контрольная сумма.'); }
      done++;
    } catch (error) { failed.push(`${item.path}: ${error.message}`); }
    send('packProgress', `Файлы модпака: ${done + failed.length}/${files.length}`);
  }
  const overrides = copyZipPrefix(entries, 'overrides', dest) + copyZipPrefix(entries, 'client-overrides', dest);
  return { installation: inst, files: done, overrides, failed };
}
async function installCfPackArchive(buffer, name) {
  const entries = zipEntries(buffer), raw = entries.get('manifest.json');
  if (!raw) throw new Error('В ZIP нет manifest.json. Это не модпак CurseForge.');
  const manifest = JSON.parse(raw.toString('utf8')), version = manifest.minecraft?.version;
  if (!version) throw new Error('В manifest.json не указана версия Minecraft.');
  const loaderData = parseCfLoader(manifest);
  const inst = await preparePackInstallation(name || manifest.name || 'CurseForge Modpack', version, loaderData.loader, loaderData.loaderVersion);
  const dest = gameDir(), files = manifest.files || [], installed = [], failed = [];
  for (const item of files) {
    if (item.required === false) continue;
    try {
      const response = await cf(`/mods/${item.projectID}/files/${item.fileID}`), file = response.data;
      if (!file?.downloadUrl) throw new Error('CurseForge не предоставил прямую ссылку.');
      const filename = path.basename(file.fileName || `${item.projectID}-${item.fileID}.jar`);
      await dl(file.downloadUrl, path.join(dirForKind('mod', dest), filename)); installed.push(filename);
    } catch (e) { failed.push(`${item.projectID}/${item.fileID}: ${e.message}`); }
    send('packProgress', `Моды модпака: ${installed.length + failed.length}/${files.length}`);
  }
  const overrides = copyZipPrefix(entries, manifest.overrides || 'overrides', dest);
  return { installation: inst, files: installed.length, overrides, failed };
}
async function installPackFromProvider(src, id, name, fileId = null) {
  const tempDir = path.join(app.getPath('temp'), 'tusklo-pack-' + crypto.randomBytes(5).toString('hex'));
  const archive = path.join(tempDir, 'pack.zip'); fs.mkdirSync(tempDir, { recursive: true });
  try {
    send('packProgress', 'Получаем версию модпака…');
    if (src === 'modrinth') {
      const versions = await get(`https://api.modrinth.com/v2/project/${encodeURIComponent(id)}/version`);
      const version = versions.find(v => (v.game_versions || []).includes(cfg.profile.version)) || versions[0];
      const file = version?.files?.find(f => f.primary) || version?.files?.[0];
      if (!file?.url) throw new Error('У модпака нет доступной версии.');
      await dl(file.url, archive);
      return await installMrPackArchive(fs.readFileSync(archive), name);
    }
    const response = fileId ? await cf(`/mods/${id}/files/${fileId}`) : await cf(`/mods/${id}/files?pageSize=1&index=0`);
    const file = response.data?.[0] || response.data;
    if (!file?.downloadUrl) throw new Error('Не удалось получить архив модпака CurseForge.');
    await dl(file.downloadUrl, archive);
    return await installCfPackArchive(fs.readFileSync(archive), name);
  } finally { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
}
async function importPackFile() {
  const picked = await dialog.showOpenDialog(win, { title: 'Импортировать модпак', properties: ['openFile'], filters: [{ name: 'Minecraft modpacks', extensions: ['mrpack', 'zip'] }] });
  if (picked.canceled || !picked.filePaths[0]) return null;
  const file = picked.filePaths[0], buffer = fs.readFileSync(file), name = path.basename(file, path.extname(file));
  const entries = zipEntries(buffer);
  return entries.has('modrinth.index.json') ? installMrPackArchive(buffer, name) : installCfPackArchive(buffer, name);
}
function decodeHtmlEntities(value) {
  return String(value || '').replace(/&amp;/gi, '&').replace(/&#0?39;/gi, "'")
    .replace(/&quot;/gi, '"').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}
function stripHtml(value) {
  return decodeHtmlEntities(String(value || '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}
function parseOptiFineReleases(html) {
  const releases = new Map();
  const linkPattern = /href\s*=\s*["']([^"']*(?:adloadx|downloadx)[^"']*[?&]f=([^&"']+\.jar)[^"']*)["']/gi;
  for (const match of html.matchAll(linkPattern)) {
    let filename;
    try { filename = decodeURIComponent(match[2]); } catch { filename = match[2]; }
    if (!/^(?:preview_)?OptiFine_[A-Za-z0-9._-]+\.jar$/i.test(filename)) continue;
    const mcMatch = filename.match(/^(?:preview_)?OptiFine_([0-9][0-9.]*)_HD_U_/i);
    if (!mcMatch) continue;
    const index = match.index || 0;
    const rowStart = html.lastIndexOf('<tr', index);
    const rowEnd = html.indexOf('</tr>', index);
    const context = rowStart >= 0 && rowEnd > index
      ? html.slice(rowStart, rowEnd + 5)
      : html.slice(Math.max(0, index - 700), Math.min(html.length, index + 900));
    const text = stripHtml(context);
    const forgeMatch = text.match(/\bForge\s*(?:version\s*)?(N\/A|#?[0-9][A-Za-z0-9._-]*)/i);
    const neoMatch = text.match(/\bNeoForge\s*#?\s*(N\/A|[0-9][A-Za-z0-9._-]*)/i);
    const rawForgeVersion = forgeMatch && !/^N\/A$/i.test(forgeMatch[1]) ? forgeMatch[1].replace(/^#/, '') : null;
    // Values such as Forge #2847 are build identifiers, not installable Forge Maven versions.
    const forgeVersion = rawForgeVersion && rawForgeVersion.includes('.') ? rawForgeVersion : null;
    const neoForgeVersion = neoMatch && !/^N\/A$/i.test(neoMatch[1]) ? neoMatch[1].replace(/^#/, '') : null;
    const old = releases.get(filename);
    if (!old || (!old.forgeVersion && !old.neoForgeVersion)) {
      releases.set(filename, { filename, mcVersion: mcMatch[1], forgeVersion, neoForgeVersion,
        preview: /^preview_/i.test(filename) || /_pre\d+/i.test(filename), label: filename.replace(/^preview_/i, '').replace(/^OptiFine_/, '').replace(/\.jar$/i, '') });
    }
  }
  return [...releases.values()];
}

/** Fetch the official OptiFine release list and select a build for this Minecraft version.
 * Prefer stable builds, and never guess a Forge/NeoForge version when the official page
 * does not publish one.
 */
async function getOptiFineBuild(mcVersion) {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(mcVersion || ''))) {
    throw new Error(`Некорректная версия Minecraft для OptiFine: ${mcVersion}`);
  }

  const urls = [
    'https://optifine.net/downloads?lang=en',
    'https://www.optifine.net/downloads?lang=en',
  ];
  const errors = [];

  for (const url of urls) {
    try {
      const response = await nf(url, {
        headers: {
          'User-Agent': UA,
          'Accept': 'text/html,application/xhtml+xml',
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (response.url && !isOfficialOptiFineUrl(response.url)) {
        throw new Error('Список версий перенаправлен на посторонний домен.');
      }
      const html = await response.text();
      if (!html || html.length < 500 || !/<html[\s>]/i.test(html)) {
        throw new Error('Официальный сайт вернул пустую или некорректную HTML-страницу.');
      }

      const all = parseOptiFineReleases(html);
      const forMinecraft = all.filter(build => build.mcVersion === mcVersion);
      const compatible = forMinecraft.filter(build => build.forgeVersion || build.neoForgeVersion);
      if (!compatible.length) {
        if (forMinecraft.length) {
          throw new Error(`OptiFine есть для Minecraft ${mcVersion}, но официальный список не указывает совместимую версию Forge/NeoForge. Tusklo не будет подбирать её наугад.`);
        }
        throw new Error(`На официальной странице OptiFine не найдена сборка для Minecraft ${mcVersion}.`);
      }

      // The official page orders recent releases first. Prefer stable; use preview only
      // when no compatible stable build exists.
      const build = compatible.find(item => !item.preview) || compatible[0];
      return { ...build };
    } catch (error) {
      errors.push(`${new URL(url).hostname}: ${error.message}`);
    }
  }

  throw new Error('Не удалось получить совместимую сборку OptiFine. ' + errors.join(' | '));
}
function optiFineMarkerPath(base = gameDir()) { return path.join(base, '.tusklo-optifine.json'); }
function readOptiFineMarker(base = gameDir()) {
  try { return JSON.parse(fs.readFileSync(optiFineMarkerPath(base), 'utf8')); } catch { return null; }
}
function isOptiFineJarBuffer(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 1024 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return false;
    return [...zipEntries(buffer).keys()].some(n => /^(optifine\/|net\/optifine\/)/i.test(n));
  } catch { return false; }
}
function isOptiFineJarFile(file) {
  try { return fs.existsSync(file) && isOptiFineJarBuffer(fs.readFileSync(file)); }
  catch { return false; }
}
function isOfficialOptiFineUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && (u.hostname === 'optifine.net' || u.hostname.endsWith('.optifine.net'));
  } catch { return false; }
}
async function fetchOptiFineJar(filename) {
  if (!/^(?:preview_)?OptiFine_[A-Za-z0-9._-]+\.jar$/i.test(filename))
    throw new Error('Некорректное имя файла OptiFine.');

  const startUrl = `https://optifine.net/adloadx?f=${encodeURIComponent(filename)}`;
  const tempDir = path.join(app.getPath('userData'), 'download-cache', 'optifine');
  const tempFile = path.join(tempDir, `${crypto.randomBytes(8).toString('hex')}-${filename}`);
  fs.mkdirSync(tempDir, { recursive: true });

  return new Promise((resolve, reject) => {
    let downloadWindow = null;
    let settled = false;
    let downloadStarted = false;
    let pollTimer = null;
    let revealTimer = null;
    let timeoutTimer = null;
    let downloadSession = null;

    const cleanup = () => {
      clearInterval(pollTimer);
      clearTimeout(revealTimer);
      clearTimeout(timeoutTimer);
      if (downloadSession && onWillDownload) downloadSession.removeListener('will-download', onWillDownload);
      try { fs.rmSync(tempFile, { force: true }); } catch {}
      if (downloadWindow && !downloadWindow.isDestroyed()) downloadWindow.close();
    };
    const finish = (error, buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve(buffer);
    };
    const onWillDownload = (_event, item) => {
      const sourceUrl = item.getURL();
      if (!isOfficialOptiFineUrl(sourceUrl)) {
        item.cancel();
        send('log', 'Заблокирована загрузка OptiFine с постороннего адреса.');
        return;
      }
      if (downloadStarted) { item.cancel(); return; }
      downloadStarted = true;
      item.setSavePath(tempFile);
      send('log', `Получен файл с официального сайта OptiFine: ${filename}. Проверяем загрузку…`);
      item.on('updated', (_event, state) => {
        if (state === 'interrupted') finish(new Error('Загрузка OptiFine прервалась. Проверь интернет и повтори установку.'));
      });
      item.once('done', (_event, state) => {
        if (state !== 'completed') {
          finish(new Error(`Официальное зеркало OptiFine не завершило загрузку (состояние: ${state}).`));
          return;
        }
        try {
          const bytes = fs.readFileSync(tempFile);
          if (!isOptiFineJarBuffer(bytes)) {
            finish(new Error('OptiFine вернул не JAR-файл, а HTML-страницу или повреждённый архив. Tusklo не установил этот файл.'));
            return;
          }
          finish(null, bytes);
        } catch (error) { finish(new Error('Не удалось проверить JAR OptiFine: ' + error.message)); }
      });
    };

    try {
      downloadWindow = new BrowserWindow({
        width: 640, height: 440, minWidth: 520, minHeight: 360,
        show: false, autoHideMenuBar: true,
        title: 'Официальная загрузка OptiFine',
        parent: win && !win.isDestroyed() ? win : undefined,
        webPreferences: {
          partition: 'persist:tusklo-optifine',
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      downloadSession = downloadWindow.webContents.session;
      downloadSession.on('will-download', onWillDownload);
      downloadWindow.webContents.setWindowOpenHandler(({ url }) => {
        // Не открываем рекламные/внешние страницы; ссылку загрузки обрабатываем в текущем окне.
        return isOfficialOptiFineUrl(url) ? { action: 'allow' } : { action: 'deny' };
      });
      downloadWindow.webContents.on('will-navigate', (event, url) => {
        if (!isOfficialOptiFineUrl(url)) event.preventDefault();
      });
      downloadWindow.once('closed', () => {
        if (!settled) finish(new Error('Окно официальной загрузки OptiFine было закрыто.'));
      });

      timeoutTimer = setTimeout(() => {
        finish(new Error('Истекло время ожидания загрузки OptiFine. Официальное зеркало не отдало JAR.'));
      }, 180000);

      downloadWindow.loadURL(startUrl, { userAgent: UA }).then(() => {
        if (settled || !downloadWindow || downloadWindow.isDestroyed()) return;
        downloadWindow.show();
        send('log', 'Открыто официальное зеркало OptiFine. Tusklo пытается получить JAR автоматически…');
      }).catch(error => {
        if (!downloadStarted) finish(new Error('Не удалось открыть официальное зеркало OptiFine: ' + error.message));
      });

      // На adloadx есть кнопка Download. Берём именно ссылку с токеном из текущей страницы
      // и открываем её в том же Chromium-сеансе, чтобы сохранились cookies и Referer.
      pollTimer = setInterval(async () => {
        if (settled || downloadStarted || !downloadWindow || downloadWindow.isDestroyed()) return;
        try {
          const href = await downloadWindow.webContents.executeJavaScript(`(() => {
            const expected = ${JSON.stringify(filename)};
            for (const a of Array.from(document.querySelectorAll('a[href]'))) {
              try {
                const u = new URL(a.href, location.href);
                if (u.protocol === 'https:' && u.hostname === 'optifine.net' && /\\/downloadx?$/i.test(u.pathname)
                    && u.searchParams.get('f') === expected && /download/i.test((a.innerText || a.textContent || '').trim())) return u.href;
              } catch {}
            }
            return null;
          })()`, true);
          if (href && isOfficialOptiFineUrl(href)) {
            clearInterval(pollTimer);
            send('log', 'Переходим по официальной ссылке OptiFine и перехватываем JAR…');
            downloadWindow.loadURL(href, { httpReferrer: startUrl, userAgent: UA }).catch(error => {
              if (!downloadStarted && !settled) send('log', 'Зеркало OptiFine пока не начало отдавать файл: ' + error.message);
            });
          }
        } catch {}
      }, 900);

      revealTimer = setTimeout(() => {
        if (!settled && !downloadStarted && downloadWindow && !downloadWindow.isDestroyed()) {
          downloadWindow.show();
          send('log', 'Если сайт OptiFine показывает дополнительную кнопку Download, нажми её в небольшом окне — Tusklo сам перехватит и проверит JAR.');
        }
      }, 12000);
    } catch (error) {
      finish(new Error('Не удалось подготовить загрузку OptiFine: ' + error.message));
    }
  });
}
async function ensureNeoForgeForOptiFine(mcVersion, shortVersion) {
  const response = await nf('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml', { headers: { 'User-Agent': UA } });
  if (!response.ok) throw new Error('Не удалось получить версии NeoForge: HTTP ' + response.status);
  const xml = await response.text();
  const versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1]);
  const parts = mcVersion.split('.').map(Number);
  const prefix = parts[0] === 1 ? `${parts[1]}.${parts[2] ?? 0}.` : `${parts[0]}.${parts[1]}.`;
  const available = versions.filter(v => v.startsWith(prefix) && !/(alpha|beta|rc)/i.test(v));
  const target = available.find(v => v === shortVersion || v.endsWith('.' + shortVersion));
  if (!target) throw new Error(`Совместимая версия NeoForge #${shortVersion} не найдена для Minecraft ${mcVersion}.`);
  return ensureNeoForge(mcVersion, target);
}
async function installOptiFineMod(mcVersion) {
  send('log', `Поиск совместимой версии OptiFine для Minecraft ${mcVersion}…`);
  const mods = dirForKind('mod', gameDir());
  let marker = readOptiFineMarker();
  let build = marker?.mcVersion === mcVersion && marker.build && isOptiFineJarFile(path.join(mods, marker.build.filename))
    ? marker.build : null;

  // Если этот профиль уже настроен, повторный запуск может работать и без доступа к сайту OptiFine.
  if (!build) build = await getOptiFineBuild(mcVersion);
  if (build.preview) {
    const answer = await dialog.showMessageBox(win, {
      type: 'warning', title: 'Предварительная версия OptiFine',
      message: `${build.filename} — предварительная сборка OptiFine.`,
      detail: 'Такая версия может быть нестабильной, несовместимой с другими модами или зависать при запуске Minecraft. Продолжить установку?',
      buttons: ['Продолжить', 'Отмена'], defaultId: 1, cancelId: 1,
    });
    if (answer.response !== 0) throw new Error('Установка preview-версии OptiFine отменена.');
  }
  let custom;
  if (build.forgeVersion) {
    send('log', `OptiFine ${build.label}: устанавливаем Forge ${build.forgeVersion}…`);
    custom = await ensureForge(mcVersion, build.forgeVersion);
  } else {
    send('log', `OptiFine ${build.label}: устанавливаем NeoForge #${build.neoForgeVersion}…`);
    custom = await ensureNeoForgeForOptiFine(mcVersion, build.neoForgeVersion);
  }

  const target = path.join(mods, build.filename);
  if (!isOptiFineJarFile(target)) {
    send('log', `Скачивание OptiFine с официального зеркала: ${build.filename}…`);
    const jar = await fetchOptiFineJar(build.filename);
    // Не допускаем одновременную загрузку нескольких версий OptiFine в одну сборку.
    for (const name of fs.readdirSync(mods)) {
      if (/^(?:preview_)?OptiFine_.*\.jar$/i.test(name) && name !== build.filename) {
        const oldFile = path.join(mods, name);
        try { fs.renameSync(oldFile, oldFile + '.disabled'); } catch {}
      }
    }
    const part = target + '.part';
    fs.writeFileSync(part, jar);
    fs.renameSync(part, target);
  } else {
    send('log', `OptiFine уже установлен: ${build.filename}`);
  }

  fs.writeFileSync(optiFineMarkerPath(), JSON.stringify({ mcVersion, build, installedAt: Date.now(), custom }, null, 2));
  send('log', `OptiFine установлен в ${mods}.`);
  return custom;
}
/* ---------- Fabric / Quilt (с зеркалом на случай блокировки fabricmc.net) ---------- */
let mirrorFirst = false;
async function tryUrls(urls, fn) {
  const list = mirrorFirst ? [...urls].reverse() : urls;
  let last;
  for (const u of list) {
    try {
      const r = await fn(u);
      if (u !== urls[0]) mirrorFirst = true; // основной адрес недоступен: дальше идём сразу в зеркало
      return r;
    } catch (e) { last = e; }
  }
  throw last;
}
const MIRROR = 'https://bmclapi2.bangbang93.com';
// Forge files are mirrored by BMCLAPI. The NJU university mirror is a secondary
// fallback carrying the same BMCLAPI Maven tree. Keep the official Maven as last resort.
const BMCLAPI_MAVEN = `${MIRROR}/maven/`;
const NJU_BMCLAPI_MAVEN = 'https://mirror.nju.edu.cn/bmclapi/';

function parseForgePromotionPayload(data, mc) {
  const keys = [`${mc}-recommended`, `${mc}-latest`];
  for (const key of keys) {
    const value = data?.promos?.[key] ?? data?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value?.build?.version) return String(value.build.version);
    if (value?.version) return String(value.version);
  }
  const items = Array.isArray(data) ? data
    : Array.isArray(data?.forgebuilds) ? data.forgebuilds
    : Array.isArray(data?.data) ? data.data
    : (data && typeof data === 'object' ? [data] : []);
  for (const key of keys) {
    const item = items.find(x => x?.name === key || x?.id === key);
    if (item?.build?.version) return String(item.build.version);
    if (item?.version) return String(item.version);
  }
  return null;
}

async function getForgePromotionVersion(mc) {
  const sources = [
    { name: 'BMCLAPI', url: `${MIRROR}/forge/promos` },
    { name: 'Forge official', url: 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json' },
    { name: 'BMCLAPI Maven', url: `${BMCLAPI_MAVEN}net/minecraftforge/forge/promotions_slim.json` },
  ];
  const errors = [];
  for (const source of sources) {
    try {
      const data = await get(source.url, {}, 1);
      const version = parseForgePromotionPayload(data, mc);
      if (!version) throw new Error(`В ответе нет рекомендованной/последней версии для Minecraft ${mc}`);
      send('log', `Список версий Forge получен: ${source.name}.`);
      return version;
    } catch (error) {
      errors.push(`${source.name}: ${error.message}`);
    }
  }
  throw new Error(`Не удалось получить список версий Forge. ${errors.join(' | ')}`);
}

function isJarFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const signature = Buffer.alloc(4);
    const read = fs.readSync(fd, signature, 0, 4, 0);
    return read === 4 && signature[0] === 0x50 && signature[1] === 0x4b &&
      ([0x03, 0x05, 0x07].includes(signature[2]));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

async function downloadForgeInstaller(mc, version, targetFile) {
  const artifactPath = `net/minecraftforge/forge/${mc}-${version}/forge-${mc}-${version}-installer.jar`;
  const sources = [
    {
      name: 'BMCLAPI',
      url: `${MIRROR}/forge/download?mcversion=${encodeURIComponent(mc)}&version=${encodeURIComponent(version)}&category=installer&format=jar`,
      mirrorUrl: BMCLAPI_MAVEN,
    },
    {
      name: 'BMCLAPI Maven',
      url: BMCLAPI_MAVEN + artifactPath,
      mirrorUrl: BMCLAPI_MAVEN,
    },
    {
      name: 'NJU (BMCLAPI mirror)',
      url: NJU_BMCLAPI_MAVEN + artifactPath,
      mirrorUrl: NJU_BMCLAPI_MAVEN,
    },
    {
      name: 'Forge official',
      url: `https://maven.minecraftforge.net/${artifactPath}`,
      mirrorUrl: null,
    },
  ];
  const errors = [];
  for (const source of sources) {
    const tempFile = `${targetFile}.${Date.now()}.download`;
    try {
      send('log', `Загрузка установщика Forge через ${source.name}…`);
      await dl(source.url, tempFile, 1, 60000);
      if (!isJarFile(tempFile)) {
        throw new Error('Сервер вернул не JAR-файл (возможно, HTML-страницу или страницу ошибки).');
      }
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.rmSync(targetFile, { force: true });
      fs.renameSync(tempFile, targetFile);
      send('log', `Установщик Forge получен через ${source.name}.`);
      return source;
    } catch (error) {
      errors.push(`${source.name}: ${error.message}`);
      try { fs.rmSync(tempFile, { force: true }); } catch {}
      try { fs.rmSync(tempFile + '.part', { force: true }); } catch {}
      send('log', `Источник ${source.name} недоступен: ${error.message}`);
    }
  }
  throw new Error(`Не удалось скачать установщик Forge ни с одного источника. ${errors.join(' | ')}`);
}

async function runForgeInstaller(javaPath, installerPath, targetDir, mirrorUrl) {
  const args = ['--installClient', targetDir];
  if (mirrorUrl) {
    // Forge's official installer supports --mirror <URL>; mirror URL must end in '/'.
    args.push('--mirror', mirrorUrl);
    send('log', `Зависимости Forge будут загружаться через зеркало: ${mirrorUrl} (BMCLAPI/NJU).`);
  }
  return runInstaller(javaPath, installerPath, args, targetDir);
}
async function ensureLoader(mc, kind, requestedVersion = null) {
  if (!requestedVersion) {
    try {
      const existing = fs.readdirSync(path.join(root, 'versions')).map(name => {
        const file = path.join(root, 'versions', name, name + '.json');
        try { const json = JSON.parse(fs.readFileSync(file, 'utf8')); return { name, mtime: fs.statSync(file).mtimeMs, json }; } catch { return null; }
      }).filter(x => x && x.json.inheritsFrom === mc && x.name.toLowerCase().startsWith(kind + '-loader-'))
        .sort((a,b) => b.mtime-a.mtime)[0];
      if (existing) return existing.name;
    } catch {}
  }
  const bases = kind === 'fabric'
    ? ['https://meta.fabricmc.net/v2/versions/loader/', MIRROR + '/fabric-meta/v2/versions/loader/']
    : ['https://meta.quiltmc.org/v3/versions/loader/', MIRROR + '/quilt-meta/v3/versions/loader/'];
  const list = await tryUrls(bases, b => get(b + mc, {}, 2));
  if (!list.length) throw new Error(`${kind} не поддерживает ${mc}`);
  const selected = requestedVersion ? list.find(x => x.loader.version === requestedVersion) : list[0];
  if (!selected) throw new Error(`${kind} ${requestedVersion} не найден для Minecraft ${mc}`);
  const lv = selected.loader.version;
  const prof = await tryUrls(bases, b => get(`${b}${mc}/${lv}/profile/json`, {}, 2));
  // библиотеки загрузчика качаем заранее, иначе лаунчер упрётся в maven.fabricmc.net
  const libs = (prof.libraries || []).filter(l => !l.downloads && l.name);
  await pool(libs, 6, async l => {
    const [g, a, v, c] = l.name.split(':');
    const rel = `${g.replace(/\./g, '/')}/${a}/${v}/${a}-${v}${c ? '-' + c : ''}.jar`;
    const file = path.join(root, 'libraries', rel);
    if (fs.existsSync(file)) return;
    const base = (l.url || 'https://maven.fabricmc.net/').replace(/\/?$/, '/');
    await tryUrls([base + rel, MIRROR + '/maven/' + rel], u => dl(u, file, 2));
  });
  const dir = path.join(root, 'versions', prof.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, prof.id + '.json'), JSON.stringify(prof));
  return prof.id;
}

function runInstaller(javaPath, installerPath, args, cwd) {
  return new Promise((resolve, reject) => {
    let executable = javaPath || 'java';
    if (process.platform === 'win32' && /javaw\.exe$/i.test(executable)) {
      const consoleJava = path.join(path.dirname(executable), 'java.exe');
      if (fs.existsSync(consoleJava)) executable = consoleJava;
    }
    const child = spawn(executable, ['-Djava.awt.headless=true', '-jar', installerPath, ...args], { cwd, windowsHide: true });
    let output = '';
    child.stdout?.on('data', chunk => { const line = String(chunk).trim(); if (line) { output += line + '\n'; send('log', line); } });
    child.stderr?.on('data', chunk => { const line = String(chunk).trim(); if (line) { output += line + '\n'; send('log', line); } });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(output) : reject(new Error(`Установщик завершился с кодом ${code}. ${output.slice(-1200)}`)));
  });
}
// Forge/NeoForge installers expect a Minecraft Launcher profile file in the target game directory.
// Tusklo owns its own game directory, so create a minimal profile container instead of requiring
// the user to install or run the official Minecraft Launcher.
function ensureForgeLauncherProfile(targetDir = root) {
  fs.mkdirSync(targetDir, { recursive: true });
  const candidates = [
    path.join(targetDir, 'launcher_profiles.json'),
    path.join(targetDir, 'launcher_profiles_microsoft_store.json'),
  ];
  let profileFile = candidates.find(file => fs.existsSync(file));

  if (!profileFile) {
    profileFile = candidates[0];
    const tempFile = profileFile + '.tmp';
    fs.writeFileSync(tempFile, JSON.stringify({ profiles: {} }, null, 2), 'utf8');
    fs.renameSync(tempFile, profileFile);
    send('log', 'Подготовлена служебная запись профилей Minecraft для установки Forge/NeoForge.');
    return profileFile;
  }

  let data;
  let needsWrite = false;
  try {
    data = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Корень JSON должен быть объектом.');
  } catch (error) {
    const backupFile = profileFile + `.backup-${Date.now()}`;
    fs.copyFileSync(profileFile, backupFile);
    data = { profiles: {} };
    needsWrite = true;
    send('log', `Повреждённый файл профилей сохранён как ${path.basename(backupFile)}; создан новый служебный файл.`);
  }

  if (!data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)) {
    data.profiles = {};
    needsWrite = true;
  }
  if (needsWrite) {
    const tempFile = profileFile + '.tmp';
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, profileFile);
  }
  return profileFile;
}

function installedLoaderVersion(mc, loader, since = 0) {
  const versionsDir = path.join(root, 'versions');
  let names = [];
  try { names = fs.readdirSync(versionsDir); } catch {}
  const candidates = names.map(name => {
    const jsonFile = path.join(versionsDir, name, name + '.json');
    try { return { name, stat: fs.statSync(jsonFile), json: JSON.parse(fs.readFileSync(jsonFile, 'utf8')) }; }
    catch { return null; }
  }).filter(x => x && x.stat.mtimeMs >= since - 2500 &&
    (x.json.inheritsFrom === mc || x.name.startsWith(mc + '-')) &&
    (loader === 'forge' ? /forge/i.test(x.name) && !/neoforge/i.test(x.name) : /neoforge/i.test(x.name)));
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return candidates[0]?.name || null;
}
async function ensureForge(mc, requestedVersion = null) {
  const installed = installedLoaderVersion(mc, 'forge');
  if (installed && (!requestedVersion || installed.includes(requestedVersion))) return installed;
  const version = requestedVersion || await getForgePromotionVersion(mc);
  if (!version) throw new Error(`Forge не нашёл сборку для Minecraft ${mc}.`);
  const expected = `${mc}-forge-${version}`;
  if (fs.existsSync(path.join(root, 'versions', expected, expected + '.json'))) return expected;
  const installer = path.join(root, 'installers', `forge-${mc}-${version}-installer.jar`);
  const javaPath = await ensureJava(mc);
  const source = await downloadForgeInstaller(mc, version, installer);
  const since = Date.now();
  ensureForgeLauncherProfile(root);
  await runForgeInstaller(javaPath, installer, root, source.mirrorUrl);
  const found = installedLoaderVersion(mc, 'forge', since) || (fs.existsSync(path.join(root, 'versions', expected, expected + '.json')) ? expected : null);
  if (!found) throw new Error('Forge-установщик завершился, но файл версии не найден. Проверь лог установщика.');
  return found;
}
async function ensureNeoForge(mc, requestedVersion = null) {
  const installed = installedLoaderVersion(mc, 'neoforge');
  if (installed && (!requestedVersion || installed.includes(requestedVersion))) return installed;
  const r = await nf('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml', { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('Не удалось получить версии NeoForge: HTTP ' + r.status);
  const xml = await r.text(), versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1]);
  const parts = mc.split('.').map(Number);
  const prefix = parts[0] === 1 ? `${parts[1]}.${parts[2] ?? 0}.` : `${parts[0]}.${parts[1]}.`;
  const available = versions.filter(v => v.startsWith(prefix) && !/(alpha|beta|rc)/i.test(v));
  available.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const version = requestedVersion || available[available.length - 1];
  if (!version) throw new Error(`NeoForge не найден для Minecraft ${mc}.`);
  const expected = `${mc}-neoforge-${version}`;
  if (fs.existsSync(path.join(root, 'versions', expected, expected + '.json'))) return expected;
  const installer = path.join(root, 'installers', `neoforge-${version}-installer.jar`);
  const url = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${version}/neoforge-${version}-installer.jar`;
  send('log', `Скачивание NeoForge ${version}…`);
  await dl(url, installer);
  const javaPath = await ensureJava(mc), since = Date.now();
  ensureForgeLauncherProfile(root);
  await runInstaller(javaPath, installer, ['--installClient', root], root);
  const found = installedLoaderVersion(mc, 'neoforge', since) || (fs.existsSync(path.join(root, 'versions', expected, expected + '.json')) ? expected : null);
  if (!found) throw new Error('NeoForge-установщик завершился, но файл версии не найден. Проверь лог установщика.');
  return found;
}
async function ensureSelectedLoader(mc, kind, requestedVersion = null) {
  if (!kind || kind === 'vanilla') return null;
  if (kind === 'fabric' || kind === 'quilt') return ensureLoader(mc, kind, requestedVersion);
  if (kind === 'forge') return ensureForge(mc, requestedVersion);
  if (kind === 'neoforge') return ensureNeoForge(mc, requestedVersion);
  if (kind === 'optifine') return installOptiFineMod(mc);
  throw new Error('Неизвестный загрузчик: ' + kind);
}

/* ---------- Auth ---------- */
async function getAuth() {
  const active = cfg.accounts.find(a => a.id === cfg.activeAccountId);
  if (!active) throw new Error('Сначала создай или выбери аккаунт.');
  if (active.mode === 'ms' && active.auth) {
    const am = new Auth('select_account');
    const x = await am.refresh(active.auth);
    const t = await x.getMinecraft();
    active.auth = x.save();
    active.nick = t.profile.name;
    syncLegacyAccountFields();
    save();
    return t.mclc();
  }
  return Authenticator.getAuth(active.nick || 'Player');
}

/* ---------- Аргументы JVM ---------- */
const JAVA_PRESETS = {
  default: '',
  optimize: '-XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4 -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90 -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 -XX:+PerfDisableSharedMem -XX:MaxTenuringThreshold=1',
  mods: '-XX:+UseG1GC -XX:+UnlockExperimentalVMOptions -XX:+ParallelRefProcEnabled -XX:+DisableExplicitGC -XX:MaxGCPauseMillis=150 -XX:G1NewSizePercent=40 -XX:G1MaxNewSizePercent=50 -XX:G1HeapRegionSize=16M -XX:G1ReservePercent=15 -XX:InitiatingHeapOccupancyPercent=20 -XX:+UseStringDeduplication',
  lowend: '-XX:+UseSerialGC -XX:MinHeapFreeRatio=10 -XX:MaxHeapFreeRatio=30',
};
const javaArgs = () => {
  const s = cfg.javaPreset === 'custom' ? (cfg.javaArgs || '') : (JAVA_PRESETS[cfg.javaPreset] || '');
  return (s.match(/(?:[^\s"]+|"[^"]*")+/g) || []).map(a => a.replace(/"/g, ''));
};
ipcMain.handle('javaPresets', () => JAVA_PRESETS);

/* ---------- Язык игры ---------- */
const GAME_LANG = { ru: 'ru_ru', en: 'en_us', uk: 'uk_ua' };
function setGameLang() {
  const f = path.join(gameDir(), 'options.txt');
  let t = '';
  try { t = fs.readFileSync(f, 'utf8'); } catch {}
  const line = 'lang:' + (GAME_LANG[cfg.lang] || 'en_us');
  t = /^lang:[^\r\n]*/m.test(t) ? t.replace(/^lang:[^\r\n]*/m, line) : (t && !t.endsWith('\n') ? t + '\n' : t) + line + '\n';
  fs.writeFileSync(f, t);
}

/* ---------- IPC ---------- */
ipcMain.handle('win', (e, a) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return;
  if (a === 'min') w.minimize();
  else if (a === 'max') (w.isMaximized() ? w.unmaximize() : w.maximize());
  else if (a === 'close') w.close();
});
ipcMain.handle('state', () => publicConfig());
ipcMain.handle('set', (_, patch) => {
  const safePatch = { ...patch };
  delete safePatch.accounts; delete safePatch.account; delete safePatch.activeAccountId;
  cfg = { ...cfg, ...safePatch, profile: { ...cfg.profile, ...(safePatch.profile || {}) } };
  save();
  return publicConfig();
});
ipcMain.handle('createOfflineAccount', (_, nickname) => {
  const nick = String(nickname || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(nick)) throw new Error('Ник должен содержать 3–16 символов: латинские буквы, цифры или _.');
  const account = { id: crypto.randomUUID(), mode: 'offline', nick };
  cfg.accounts.push(account);
  cfg.activeAccountId = account.id;
  syncLegacyAccountFields(); save();
  return publicConfig();
});
ipcMain.handle('switchAccount', (_, id) => {
  if (!cfg.accounts.some(a => a.id === id)) throw new Error('Аккаунт не найден.');
  cfg.activeAccountId = id;
  syncLegacyAccountFields(); save();
  return publicConfig();
});
ipcMain.handle('removeAccount', (_, id) => {
  if (cfg.accounts.length <= 1) throw new Error('Нельзя удалить последний аккаунт.');
  cfg.accounts = cfg.accounts.filter(a => a.id !== id);
  if (cfg.activeAccountId === id) cfg.activeAccountId = cfg.accounts[0].id;
  syncLegacyAccountFields(); save();
  return publicConfig();
});
ipcMain.handle('versions', async () => {
  const urls = [
    'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',
    'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json',
    'https://raw.githubusercontent.com/PrismLauncher/meta-upstream/master/mojang/version_manifest_v2.json'
  ];
  let lastError = null;
  for (const url of urls) {
    try {
      const manifest = await get(url, {}, 2);
      if (!Array.isArray(manifest.versions) || !manifest.versions.length) throw new Error('Пустой список версий');
      try { fs.writeFileSync(versionManifestCache, JSON.stringify({ savedAt: Date.now(), versions: manifest.versions })); } catch {}
      return { versions: manifest.versions.map(v => ({ id: v.id, type: v.type, releaseTime: v.releaseTime })), fromCache: false };
    } catch (error) { lastError = error; }
  }
  try {
    const cached = JSON.parse(fs.readFileSync(versionManifestCache, 'utf8'));
    if (Array.isArray(cached.versions) && cached.versions.length) {
      const result = cached.versions.map(v => ({ id: v.id, type: v.type, releaseTime: v.releaseTime }));
      return { versions: result, fromCache: true };
    }
  } catch {}
  throw new Error('Не удалось загрузить список версий Minecraft: ' + (lastError?.message || 'нет соединения'));
});

/* ---------- Скачивание версий ---------- */
const OS = { win32: 'windows', darwin: 'osx' }[process.platform] || 'linux';
const allowed = l => !l.rules || l.rules.reduce(
  (a, r) => (!r.features && (!r.os || r.os.name === OS)) ? r.action === 'allow' : a, false);
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}
const fetchTo = async (url, file) => {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await dl(url, file);
};
async function downloadVersion(id) {
  const man = await get('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json');
  const entry = man.versions.find(v => v.id === id);
  if (!entry) throw new Error('Версия не найдена: ' + id);
  const vj = await get(entry.url);
  const vdir = path.join(root, 'versions', id);
  fs.mkdirSync(vdir, { recursive: true });
  fs.writeFileSync(path.join(vdir, id + '.json'), JSON.stringify(vj));
  const idx = await get(vj.assetIndex.url);
  fs.mkdirSync(path.join(root, 'assets', 'indexes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'assets', 'indexes', vj.assetIndex.id + '.json'), JSON.stringify(idx));
  const jobs = [];
  for (const l of vj.libraries || []) {
    const a = l.downloads && l.downloads.artifact;
    if (allowed(l) && a && a.url) jobs.push([a.url, path.join(root, 'libraries', a.path)]);
  }
  for (const o of Object.values(idx.objects)) {
    const p = o.hash.slice(0, 2);
    jobs.push([`https://resources.download.minecraft.net/${p}/${o.hash}`, path.join(root, 'assets', 'objects', p, o.hash)]);
  }
  jobs.push([vj.downloads.client.url, path.join(vdir, id + '.jar')]); // последним: по нему определяем «скачана»
  let done = 0;
  await pool(jobs.slice(0, -1), 10, async ([u, f]) => { await fetchTo(u, f); send('dl', { id, done: ++done, total: jobs.length }); });
  await fetchTo(...jobs[jobs.length - 1]);
  send('dl', { id, done: jobs.length, total: jobs.length });
}

/* ---------- Java ---------- */
const JPLAT = { 'win32-x64': 'windows-x64', 'win32-arm64': 'windows-arm64', 'win32-ia32': 'windows-x86',
  'darwin-x64': 'mac-os', 'darwin-arm64': 'mac-os-arm64', 'linux-x64': 'linux', 'linux-ia32': 'linux-i386' }[process.platform + '-' + process.arch];
const javaBin = d => {
  const b = process.platform === 'win32' ? path.join(d, 'bin', 'javaw.exe')
    : process.platform === 'darwin' ? path.join(d, 'jre.bundle', 'Contents', 'Home', 'bin', 'java')
    : path.join(d, 'bin', 'java');
  return fs.existsSync(b) ? b : null;
};
async function ensureJava(vid) {
  try {
    const vf = path.join(root, 'versions', vid, vid + '.json');
    if (!fs.existsSync(vf) || !JPLAT) return null;
    const comp = (JSON.parse(fs.readFileSync(vf, 'utf8')).javaVersion || {}).component || 'jre-legacy';
    const dir = path.join(root, 'runtime', comp);
    if (fs.existsSync(path.join(dir, '.ok'))) return javaBin(dir);
    send('log', 'Скачивание Java (' + comp + ')…');
    const all = await get('https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json');
    const e = ((all[JPLAT] || {})[comp] || [])[0];
    if (!e) return null;
    const man = await get(e.manifest.url);
    const files = Object.entries(man.files).filter(([, f]) => f.type === 'file');
    let done = 0;
    await pool(files, 10, async ([rel, f]) => {
      const t = path.join(dir, rel);
      await fetchTo(f.downloads.raw.url, t);
      if (f.executable) { try { fs.chmodSync(t, 0o755); } catch {} }
      send('dl', { id: 'java', done: ++done, total: files.length });
    });
    for (const [rel, f] of Object.entries(man.files)) {
      if (f.type !== 'link') continue;
      try { const t = path.join(dir, rel); fs.mkdirSync(path.dirname(t), { recursive: true }); if (!fs.existsSync(t)) fs.symlinkSync(f.target, t); } catch {}
    }
    fs.writeFileSync(path.join(dir, '.ok'), e.version.name);
    return javaBin(dir);
  } catch (err) {
    send('log', 'Java не скачана (' + err.message + '), используем системную');
    return null;
  }
}
ipcMain.handle('installed', () => {
  const d = path.join(root, 'versions');
  try { return fs.readdirSync(d).filter(v => fs.existsSync(path.join(d, v, v + '.jar'))); } catch { return []; }
});
ipcMain.handle('download', async (_, { id, loader, loaderVersion }) => {
  await downloadVersion(id);
  await ensureJava(id);
  const resolvedLoaderVersion = loaderVersion || null;
  if (loader && loader !== 'vanilla') await ensureSelectedLoader(id, loader, loaderVersion);
  return { loaderVersion: resolvedLoaderVersion };
});
ipcMain.handle('select', (_, { installs, sel }) => {
  cfg.installs = installs; cfg.sel = sel;
  const i = installs.find(x => x.id === sel) || installs[0];
  cfg.profile = { name: i.id, version: i.version, loader: i.loader, loaderVersion: i.loaderVersion || null };
  save(); return publicConfig();
});
ipcMain.handle('search', async (_, { src, q, offset, kind }) => src === 'modrinth' ? mrSearch(q, offset || 0, kind) : cfSearch(q, offset || 0, kind));
ipcMain.handle('install', async (_, { src, id, kind }) => src === 'modrinth' ? mrInstall(id, kind) : cfInstall(id, kind));
ipcMain.handle('installPack', async (_, { src, id, name, fileId }) => installPackFromProvider(src, id, name, fileId));
ipcMain.handle('importPack', async () => importPackFile());
ipcMain.handle('mods', (_, kind) => {
  if (kind === 'modpack') return cfg.installs.filter(i => i.type === 'modpack' || String(i.id).startsWith('pack-')).map(i => `${i.name} (${i.loader} ${i.version})`);
  const dir = dirForKind(kind), ext = KIND_EXT[kind] || '.jar';
  return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(ext));
});
ipcMain.handle('remove', (_, { kind, f }) => {
  if (kind === 'modpack') throw new Error('Удаляй установку модпака во вкладке «Установки».');
  fs.unlinkSync(path.join(dirForKind(kind), path.basename(f)));
});
ipcMain.handle('login', async () => {
  const am = new Auth('select_account');
  const x = await am.launch('electron');
  const t = await x.getMinecraft();
  const uuid = t.profile.id || null;
  let account = cfg.accounts.find(a => uuid && a.uuid === uuid);
  if (account) {
    account.auth = x.save(); account.nick = t.profile.name; account.mode = 'ms';
  } else {
    account = { id: crypto.randomUUID(), mode: 'ms', nick: t.profile.name, uuid, auth: x.save() };
    cfg.accounts.push(account);
  }
  cfg.activeAccountId = account.id;
  syncLegacyAccountFields(); save();
  return publicConfig();
});
const crashFile = path.join(app.getPath('userData'), 'last-crash.json');
let lastCrashReport = null;
try { lastCrashReport = JSON.parse(fs.readFileSync(crashFile, 'utf8')); } catch {}
function readTail(file, maxLines = 240) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-maxLines).join('\n'); } catch { return ''; }
}
function extractCrashSuggestions(logText) {
  const found = new Map();
  const ignored = new Set(['minecraft', 'fabricloader', 'quilt_loader', 'java', 'forge', 'neoforge', 'mixin', 'mixinextras']);
  const add = (raw, reason) => {
    const id = String(raw || '').trim().toLowerCase().replace(/^['"`]|['"`]$/g, '');
    if (!/^[a-z0-9][a-z0-9_.-]{1,63}$/.test(id) || ignored.has(id)) return;
    if (!found.has(id)) found.set(id, { id, reason: String(reason || 'Требуется зависимость').slice(0, 240) });
  };
  for (const m of logText.matchAll(/^\s*-\s*Install\s+([a-z0-9][a-z0-9_.-]*)(?:\s*,\s*(.*?))?\s*\.?\s*$/gim))
    add(m[1], m[2] || 'Требуется загрузчиком');
  const lower = logText.toLowerCase();
  for (const marker of ['missing or unsupported mandatory dependencies', 'missing mandatory dependencies', 'missing mods']) {
    let at = 0;
    while ((at = lower.indexOf(marker, at)) >= 0) {
      const block = logText.slice(at, at + 10000);
      for (const m of block.matchAll(/Mod ID:\s*['"`]?([a-z0-9][a-z0-9_.-]*)/gi)) add(m[1], 'Обязательная зависимость из диагностического блока');
      for (const m of block.matchAll(/(?:requires|depends on)\s+['"`]?([a-z0-9][a-z0-9_.-]*)['"`]?\s+(?:version|at least|>=|\()/gi)) add(m[1], 'Указан в ошибке зависимости');
      at += marker.length;
    }
  }
  for (const m of logText.matchAll(/(?:mod|dependency)\s+['"`]?([a-z0-9][a-z0-9_.-]{2,})['"`]?\s+(?:is missing|was not found|is required)/gi))
    add(m[1], 'Мод указан как отсутствующая зависимость');
  return [...found.values()].filter(item => {
    try { return !fs.readdirSync(modsDir()).some(f => f.toLowerCase().startsWith(item.id + '-') || f.toLowerCase().startsWith(item.id + '.')); }
    catch { return true; }
  }).slice(0, 12);
}
function normalizeProjectKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
async function resolveCrashSuggestions(suggestions) {
  for (const suggestion of suggestions) {
    const [mr, cfResult] = await Promise.allSettled([
      mrSearch(suggestion.id, 0, 'mod'),
      cfSearch(suggestion.id, 0, 'mod'),
    ]);
    const matches = [];
    if (mr.status === 'fulfilled') {
      const exact = mr.value.filter(p => normalizeProjectKey(p.slug) === normalizeProjectKey(suggestion.id) || normalizeProjectKey(p.id) === normalizeProjectKey(suggestion.id));
      for (const p of exact.slice(0, 2)) matches.push({ src: 'modrinth', id: p.id, title: p.title });
    }
    if (cfResult.status === 'fulfilled') {
      const exact = cfResult.value.filter(p => normalizeProjectKey(p.slug) === normalizeProjectKey(suggestion.id));
      for (const p of exact.slice(0, 2)) matches.push({ src: 'curseforge', id: p.id, title: p.title });
    }
    suggestion.matches = matches;
    suggestion.displayName = matches[0]?.title || '';
    suggestion.source = matches[0]?.src || null;
    suggestion.sourceId = matches[0]?.id || null;
    suggestion.candidates = [];
    if (!matches.length) {
      if (mr.status === 'fulfilled') suggestion.candidates.push(...mr.value.slice(0, 2).map(p => ({ src: p.src, id: p.id, title: p.title })));
      if (cfResult.status === 'fulfilled') suggestion.candidates.push(...cfResult.value.slice(0, 2).map(p => ({ src: p.src, id: p.id, title: p.title })));
      suggestion.candidates = suggestion.candidates.slice(0, 3);
    }
  }
  return suggestions;
}
function describeCrash(code, logText, launchError) {
  if (/AggregateError|Request\.callback|TLSSocket\.socketErrorListener/i.test(String(launchError || '')))
    return 'Сбой сетевого запроса при загрузке Minecraft. Проверь подключение, DNS или прокси и повтори запуск.';
  if (launchError) return launchError;
  if (/OutOfMemoryError|Could not reserve enough space|There is insufficient memory/i.test(logText)) return 'Похоже, игре не хватило оперативной памяти. Проверь выделенную память и закрой лишние программы.';
  if (/UnsupportedClassVersionError|class file version/i.test(logText)) return 'Похоже, выбрана неподходящая версия Java для этой сборки.';
  if (/ModResolutionException|incompatible mod set|Missing or unsupported mandatory dependencies/i.test(logText)) return 'Загрузчик обнаружил несовместимость или недостающие зависимости модов.';
  if (/Failed to download|Could not download|SSLHandshakeException/i.test(logText)) return 'Не удалось загрузить один из файлов игры или библиотеки. Проверь подключение к интернету и попробуй исправление.';
  return `Minecraft завершился с кодом ${code ?? 'неизвестно'}. В логе не удалось однозначно определить причину.`;
}
function createCrashReport(code, runtimeLines = [], launchError = '') {
  const instDir = gameDir();
  const crashDir = path.join(instDir, 'crash-reports');
  let reportPath = '';
  try {
    reportPath = fs.readdirSync(crashDir).filter(f => f.endsWith('.txt'))
      .map(f => ({ f, t: fs.statSync(path.join(crashDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0]?.f || '';
  } catch {}
  const crashText = reportPath ? readTail(path.join(crashDir, reportPath), 320) : '';
  const latestText = readTail(path.join(instDir, 'logs', 'latest.log'), 260);
  const runtimeText = runtimeLines.slice(-160).join('\n');
  const logText = [crashText, latestText, runtimeText].filter(Boolean).join('\n\n');
  const suggestions = extractCrashSuggestions(logText);
  const report = {
    code: code ?? null, instance: cfg.profile.name, version: cfg.profile.version,
    loader: cfg.profile.loader, createdAt: new Date().toISOString(),
    message: describeCrash(code, logText, launchError), suggestions,
    logTail: logText.slice(-16000), crashReport: reportPath || null,
  };
  lastCrashReport = report;
  try { fs.writeFileSync(crashFile, JSON.stringify(report, null, 2)); } catch {}
  return report;
}
async function publishCrash(report) {
  try { await resolveCrashSuggestions(report.suggestions || []); } catch (e) { send('log', 'Поиск названий модов: ' + e.message); }
  lastCrashReport = report;
  try { fs.writeFileSync(crashFile, JSON.stringify(report, null, 2)); } catch {}
  if (win && !win.isDestroyed()) {
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => send('crashReport', report));
    else send('crashReport', report);
  } else {
    createWindow();
    win.webContents.once('did-finish-load', () => send('crashReport', report));
  }
}
ipcMain.handle('lastCrash', async () => {
  if (lastCrashReport?.suggestions?.length) {
    try { await resolveCrashSuggestions(lastCrashReport.suggestions); } catch {}
    try { fs.writeFileSync(crashFile, JSON.stringify(lastCrashReport, null, 2)); } catch {}
  }
  return lastCrashReport;
});
ipcMain.handle('clearCrash', () => {
  lastCrashReport = null;
  try { fs.unlinkSync(crashFile); } catch {}
  return true;
});
ipcMain.handle('repair', async () => {
  if (!lastCrashReport) throw new Error('Нет отчёта об ошибке.');
  const installable = lastCrashReport.suggestions.filter(s => s.source && s.sourceId);
  if (!installable.length) throw new Error('Не удалось точно сопоставить ID из лога с модом на Modrinth или CurseForge. Проверь кандидатов и лог ошибки.');
  const results = [];
  for (const suggestion of installable) {
    send('repairProgress', `Найдено: ${suggestion.displayName} (${suggestion.source}) — устанавливаем…`);
    try {
      const files = suggestion.source === 'modrinth' ? await mrInstall(suggestion.sourceId, 'mod') : await cfInstall(suggestion.sourceId, 'mod');
      results.push({ id: suggestion.id, title: suggestion.displayName, ok: true, files });
    } catch (error) { results.push({ id: suggestion.id, title: suggestion.displayName, ok: false, error: error.message }); }
  }
  const installed = results.filter(r => r.ok), failed = results.filter(r => !r.ok);
  lastCrashReport.repairResults = results;
  try { fs.writeFileSync(crashFile, JSON.stringify(lastCrashReport, null, 2)); } catch {}
  return { installed, failed, allOk: failed.length === 0 };
});
ipcMain.handle('folder', (_, kind) => { const dir = kind === 'modpack' ? gameDir() : dirForKind(kind); fs.mkdirSync(dir, { recursive: true }); return shell.openPath(dir); });
function nestedErrorCodes(error, out = new Set(), depth = 0) {
  if (!error || depth > 5) return out;
  if (error.code) out.add(String(error.code));
  for (const child of Array.isArray(error.errors) ? error.errors : []) nestedErrorCodes(child, out, depth + 1);
  if (error.cause) nestedErrorCodes(error.cause, out, depth + 1);
  return out;
}
function isNetworkLaunchError(error) {
  const text = `${error?.name || ''} ${error?.message || ''} ${error?.stack || ''}`;
  const codes = nestedErrorCodes(error);
  return error?.name === 'AggregateError' || /AggregateError|Request\.callback|TLSSocket\.socketErrorListener/i.test(text)
    || [...codes].some(code => /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|ERR_NETWORK|ABORT_ERR)$/.test(code));
}
function reportMainProcessError(error, origin) {
  const details = String(error?.stack || error?.message || error).slice(-6000);
  try {
    const logFile = path.join(app.getPath('userData'), 'tusklo-main-errors.log');
    fs.appendFileSync(logFile, `\n[${new Date().toISOString()}] ${origin}\n${details}\n`);
  } catch {}
  if (isNetworkLaunchError(error)) {
    gameRunning = false;
    const codes = [...nestedErrorCodes(error)].join(', ');
    const message = 'Не удалось скачать файлы Minecraft из-за сетевой ошибки. Проверь подключение к интернету, DNS или прокси. Попробуй запустить игру ещё раз, когда серверы будут доступны.' + (codes ? ` Коды: ${codes}.` : '');
    send('log', message);
    const report = createCrashReport('network', [], message);
    report.suggestions = [];
    report.logTail = `${message}\n\n${details}`.slice(-16000);
    lastCrashReport = report;
    try { fs.writeFileSync(crashFile, JSON.stringify(report, null, 2)); } catch {}
    if (win && !win.isDestroyed()) send('crashReport', report);
    else dialog.showErrorBox('Сетевая ошибка Tusklo Launcher', message + '\n\nПодробности: tusklo-main-errors.log');
    return true;
  }
  return false;
}
process.on('uncaughtException', error => {
  if (reportMainProcessError(error, 'uncaughtException')) return;
  try { dialog.showErrorBox('Ошибка Tusklo Launcher', String(error?.stack || error)); } catch {}
  app.quit();
});
process.on('unhandledRejection', reason => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  if (!reportMainProcessError(error, 'unhandledRejection')) {
    try { fs.appendFileSync(path.join(app.getPath('userData'), 'tusklo-main-errors.log'), `\n[${new Date().toISOString()}] unhandledRejection\n${error.stack || error}\n`); } catch {}
  }
});
let gameRunning = false;

async function launchGame() {
  if (!cfg.accounts.length || !cfg.activeAccountId) throw new Error('Сначала создай аккаунт.');
  if (gameRunning) throw new Error('Minecraft уже запущен.');
  const p = cfg.profile;
  lastCrashReport = null;
  try { fs.unlinkSync(crashFile); } catch {}
  try {
    send('log', 'Подготовка…');
    const custom = p.loader !== 'vanilla' ? await ensureSelectedLoader(p.version, p.loader, p.loaderVersion) : null;
    const authorization = await getAuth();
    const javaPath = await ensureJava(p.version);
    fs.mkdirSync(gameDir(), { recursive: true });
    setGameLang();
    const l = new Client();
    const runtimeLines = [];
    const remember = value => { runtimeLines.push(String(value)); if (runtimeLines.length > 500) runtimeLines.shift(); };
    let opened = false, closeHandled = false;
    l.on('error', error => {
      remember(error?.stack || error?.message || String(error));
      const message = isNetworkLaunchError(error)
        ? 'Сетевая ошибка при загрузке файлов Minecraft. Проверь подключение, DNS или прокси и повтори запуск.'
        : 'Ошибка загрузчика Minecraft: ' + (error?.message || String(error));
      send('log', message);
    });
    l.on('progress', e => send('progress', e));
    l.on('debug', m => { remember(m); send('log', String(m)); });
    l.on('data', m => {
      remember(m); send('log', String(m));
      if (opened) return;
      opened = true; gameRunning = true;
      if (cfg.closeOnLaunch) setTimeout(() => win && !win.isDestroyed() && win.close(), 3000);
    });
    l.on('close', async code => {
      if (closeHandled) return;
      closeHandled = true; gameRunning = false;
      if (code === 0) {
        if (win && !win.isDestroyed()) send('closed', code);
        else app.quit();
        return;
      }
      const report = createCrashReport(code, runtimeLines);
      publishCrash(report);
    });
    l.launch({
      authorization, root, ...(javaPath ? { javaPath } : {}), customArgs: javaArgs(),
      version: { number: p.version, type: 'release', ...(custom ? { custom } : {}) },
      memory: { max: cfg.ram + 'G', min: '1G' },
      timeout: 90000,
      overrides: { gameDirectory: gameDir(), maxSockets: 2 },
    }).catch(error => {
      if (closeHandled) return;
      closeHandled = true; gameRunning = false;
      const networkFailure = isNetworkLaunchError(error);
      const message = networkFailure
        ? 'Сбой сетевого запроса при загрузке Minecraft. Проверь интернет, DNS или прокси и повтори запуск.'
        : 'Ошибка запуска: ' + error.message;
      send('log', message);
      const report = createCrashReport(networkFailure ? 'network' : 'launch', runtimeLines, message);
      if (networkFailure) report.suggestions = [];
      publishCrash(report);
    });
    return { started: true };
  } catch (error) {
    gameRunning = false;
    const message = 'Ошибка подготовки запуска: ' + error.message;
    send('log', message);
    const report = createCrashReport('launch', [], message);
    publishCrash(report);
    throw error;
  }
}

ipcMain.handle('play', async () => launchGame());

function createWindow() {
  rotateBackground();
  win = new BrowserWindow({
    width: 1100, height: 700, minWidth: 900, minHeight: 600,
    backgroundColor: '#1e1e1f', frame: false, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.loadFile('index.html');
}
app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (!gameRunning) app.quit(); });
