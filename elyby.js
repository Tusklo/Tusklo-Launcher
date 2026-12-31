/* ---------- Ely.by: авторизация и authlib-injector ---------- */
// Протокол: https://docs.ely.by/ru/minecraft-auth.html
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const AUTH_URL = 'https://authserver.ely.by/auth/';
const INJECTOR_SOURCES = [
  'https://authlib-injector.yushi.moe/artifact/latest.json',
  'https://bmclapi2.bangbang93.com/mirrors/authlib-injector/artifact/latest.json',
];
const INJECTOR_CHECK_INTERVAL = 7 * 24 * 60 * 60 * 1000;

class ElyError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

module.exports = function createElyBy(fetchFn, userAgent) {
  async function request(url, options = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const r = await fetchFn(url, { ...options, headers: { 'User-Agent': userAgent, ...options.headers }, signal: controller.signal });
      return { ok: r.ok, status: r.status, body: Buffer.from(await r.arrayBuffer()) };
    } finally { clearTimeout(timeout); }
  }

  async function auth(endpoint, payload) {
    let r;
    try {
      r = await request(AUTH_URL + endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
    } catch { throw new ElyError('network', 'Не удалось связаться с Ely.by. Проверь подключение к интернету.'); }
    let data = {};
    try { data = r.body.length ? JSON.parse(r.body.toString('utf8')) : {}; }
    catch { throw new ElyError('server', 'Ely.by вернул некорректный ответ. Попробуй позже.'); }
    if (r.ok) return data;
    if (![400, 401, 403].includes(r.status)) throw new ElyError('server', `Ely.by сейчас недоступен (HTTP ${r.status}). Попробуй позже.`);
    if (/two factor/i.test(data.errorMessage || '')) throw new ElyError('totp', 'Введи код двухфакторной защиты.');
    throw new ElyError('denied', data.errorMessage || 'Ely.by отклонил запрос.');
  }

  function profileOf(data) {
    const p = data.selectedProfile;
    if (!data.accessToken || !p?.id || !p?.name) throw new ElyError('server', 'Ely.by не вернул игровой профиль.');
    return { accessToken: data.accessToken, uuid: p.id, nick: p.name };
  }

  // Пароль нигде не сохраняется: дальше используются только токены.
  async function login({ username, password, totp, clientToken }) {
    try {
      return profileOf(await auth('authenticate', {
        username, password: totp ? `${password}:${totp}` : password, clientToken, requestUser: false,
      }));
    } catch (e) {
      if (e.code === 'denied' && /invalid credentials/i.test(e.message))
        throw new ElyError('denied', totp ? 'Неверный код 2FA или пароль.' : 'Неверный логин или пароль.');
      throw e;
    }
  }

  // Возвращает действующий токен, при необходимости обновляя его.
  async function session({ accessToken, clientToken, uuid, nick }) {
    try {
      await auth('validate', { accessToken });
      return { accessToken, uuid, nick };
    } catch (e) { if (e.code !== 'denied') throw e; }
    try {
      return profileOf(await auth('refresh', { accessToken, clientToken, requestUser: false }));
    } catch (e) {
      if (e.code === 'denied') throw new ElyError('expired', 'Сессия Ely.by истекла. Войди в аккаунт Ely.by заново в настройках.');
      throw e;
    }
  }

  const logout = ({ accessToken, clientToken }) => auth('invalidate', { accessToken, clientToken });

  const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

  // Скачивает authlib-injector (подменяет адреса Mojang на Ely.by внутри игры) и проверяет SHA-256.
  async function ensureInjector(dir) {
    const jar = path.join(dir, 'authlib-injector.jar');
    const metaFile = path.join(dir, 'authlib-injector.json');
    let meta = {}, cached = false;
    try {
      meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      cached = sha256(fs.readFileSync(jar)) === meta.sha256;
    } catch {}
    if (cached && Date.now() - meta.checkedAt < INJECTOR_CHECK_INTERVAL) return jar;

    let lastError = 'нет соединения';
    for (const source of INJECTOR_SOURCES) {
      try {
        const info = await request(source);
        if (!info.ok) throw new Error('HTTP ' + info.status);
        const { download_url: url, checksums } = JSON.parse(info.body.toString('utf8'));
        const hash = String(checksums?.sha256 || '').toLowerCase();
        if (!/^https:\/\//.test(url || '') || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('некорректное описание файла');
        if (!cached || hash !== meta.sha256) {
          const file = await request(url, {}, 60000);
          if (!file.ok) throw new Error('HTTP ' + file.status);
          if (sha256(file.body) !== hash) throw new Error('не совпала контрольная сумма');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(jar + '.part', file.body);
          fs.renameSync(jar + '.part', jar);
        }
        fs.writeFileSync(metaFile, JSON.stringify({ sha256: hash, checkedAt: Date.now() }));
        return jar;
      } catch (e) { lastError = e.message; }
    }
    if (cached) return jar; // обновиться не вышло, но проверенная копия есть
    throw new ElyError('network', 'Не удалось скачать authlib-injector: ' + lastError);
  }

  return { login, session, logout, ensureInjector };
};
