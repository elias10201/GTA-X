const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors({ origin: '*', methods: ['GET', 'POST'], allowedHeaders: ['Content-Type', 'Authorization'] }));
const jsonPadrao = express.json({ limit: '32kb' });
// A restauração do backup recebe um arquivo grande; as outras rotas continuam com o limite pequeno.
app.use((req, res, next) => req.path === '/api/admin/backup/restaurar' ? next() : jsonPadrao(req, res, next));
// ---- MUDANÇA DE SERVIDOR ----
// No servidor ANTIGO, crie a variável REDIRECIONAR_PARA com o endereço novo (ex.: https://meu-servidor-novo).
// Aí quem abrir o jogo pelo navegador vai direto para o servidor novo, e ninguém mais joga aqui
// (assim nenhum progresso fica para trás). O painel ADM, o backup e o atualizador do APK continuam funcionando.
const REDIRECIONAR_PARA = String(process.env.REDIRECIONAR_PARA || '').trim().replace(/\/+$/, '');
if (REDIRECIONAR_PARA) {
  const paginas360 = new Set(['/god360', '/god360/', '/L2X360.html', '/l2x360.html']);
  const paginasJogo = new Set(['/', '/god', '/god/', '/Index.html', '/index.html']);
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (paginas360.has(req.path)) return res.redirect(302, REDIRECIONAR_PARA + '/god360');
    if (paginasJogo.has(req.path)) return res.redirect(302, REDIRECIONAR_PARA + '/god');
    next();
  });
  // Atualizador dos APKs antigos (que ainda perguntam aqui): busca a versão e o jogo direto do
  // servidor novo. Assim eles sempre recebem o jogo atual, mesmo que este servidor não seja atualizado.
  const rotasAtualizador = new Set(['/god/api/version', '/god/api/latest', '/god360/api/version', '/god360/api/latest']);
  app.use(async (req, res, next) => {
    if (req.method !== 'GET' || !rotasAtualizador.has(req.path) || typeof fetch !== 'function') return next();
    try {
      const i = String(req.originalUrl || '').indexOf('?');
      const q = i >= 0 ? String(req.originalUrl).slice(i) : '';
      const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 25000);
      const r = await fetch(REDIRECIONAR_PARA + req.path + q, { headers: { 'cache-control': 'no-cache' }, signal: ctl.signal });
      clearTimeout(tm);
      if (!r.ok) return next();
      const corpo = Buffer.from(await r.arrayBuffer());
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate'); res.set('Pragma', 'no-cache');
      res.type(r.headers.get('content-type') || 'application/octet-stream').send(corpo);
    } catch (e) { next(); }
  });
  console.log('MUDANÇA DE SERVIDOR ativa: o jogo agora fica em ' + REDIRECIONAR_PARA);
}
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const MAX_HUMANS_PER_ROOM = 35;
const BOT_TOTAL_PER_ROOM = 30;
const P = 64;
const AIRPORT_X = 14 * P + 32;
const AIRPORT_Z = 13 * P + 32;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'distrito-x-data.json');
const RESTART_FILE = path.join(DATA_DIR, 'restart-schedule.json');

const htmlCandidates = [
  path.join(__dirname, 'Index.html'), path.join(__dirname, 'index.html'),
  path.join(__dirname, 'public', 'Index.html'), path.join(__dirname, 'public', 'index.html'),
  path.join(__dirname, 'www', 'Index.html'), path.join(__dirname, 'www', 'index.html'),
  path.join(__dirname, 'DistritoXCity_Atualizacao_Conta.html')
];

const cacheHashArquivo = new Map();
// Lê o HTML (4 MB) e calcula o hash só quando o arquivo muda; antes isso rodava a cada checagem de versão e travava o servidor.
function hashArquivoCacheado(file, regex, troca) {
  const st = fs.statSync(file), chave = st.mtimeMs + '|' + st.size, c = cacheHashArquivo.get(file + '|' + regex.source);
  if (c && c.chave === chave) return c.valor;
  const html = fs.readFileSync(file);
  const hash = crypto.createHash('sha256').update(html.toString('utf8').replace(regex, troca)).digest('hex');
  const valor = { hash, size: html.length };
  cacheHashArquivo.set(file + '|' + regex.source, { chave, valor });
  return valor;
}
function findHtmlFile() { return htmlCandidates.find(fs.existsSync) || null; }

// Atualizador de conteúdo do Distrito X City: o hash muda automaticamente
// quando o HTML publicado no servidor é alterado.
function getGameUpdateInfo() {
  const file = findHtmlFile();
  if (!file) return null;
  // A versão embutida no cliente não participa do hash; assim o atualizador não
  // entra em ciclo ao substituir apenas CURRENT_VERSION no HTML baixado.
  const { hash, size } = hashArquivoCacheado(file, /const CURRENT_VERSION='[^']*';/, "const CURRENT_VERSION='__VERSION__';");
  const html = { length: size };
  return {
    version: hash.slice(0, 12),
    checksum: hash,
    size: html.length,
    updateUrl: '/api/game/latest',
    mandatory: String(process.env.GAME_UPDATE_REQUIRED || 'false').toLowerCase() === 'true',
    releaseNotes: process.env.GAME_UPDATE_NOTES || 'Nova atualização do Distrito X City.'
  };
}
app.get('/api/game/version', (_req, res) => {
  const info = getGameUpdateInfo();
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (!info) return res.status(404).json({ ok: false, error: 'HTML do jogo não encontrado no servidor.' });
  res.json({ ok: true, ...info });
});
app.get('/api/game/latest', (_req, res) => {
  const file = findHtmlFile();
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('X-Distrito-X-Update', 'latest');
  if (!file) return res.status(404).send('HTML do jogo não encontrado no servidor.');
  res.type('html').sendFile(file);
});
app.get('/health', (_req, res) => res.json({ ok: true, jogo: 'L2X', uptime: Math.floor(process.uptime()) }));
app.get('/', (_req, res) => { const file = findHtmlFile(); if (file) return res.sendFile(file); res.status(200).send('Distrito X City Server online'); });
// Painel ADM independente do APK; sem cache para mostrar a versão publicada no servidor.
app.get(['/painel', '/painel.html'], (_req, res) => {
  const file = path.join(__dirname, 'painel.html');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  if (!fs.existsSync(file)) return res.status(404).send('painel.html não encontrado no servidor.');
  res.type('html').sendFile(file);
});
app.use('/data', (_req, res) => res.status(404).send('Not found'));
// ---- L2X 360° (versão 2.5D): ABERTO por padrão. Mesmo mundo e mesmas contas do /god.
// Para fechar de novo: crie a variável FECHAR_360=1 no Coolify e faça Redeploy (mostra a tela de encerrado).
const FECHAR_360 = String(process.env.FECHAR_360 == null ? '0' : process.env.FECHAR_360).trim() === '1';
function baseServidor(req) { return REDIRECIONAR_PARA || ('https://' + req.get('host')); }
function paginaFechado360(req) {
  const base = baseServidor(req);
  const corpo = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>L2X 360° encerrado</title>
<style>html,body{margin:0;height:100%;background:#140f12;color:#f3e6d0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
body{display:flex;align-items:center;justify-content:center;background:radial-gradient(ellipse at 50% 30%,#3a1c22 0%,#140f12 70%)}
.c{max-width:520px;margin:20px;padding:26px 24px;text-align:center;border:2px solid #b8913f;border-radius:18px;background:rgba(20,14,16,.92);box-shadow:0 0 40px rgba(0,0,0,.6)}
h1{margin:6px 0 4px;font-family:Georgia,serif;letter-spacing:4px;color:#f0c860;font-size:30px}h2{margin:0 0 14px;font-size:18px;color:#ff8a7a}
p{line-height:1.5;margin:8px 0;color:#e6d6bc}.b{display:inline-block;margin-top:16px;padding:12px 22px;border-radius:12px;background:linear-gradient(#f0c860,#b8862a);color:#2a1a08;font-weight:800;text-decoration:none}
.n{font-size:12px;color:#9c8a70;margin-top:14px}</style></head><body><div class="c">
<div style="font-size:34px">👑</div><h1>L2X</h1><h2>A versão 360° foi encerrada</h2>
<p>Obrigado por jogar o L2X 360°! Essa versão foi fechada e não dá mais para entrar por aqui.</p>
<p>Continue no <b>L2X normal</b>: é o mesmo mundo, com a <b>mesma conta, personagem e itens</b>.</p>
<a class="b" href="${base}/god">Jogar o L2X normal</a>
<p class="n">Se você usa o app L2X 360°, pode instalar o app L2X normal.</p></div>
<script>(function(){var BASE=${JSON.stringify(base)},VER=window.__VERSAO_CLIENTE__;
function verificar(){fetch(BASE+'/god360/api/version',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
 if(!j||!j.ok||!j.version||j.version===VER)return;
 if(location.protocol.indexOf('http')===0&&!window.__L2X_FILHO__){location.reload();return}
 return fetch(BASE+(j.updateUrl||'/god360/api/latest'),{cache:'no-store'}).then(function(r){return r.text()}).then(function(h){
  if(h.length<1e5||h.indexOf('nucleoServidor')<0||h.indexOf('__VERSAO_CLIENTE__')<0)return;
  try{localStorage.setItem('l2x_html',h);localStorage.setItem('l2x_html_ver',String(j.version))}catch(e){return}
  try{(window.top||window).location.reload()}catch(e){location.reload()}})}).catch(function(){})}
setTimeout(verificar,3000);setInterval(verificar,60000)})();</script>
<!-- nucleoServidor __VERSAO_CLIENTE__ (marcas para o atualizador dos apps) -->
`;
  const ver = 'fechado' + crypto.createHash('sha256').update(corpo).digest('hex').slice(0, 5);
  const preench = '\n<!--' + ' '.repeat(102400) + '-->\n';
  return { versao: ver, html: corpo.replace('<head>', '<head><script>window.__VERSAO_CLIENTE__=' + JSON.stringify(ver) + ';</script>') + preench + '</body></html>' };
}
if (FECHAR_360) {
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    const p = req.path;
    if (p === '/god360' || p === '/god360/' || p === '/L2X360.html' || p === '/l2x360.html' || p === '/god360/api/latest') {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.type('html').send(paginaFechado360(req).html);
    }
    if (p === '/god360/api/version') {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      const f = paginaFechado360(req);
      return res.json({ ok: true, version: f.versao, checksum: f.versao, size: f.html.length, updateUrl: '/god360/api/latest', mandatory: true, releaseNotes: 'A versão 360° foi encerrada. Jogue o L2X normal.' });
    }
    next();
  });
  console.log('L2X 360° FECHADO: /god360 mostra a tela de encerrado (para reabrir: apague FECHAR_360 ou use FECHAR_360=0).');
}
app.use(express.static(__dirname));
if (fs.existsSync(path.join(__dirname, 'public'))) app.use(express.static(path.join(__dirname, 'public')));
if (fs.existsSync(path.join(__dirname, 'www'))) app.use(express.static(path.join(__dirname, 'www')));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });
io.use((socket,next)=>{ const token=String(socket.handshake.query&&socket.handshake.query.authToken||''); const account=verifyAccountToken(token); if(!account)return next(new Error('LOGIN_REQUIRED')); socket.data.account=account; socket.data.accountKey=accountPlayerKey(account.id); next(); });

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; } }
function writeJsonAtomic(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data, null, 2)); fs.renameSync(tmp, file);
}
const persisted = readJson(DATA_FILE, { nextPlayerId: 1001, players: {}, verified: {}, banned: {}, adminLog: [] });
if (!persisted.players || typeof persisted.players !== 'object') persisted.players = {};
if (!persisted.verified || typeof persisted.verified !== 'object') persisted.verified = {};
if (!persisted.banned || typeof persisted.banned !== 'object') persisted.banned = {};
if (!persisted.kills || typeof persisted.kills !== 'object') persisted.kills = {};
if (!persisted.nameColors || typeof persisted.nameColors !== 'object') persisted.nameColors = {};
if (!persisted.vips || typeof persisted.vips !== 'object') persisted.vips = {};
// VIPs e códigos ficam exclusivamente no servidor. Os objetos antigos `vips`
// continuam sendo aceitos para não invalidar dados de versões anteriores.
if (!persisted.vipGold || typeof persisted.vipGold !== 'object') persisted.vipGold = {};
if (!persisted.vipNormal || typeof persisted.vipNormal !== 'object') persisted.vipNormal = {};
if (!persisted.vipCodes || typeof persisted.vipCodes !== 'object') persisted.vipCodes = {};
if (!persisted.vipGoldPromoUsed || typeof persisted.vipGoldPromoUsed !== 'object') persisted.vipGoldPromoUsed = {};
if (!persisted.roomKills || typeof persisted.roomKills !== 'object') persisted.roomKills = {'1':{},'2':{}};
if (!persisted.mvp || typeof persisted.mvp !== 'object') persisted.mvp = {};
if (!persisted.bios || typeof persisted.bios !== 'object') persisted.bios = {};
if (!persisted.deaths || typeof persisted.deaths !== 'object') persisted.deaths = {};
if (!persisted.damage || typeof persisted.damage !== 'object') persisted.damage = {};
if (typeof persisted.ownerId !== 'string') persisted.ownerId = null;
if (!Number.isFinite(persisted.nextPlayerId)) persisted.nextPlayerId = 1001;
const loginAttempts = new Map();
function saveData() { if (global.__L2Xrestaurando) return; writeJsonAtomic(DATA_FILE, persisted); }
function stablePlayerId(clientKey, nick) {
  const key = String(clientKey || '').trim().slice(0, 80);
  if (key && persisted.players[key]) { persisted.players[key].name=String(nick||persisted.players[key].name||'Jogador').slice(0,16); saveData(); return persisted.players[key].id; }
  const id = 'DX-' + String(persisted.nextPlayerId++).padStart(6, '0');
  const profile = { id, name: String(nick || 'Jogador').slice(0, 16), firstSeen: Date.now(), clientKey: key || null };
  if (key) persisted.players[key] = profile;
  saveData();
  return id;
}
function profileById(id) { return Object.values(persisted.players).find(p => p.id === id) || null; }
function isVerified(id) { return !!persisted.verified[id]; }
function isOwner(id) { return !!id && persisted.ownerId === id; }
function vipGoldAtivo(id) {
  const v = id && persisted.vipGold[id];
  return !!v && Number(v.expiresAt) > Date.now();
}
function vipNormalAtivo(id) {
  const v = id && persisted.vipNormal[id];
  return !!v && Number(v.expiresAt) > Date.now();
}
function isVip(id) { return !!id && (vipGoldAtivo(id) || vipNormalAtivo(id) || !!persisted.vips[id]); }
function vipIdentity(id) {
  return { vip:isVip(id), vipGold:vipGoldAtivo(id), vipNormal:vipNormalAtivo(id), vipGoldExpiresAt:Number(persisted.vipGold[id]?.expiresAt)||0, vipNormalExpiresAt:Number(persisted.vipNormal[id]?.expiresAt)||0 };
}
function codeHash(code) { return crypto.createHash('sha256').update(String(code).trim().toUpperCase()).digest('hex'); }
function emitVipState(playerId) {
  for (const roomId of ['1','2']) for (const pl of Object.values(rooms[roomId].players)) {
    if (pl.playerId !== playerId) continue;
    io.to(pl.id).emit('player:identity', { playerId, ...vipIdentity(playerId) });
    io.to('srv_'+roomId).emit('player:vip', { playerId, ...vipIdentity(playerId) });
  }
}
function killsFor(id) { return Math.max(0, Number(persisted.kills[id]) || 0); }
const NAME_COLORS = ['#ffffff','#d9f3ff','#8be9ff','#4dd0e1','#00bcd4','#80deea','#b2ebf2','#e0f7fa','#c5cae9','#9fa8da','#7986cb','#5c6bc0','#3f51b5','#b39ddb','#9575cd','#7e57c2','#673ab7','#d1c4e9','#f8bbd0','#f48fb1','#ec407a','#e91e63','#f8bbd0','#ffcdd2','#ef9a9a','#e57373','#f44336','#ffccbc','#ffab91','#ff8a65','#ff7043','#ff5722','#ffe0b2','#ffcc80','#ffb74d','#ffa726','#ff9800','#fff9c4','#fff59d','#ffee58','#ffeb3b','#dcedc8','#c5e1a5','#aed581','#8bc34a','#a5d6a7','#81c784','#66bb6a','#4caf50','#80cbc4'];
function unlockedColorCount(kills) { const n=Math.max(0,Number(kills)||0);return n<100?1:Math.min(50,2+Math.floor((n-100)/2000)); }
function publicHuman(p) { const k=killsFor(p.playerId); return {...p, isBot:false, verified:isVerified(p.playerId), ...vipIdentity(p.playerId), owner:isOwner(p.playerId), kills:k, nameColor:persisted.nameColors[p.playerId]||0, unlockedColors:unlockedColorCount(k)}; }
function logAdmin(action, details) { persisted.adminLog.unshift({ at: Date.now(), action, details }); persisted.adminLog = persisted.adminLog.slice(0, 100); saveData(); }
function authToken(req) { const raw = req.headers.authorization || ''; return raw.startsWith('Bearer ') ? raw.slice(7) : ''; }
function adminTokenSignature(issuedAt, expiresAt) {
  return crypto.createHmac('sha256', ADMIN_PASSWORD).update('distrito-x-admin:' + issuedAt + ':' + expiresAt).digest('hex');
}
function createAdminToken() {
  const issuedAt = Date.now(), expiresAt = issuedAt + 12 * 60 * 60 * 1000;
  return issuedAt + '.' + expiresAt + '.' + adminTokenSignature(issuedAt, expiresAt);
}
function isValidAdminToken(token) {
  if (!ADMIN_PASSWORD || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const issuedAt = Number(parts[0]), expiresAt = Number(parts[1]);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || issuedAt > Date.now() + 60000 || issuedAt < (Number(persisted.adminTokenRevokedBefore) || 0) || expiresAt <= Date.now() || expiresAt - issuedAt !== 12 * 60 * 60 * 1000) return false;
  const expected = Buffer.from(adminTokenSignature(issuedAt, expiresAt));
  const supplied = Buffer.from(parts[2]);
  return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}
function requireAdmin(req, res, next) {
  if (!isValidAdminToken(authToken(req))) return res.status(401).json({ ok: false, error: 'Sessão administrativa inválida ou expirada. Entre novamente no painel.' });
  next();
}

// --- CONTAS DISTRITO X (cadastro/login com senha protegida) ---
if (!persisted.accounts || typeof persisted.accounts !== 'object') persisted.accounts = {};
if (!persisted.accountNames || typeof persisted.accountNames !== 'object') persisted.accountNames = {};
if (!persisted.authSecret) { persisted.authSecret = crypto.randomBytes(32).toString('hex'); saveData(); }
const ACCOUNT_TOKEN_TTL = 90 * 24 * 60 * 60 * 1000;
function normalizeAccountName(v) { return String(v || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g,'').slice(0,24); }
function passwordHash(pass, salt) { return crypto.scryptSync(String(pass), salt, 64).toString('hex'); }
function safeEqualHex(a,b) { try { const aa=Buffer.from(String(a),'hex'),bb=Buffer.from(String(b),'hex'); return aa.length===bb.length&&crypto.timingSafeEqual(aa,bb); } catch { return false; } }
function makeAccountToken(accountId) { const exp=Date.now()+ACCOUNT_TOKEN_TTL, body=accountId+'.'+exp, sig=crypto.createHmac('sha256',persisted.authSecret).update(body).digest('hex'); return body+'.'+sig; }
function verifyAccountToken(token) { if(typeof token!=='string')return null; const p=token.split('.'); if(p.length!==3)return null; const exp=Number(p[1]); if(!Number.isFinite(exp)||exp<Date.now())return null; const body=p[0]+'.'+p[1],sig=crypto.createHmac('sha256',persisted.authSecret).update(body).digest('hex'); if(!safeEqualHex(sig,p[2]))return null; const acc=persisted.accounts[p[0]]; return acc?{id:acc.id,name:acc.nickname||acc.username,playerId:acc.playerId,token}:null; }
function accountPlayerKey(accountId) { return 'account:'+accountId; }
const accountAuthAttempts=new Map();
function checkAccountRateLimit(req,res){const key=req.ip||req.socket.remoteAddress||'unknown',now=Date.now();let a=accountAuthAttempts.get(key)||{count:0,resetAt:now+15*60*1000,blockedUntil:0};if(a.blockedUntil>now){res.status(429).json({ok:false,error:'Muitas tentativas. Aguarde 15 minutos.'});return false;}if(a.resetAt<now)a={count:0,resetAt:now+15*60*1000,blockedUntil:0};a.count++;if(a.count>10){a.blockedUntil=now+15*60*1000;accountAuthAttempts.set(key,a);res.status(429).json({ok:false,error:'Limite de tentativas. Aguarde 15 minutos.'});return false;}accountAuthAttempts.set(key,a);return true;}
app.post('/api/account/register',(req,res)=>{
 if(!checkAccountRateLimit(req,res))return;
 const username=normalizeAccountName(req.body&&req.body.username), password=String(req.body&&req.body.password||''), nick=String(req.body&&req.body.nickname||username).trim().slice(0,16);
 if(username.length<3||username.length>24)return res.status(400).json({ok:false,error:'Usuário deve ter de 3 a 24 caracteres (letras, números, _ . -).'});
 if(password.length<8||password.length>100)return res.status(400).json({ok:false,error:'A senha precisa ter pelo menos 8 caracteres.'});
 if(persisted.accountNames[username])return res.status(409).json({ok:false,error:'Este usuário já está cadastrado.'});
 const id='AC-'+crypto.randomBytes(12).toString('hex'),salt=crypto.randomBytes(16).toString('hex');
 const playerId='DX-'+String(persisted.nextPlayerId++).padStart(6,'0');
 persisted.accounts[id]={id,username,salt,passwordHash:passwordHash(password,salt),playerId,nickname:nick,createdAt:Date.now()};persisted.accountNames[username]=id;
 persisted.players[accountPlayerKey(id)]={id:playerId,name:nick,firstSeen:Date.now(),clientKey:accountPlayerKey(id),accountId:id};saveData();
 const token=makeAccountToken(id);res.set('Cache-Control','no-store').json({ok:true,token,accountId:id,playerId,nickname:nick});
});
app.post('/api/account/login',(req,res)=>{
 if(!checkAccountRateLimit(req,res))return;
 const username=normalizeAccountName(req.body&&req.body.username),password=String(req.body&&req.body.password||''),id=persisted.accountNames[username],acc=id&&persisted.accounts[id];
 if(!acc||!safeEqualHex(passwordHash(password,acc.salt),acc.passwordHash))return res.status(401).json({ok:false,error:'Usuário ou senha incorretos.'});
 const token=makeAccountToken(id);res.set('Cache-Control','no-store').json({ok:true,token,accountId:id,playerId:acc.playerId,nickname:acc.nickname});
});
app.get('/api/account/me',(req,res)=>{const t=verifyAccountToken(String(req.headers.authorization||'').replace(/^Bearer\s+/i,''));if(!t)return res.status(401).json({ok:false,error:'Sessão expirada.'});res.set('Cache-Control','no-store').json({ok:true,accountId:t.id,playerId:t.playerId,nickname:t.name});});

app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ ok: false, error: 'Configure ADMIN_PASSWORD nas variáveis do servidor antes de usar o painel.' });
  const ip=req.ip||req.socket.remoteAddress||'unknown',now=Date.now();
  let attempt=loginAttempts.get(ip)||{count:0,resetAt:now+15*60*1000,blockedUntil:0};
  if(attempt.blockedUntil>now)return res.status(429).json({ok:false,error:'Muitas tentativas. Aguarde 15 minutos antes de tentar novamente.'});
  if(attempt.resetAt<now)attempt={count:0,resetAt:now+15*60*1000,blockedUntil:0};
  const password = String(req.body && req.body.password || ''),pwBuf=Buffer.from(password),adminBuf=Buffer.from(ADMIN_PASSWORD);
  const valid=pwBuf.length===adminBuf.length&&crypto.timingSafeEqual(pwBuf,adminBuf);
  if(!valid){attempt.count++;if(attempt.count>=5)attempt.blockedUntil=now+15*60*1000;loginAttempts.set(ip,attempt);return res.status(attempt.blockedUntil?429:401).json({ok:false,error:attempt.blockedUntil?'Muitas tentativas. Aguarde 15 minutos.':'Senha incorreta.'});}
  loginAttempts.delete(ip);
  const token = createAdminToken();
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, token, expiresIn: 43200 });
});
app.post('/api/admin/logout', requireAdmin, (_req, res) => { persisted.adminTokenRevokedBefore = Date.now(); saveData(); res.json({ ok: true }); });

// ---- Distrito X City (jogo antigo) REMOVIDO: este servidor agora roda só o L2X. ----
// Ficaram só estruturas vazias para o painel ADM (login, VIP e log) continuar funcionando.
const rooms = { '1': { players:{}, bots:[], cars:[], chat:[], botTargetCount:0, botAuto:false, botsEnabled:false }, '2': { players:{}, bots:[], cars:[], chat:[], botTargetCount:0, botAuto:false, botsEnabled:false } };
function normalizeRoomId(raw) { return String(raw)==='2'?'2':'1'; }
io.on('connection', socket => { socket.emit('server:closed', { message: 'O Distrito X City foi desativado. Jogue o L2X.' }); socket.disconnect(true); });

// Persiste estatísticas acumuladas de dano sem gravar o disco a cada disparo.
setInterval(()=>{try{saveData();}catch(e){console.error('Falha ao salvar estatísticas:',e.message);}},30000);

// Admin API
app.get('/api/admin/status',requireAdmin,(_req,res)=>res.json({ok:true,ownerId:persisted.ownerId,uptime:Math.floor(process.uptime()),rooms:Object.fromEntries(['1','2'].map(id=>{const r=rooms[id];return[id,{humans:Object.keys(r.players).length,bots:r.bots.filter(b=>b.active!==false).length,botTargetCount:r.botTargetCount,botAuto:r.botAuto,capacity:MAX_HUMANS_PER_ROOM,cars:r.cars.length}]})),restart:readJson(RESTART_FILE,null)}));
app.get('/api/admin/players',requireAdmin,(_req,res)=>{const list=[];for(const roomId of ['1','2']){const r=rooms[roomId];Object.values(r.players).forEach(p=>list.push({room:roomId,id:p.playerId,socketId:p.id,name:p.name,verified:p.verified,hp:p.hp,damageDealt:p.damageDealt,damageReceived:p.damageReceived,kills:p.kills,deaths:p.deaths,online:true}));r.bots.filter(b=>b.active!==false).forEach(b=>list.push({room:roomId,id:b.id,socketId:b.id,name:b.name,verified:false,hp:b.hp,isBot:true,online:true}));}res.json({ok:true,players:list,profiles:Object.values(persisted.players).map(p=>({id:p.id,name:p.name,firstSeen:p.firstSeen,verified:isVerified(p.id),vip:isVip(p.id),owner:isOwner(p.id),kills:killsFor(p.id),mvp:Number(persisted.mvp[p.id])||0,deaths:Number(persisted.deaths[p.id])||0,damageDealt:Number(persisted.damage[p.id])||0,banned:!!persisted.banned[p.id],online:list.some(x=>x.id===p.id)}))});});
app.post('/api/admin/owner',requireAdmin,(req,res)=>{const id=String(req.body&&req.body.playerId||'').trim();if(!/^DX-\d{6}$/.test(id)||!profileById(id))return res.status(400).json({ok:false,error:'ID permanente não encontrado. Crie a conta no jogo primeiro.'});const grant=!!(req.body&&req.body.owner);const previous=persisted.ownerId;if(grant)persisted.ownerId=id;else if(persisted.ownerId===id)persisted.ownerId=null;else return res.status(400).json({ok:false,error:'Esse ID não é o dono atual.'});saveData();for(const roomId of ['1','2']){const room=rooms[roomId];for(const pl of Object.values(room.players)){if(pl.playerId===id||pl.playerId===previous){pl.invulnerable=false;pl.speedBoost=false;io.to(pl.id).emit('player:identity',{playerId:pl.playerId,verified:isVerified(pl.playerId),owner:isOwner(pl.playerId),kills:killsFor(pl.playerId),nameColor:persisted.nameColors[pl.playerId]||0,unlockedColors:unlockedColorCount(killsFor(pl.playerId)),vip:isVip(pl.playerId),invulnerable:false,speedBoost:false});io.to('srv_'+roomId).emit('player:moved',publicHuman(pl));}}}logAdmin(grant?'Dono definido':'Dono removido',{playerId:id,previousOwner:previous});res.json({ok:true,ownerId:persisted.ownerId});});
app.post('/api/admin/announce',requireAdmin,(req,res)=>{const message=String(req.body&&req.body.message||'').trim().slice(0,180);if(!message)return res.status(400).json({ok:false,error:'Digite um aviso.'});const payload={text:message,at:Date.now(),from:'DISTRITO X'};io.emit('owner:announcement',payload);logAdmin('Aviso global enviado',{message});res.json({ok:true});});
app.post('/api/admin/vip/gold-code',requireAdmin,(req,res)=>{
  const id=String(req.body&&req.body.playerId||'').trim();
  if(!/^[A-Za-z0-9_-]{1,32}$/.test(id)) return res.status(400).json({ok:false,error:'ID inválido.'});
  const offer=String(req.body&&req.body.offer||((req.body&&req.body.firstRechargeOnly===false)?'normal':'promo'));
  if(offer!=='promo'&&offer!=='normal') return res.status(400).json({ok:false,error:'Selecione uma oferta VIP Gold válida.'});
  if(offer==='promo'&&persisted.vipGoldPromoUsed[id]) return res.status(409).json({ok:false,error:'A promoção da primeira recarga já foi utilizada por este ID. Gere um código VIP Gold normal de R$ 30,00.'});
  let days=30,price='15.00';
  if(offer==='normal'){
    const requestedDays=Number(req.body&&req.body.days!=null?req.body.days:30);
    const maxDays=Math.floor((8640000000000000-Date.now())/86400000);
    if(!Number.isInteger(requestedDays)||requestedDays<30||requestedDays>maxDays) return res.status(400).json({ok:false,error:'O Gold normal aceita a partir de 30 dias; informe uma duração válida.'});
    const rawPrice=String(req.body&&req.body.price!=null?req.body.price:'30').trim().replace(',','.');
    if(!/^\d{1,6}(?:\.\d{1,2})?$/.test(rawPrice)||Number(rawPrice)<=0) return res.status(400).json({ok:false,error:'Informe um preço válido, maior que R$ 0,00 e com até duas casas decimais.'});
    days=requestedDays;price=Number(rawPrice).toFixed(2);
  }
  const raw='L2X-GOLD-'+crypto.randomBytes(12).toString('hex').toUpperCase();
  const hash=codeHash(raw), now=Date.now(), codeId=crypto.randomBytes(8).toString('hex');
  persisted.vipCodes[hash]={id:codeId,playerId:id,plan:'gold',offer,firstRechargeOnly:offer==='promo',days,price,createdAt:now,redeemBy:now+7*24*60*60*1000,usedAt:null,usedBy:null};
  saveData(); logAdmin('Código VIP Gold gerado',{playerId:id,codeId,offer,price,days});
  res.json({ok:true,playerId:id,code:raw,plan:'gold',offer,firstRechargeOnly:offer==='promo',days,price,redeemBy:persisted.vipCodes[hash].redeemBy});
});
app.post('/api/admin/vip/normal',requireAdmin,(req,res)=>{
  const id=String(req.body&&req.body.playerId||'').trim();
  if(!/^[A-Za-z0-9_-]{1,32}$/.test(id)) return res.status(400).json({ok:false,error:'ID de personagem inválido.'});
  const days=Math.max(1,Math.min(365,Math.floor(Number(req.body&&req.body.days)||1))), grant=req.body&&req.body.active!==false;
  if(!grant){delete persisted.vipNormal[id]; saveData(); emitVipState(id); logAdmin('VIP Normal retirado',{playerId:id}); return res.json({ok:true,playerId:id,active:false,...vipIdentity(id)});}
  const now=Date.now(), current=Number(persisted.vipNormal[id]?.expiresAt)>now?Number(persisted.vipNormal[id].expiresAt):now;
  persisted.vipNormal[id]={plan:'normal',days,grantedAt:now,expiresAt:current+days*24*60*60*1000,source:'admin'};
  saveData(); emitVipState(id); logAdmin('VIP Normal concedido',{playerId:id,days});
  res.json({ok:true,playerId:id,days,active:true,expiresAt:persisted.vipNormal[id].expiresAt,...vipIdentity(id)});
});
app.get('/api/admin/vip/status/:playerId',requireAdmin,(req,res)=>{
  const id=String(req.params.playerId||'').trim(); if(!/^[A-Za-z0-9_-]{1,32}$/.test(id)) return res.status(404).json({ok:false,error:'ID de personagem inválido.'});
  res.json({ok:true,playerId:id,promoUsed:!!persisted.vipGoldPromoUsed[id],gold:persisted.vipGold[id]||null,normal:persisted.vipNormal[id]||null,...vipIdentity(id)});
});

app.post('/api/admin/vip',requireAdmin,(req,res)=>{const id=String(req.body&&req.body.playerId||'').trim();if(!/^DX-\d{6}$/.test(id)||!profileById(id))return res.status(400).json({ok:false,error:'ID permanente não encontrado.'});const vip=!!(req.body&&req.body.vip);if(vip)persisted.vips[id]=true;else delete persisted.vips[id];saveData();for(const roomId of ['1','2'])for(const pl of Object.values(rooms[roomId].players))if(pl.playerId===id)io.to('srv_'+roomId).emit('player:vip',{playerId:id,vip});logAdmin(vip?'VIP concedido':'VIP retirado',{playerId:id});res.json({ok:true,playerId:id,vip});});
app.post('/api/admin/verify',requireAdmin,(req,res)=>{const id=String(req.body&&req.body.playerId||'').trim();if(!/^DX-\d{6}$/.test(id))return res.status(400).json({ok:false,error:'ID permanente inválido.'});const value=!!(req.body&&req.body.verified);persisted.verified[id]=value;if(!value)delete persisted.verified[id];saveData();for(const roomId of ['1','2']){const room=rooms[roomId];for(const p of Object.values(room.players)){if(p.playerId===id){p.verified=value;io.to('srv_'+roomId).emit('player:verification',{playerId:id,verified:value});}}}logAdmin(value?'Verificado concedido':'Verificado retirado',{playerId:id});res.json({ok:true,playerId:id,verified:value});});
app.post('/api/admin/kick',requireAdmin,(req,res)=>{const id=String(req.body&&req.body.playerId||'').trim();let found=null;for(const roomId of ['1','2']){const room=rooms[roomId];const p=Object.values(room.players).find(p=>p.playerId===id);if(p){found={room:roomId,socketId:p.id,name:p.name};break;}}if(!found)return res.status(404).json({ok:false,error:'Jogador não está online.'});const target=io.sockets.sockets.get(found.socketId);if(target)target.disconnect(true);logAdmin('Jogador expulso',{playerId:id,room:found.room});res.json({ok:true,playerId:id});});
app.post('/api/admin/ban',requireAdmin,(req,res)=>{const id=String(req.body&&req.body.playerId||'').trim();if(!/^DX-\d{6}$/.test(id))return res.status(400).json({ok:false,error:'ID permanente inválido.'});persisted.banned[id]=true;saveData();for(const roomId of ['1','2']){const p=Object.values(rooms[roomId].players).find(p=>p.playerId===id);if(p){const target=io.sockets.sockets.get(p.id);if(target)target.disconnect(true);}}logAdmin('Jogador banido',{playerId:id});res.json({ok:true,playerId:id,banned:true});});
app.post('/api/admin/unban',requireAdmin,(req,res)=>{const id=String(req.body&&req.body.playerId||'').trim();delete persisted.banned[id];saveData();logAdmin('Ban removido',{playerId:id});res.json({ok:true,playerId:id,banned:false});});
app.get('/api/admin/bans',requireAdmin,(_req,res)=>res.json({ok:true,bans:Object.keys(persisted.banned)}));
app.post('/api/admin/bots',requireAdmin,(_req,res)=>res.status(410).json({ok:false,error:'Os bots eram do Distrito X City, que foi removido. O servidor agora roda só o L2X.'}));
app.post('/api/admin/bot-auto',requireAdmin,(_req,res)=>res.status(410).json({ok:false,error:'Os bots eram do Distrito X City, que foi removido. O servidor agora roda só o L2X.'}));
app.post('/api/admin/restart',requireAdmin,(req,res)=>{const minutes=Math.max(0,Math.min(1440,Number(req.body&&req.body.minutes)||0));if(minutes<=0)return res.status(400).json({ok:false,error:'Informe um prazo de reinício válido.'});const when=Date.now()+minutes*60000;writeJsonAtomic(RESTART_FILE,{at:when,minutes,createdAt:Date.now()});if(restartTimer)clearTimeout(restartTimer);restartTimer=setTimeout(()=>{try{fs.unlinkSync(RESTART_FILE);}catch(_){}console.log('Reinício agendado solicitado pelo painel ADM.');process.exit(1);},Math.max(0,when-Date.now()));logAdmin('Reinício agendado',{minutes,at:when});res.json({ok:true,at:when,minutes});});
app.post('/api/admin/restart-cancel',requireAdmin,(_req,res)=>{try{fs.unlinkSync(RESTART_FILE);}catch(_){}if(restartTimer){clearTimeout(restartTimer);restartTimer=null;}logAdmin('Reinício cancelado',{});res.json({ok:true});});
app.get('/api/admin/log',requireAdmin,(_req,res)=>res.json({ok:true,logs:persisted.adminLog.slice(0,50)}));
let restartTimer=null;
function schedulePersistedRestart(){const schedule=readJson(RESTART_FILE,null);if(!schedule||!schedule.at)return;const delay=Math.max(0,schedule.at-Date.now());restartTimer=setTimeout(()=>{try{fs.unlinkSync(RESTART_FILE);}catch(_){}console.log('Reinício agendado solicitado pelo painel ADM.');process.exit(1);},delay);}
schedulePersistedRestart();

// ============================================================================
// PROJETO GoD 2D — MMORPG top-down (bloco ADICIONADO; não altera o Distrito X)
// Página do jogo: /god   ·   Conexão: Socket.IO no namespace /god
// As regras vêm do arquivo god2d.html (trecho NUCLEO), na mesma pasta.
// Contas do GoD 2D ficam separadas das contas do Distrito X.
// ============================================================================
(function iniciarProjetoGoD2D() {
  // Procura o arquivo do jogo (aceita god2d.html ou index.html, na pasta do servidor, em public/ ou www/)
  const candidatosGod = ['Index.html', 'index.html', 'public/Index.html', 'public/index.html', 'www/Index.html', 'www/index.html', 'god2d.html', 'public/god2d.html', 'www/god2d.html']
    .map(f => path.join(__dirname, f));
  const arquivoHtml = candidatosGod.find(f => { try { return fs.existsSync(f) && fs.readFileSync(f, 'utf8').indexOf('/*<NUCLEO>*/') >= 0; } catch (_) { return false; } });
  const desligarGod = motivo => {
    console.log('Projeto GoD 2D desativado: ' + motivo);
    app.get('/god/saude', (_req, res) => res.json({ ok: false, motivo }));
    // Painel ADM: avisa que o L2X está desligado (não afeta o Distrito X)
    app.get('/api/admin/god/contas', requireAdmin, (_req, res) => res.status(503).json({ ok: false, error: 'L2X desligado: ' + motivo }));
    app.post('/api/admin/god/adm', requireAdmin, (_req, res) => res.status(503).json({ ok: false, error: 'L2X desligado: ' + motivo }));
  };
  if (!arquivoHtml) return desligarGod('arquivo do jogo (god2d.html) não encontrado na pasta do servidor');
  let NUCLEO_GOD;
  try {
    const html = fs.readFileSync(arquivoHtml, 'utf8');
    const ini = html.indexOf('/*<NUCLEO>*/'), fim = html.indexOf('/*</NUCLEO>*/');
    if (ini < 0 || fim < 0) throw new Error('marcadores /*<NUCLEO>*/ não encontrados');
    NUCLEO_GOD = new Function(html.slice(ini, fim) + '\nreturn NUCLEO;')();
  } catch (e) { return desligarGod('falha ao carregar as regras: ' + e.message); }
  console.log('Projeto GoD 2D: regras carregadas de ' + path.relative(__dirname, arquivoHtml));

  const arquivoDados = path.join(DATA_DIR, 'god2d-mundo.json');
  let dadosSalvos = null;
  try { dadosSalvos = JSON.parse(fs.readFileSync(arquivoDados, 'utf8')); } catch (_) { dadosSalvos = null; }
  const godIdCanonico = id => String(id == null ? '' : id).trim().replace(/^0+(?=\d)/, '');
  function godPrazoVip(registros, ids) {
    const procurados = new Set(ids.map(godIdCanonico).filter(Boolean));
    let prazo = 0;
    for (const [id, registro] of Object.entries(registros || {})) {
      if (procurados.has(godIdCanonico(id))) prazo = Math.max(prazo, Number(registro && registro.expiresAt) || 0);
    }
    return prazo;
  }
  function godIdsDaConta(conta, idConta, idPersonagem) {
    return [idConta, conta && conta.idConta, idPersonagem, ...((conta && Array.isArray(conta.personagens)) ? conta.personagens : [])]
      .map(v => String(v == null ? '' : v).trim()).filter(Boolean);
  }
  function sincronizarContaVipGod(conta, ids, agora = Date.now()) {
    if (!conta) return { vip: false, vipAte: 0, vipGoldAte: 0 };
    const goldAte = Math.max(Number(conta.vipGoldAte) || 0, godPrazoVip(persisted.vipGold, ids));
    const vipAte = Math.max(Number(conta.vipAte) || 0, godPrazoVip(persisted.vipNormal, ids), goldAte);
    if (vipAte > agora) { conta.vip = true; conta.vipAte = vipAte; }
    if (goldAte) conta.vipGoldAte = goldAte;
    return { vip: !!conta.vip && (!(Number(conta.vipAte) > 0) || Number(conta.vipAte) > agora), vipAte: Number(conta.vipAte) || 0, vipGoldAte: goldAte };
  }
  // Aplica VIPs Gold já persistidos antes de criar o mundo, inclusive registros antigos vinculados ao personagem.
  if (dadosSalvos && dadosSalvos.contas && typeof dadosSalvos.contas === 'object') {
    for (const conta of Object.values(dadosSalvos.contas)) {
      const ids = godIdsDaConta(conta, conta && conta.idConta, '');
      sincronizarContaVipGod(conta, ids);
    }
  }
  const nsp = io.of('/god'); // namespace próprio: não passa pelo login do Distrito X
  const conexoesGod = new Map();
  const godPlayerBySocket = new Map();
  const godCharacterBySocket = new Map();
  function obterContaVivaGod(idConta, idPersonagem) {
    const estado = mundoGod.exportar();
    const contas = estado && estado.contas || {};
    const canonico = godIdCanonico(idConta);
    return Object.values(contas).find(c => canonico && godIdCanonico(c && c.idConta) === canonico)
      || Object.values(contas).find(c => idPersonagem && Array.isArray(c && c.personagens) && c.personagens.map(String).includes(String(idPersonagem)))
      || null;
  }
  function sincronizarVipGod(idConta, idPersonagem) {
    const conta = obterContaVivaGod(idConta, idPersonagem);
    const ids = godIdsDaConta(conta, idConta, idPersonagem);
    return sincronizarContaVipGod(conta, ids);
  }
  function resgatarGoldGod(socketId, code) {
    const playerId=String(godPlayerBySocket.get(socketId)||'').trim();
    const characterId=String(godCharacterBySocket.get(socketId)||'').trim();
    if(!playerId) return {ok:false,error:'Entre com sua conta e personagem antes de resgatar.'};
    const raw=String(code||'').trim().toUpperCase().slice(0,80);
    if(!/^[A-Z0-9-]{12,80}$/.test(raw)) return {ok:false,error:'Código inválido.'};
    const rec=persisted.vipCodes[codeHash(raw)];
    if(!rec||rec.usedAt) return {ok:false,error:'Código inválido ou já utilizado.'};
    if(Number(rec.redeemBy)<=Date.now()) return {ok:false,error:'Este código expirou.'};
    if(String(rec.playerId)!==playerId&&String(rec.playerId)!==characterId) return {ok:false,error:'Este código foi gerado para outro ID.'};
    const offer=String(rec.offer||(rec.firstRechargeOnly===false?'normal':'promo'));
    const isPromo=offer==='promo';
    if(isPromo&&(persisted.vipGoldPromoUsed[playerId]||(characterId&&persisted.vipGoldPromoUsed[characterId]))) return {ok:false,error:'A promoção da primeira recarga já foi utilizada por este ID. Use um código VIP Gold normal.'};
    const now=Date.now(),days=Math.max(1,Math.min(365,Math.floor(Number(rec.days)||30)));
    const contaViva=obterContaVivaGod(playerId,characterId),ids=godIdsDaConta(contaViva,playerId,characterId);
    rec.usedAt=now; rec.usedBy=playerId;
    if(isPromo)persisted.vipGoldPromoUsed[playerId]=now;
    const currentExpiry=Math.max(Number(contaViva&&contaViva.vipAte)||0,godPrazoVip(persisted.vipNormal,ids),godPrazoVip(persisted.vipGold,ids),Number(contaViva&&contaViva.vipGoldAte)||0,now);
    persisted.vipGold[playerId]={plan:'gold',offer,days,activatedAt:now,expiresAt:currentExpiry+days*24*60*60*1000,source:'code',codeId:rec.id||codeHash(raw).slice(0,12)};
    persisted.vips[playerId]=true; saveData();
    const vip=sincronizarVipGod(playerId,characterId);
    logAdmin('VIP Gold resgatado',{playerId,codeId:rec.id||codeHash(raw).slice(0,12)});
    return {ok:true,playerId,plan:'gold',offer,days,expiresAt:persisted.vipGold[playerId].expiresAt,...vip};
  }
  const mundoGod = NUCLEO_GOD.criarMundo({
    enviar: (sid, msg) => { const s = conexoesGod.get(sid); if (msg && (msg.t === 'eu' || msg.t === 'entrou') && msg.eu && msg.eu.id) { const accountId=String(msg.eu.idConta||msg.eu.contaId||'').trim(),characterId=String(msg.eu.id).trim(); godPlayerBySocket.set(sid,accountId||characterId); godCharacterBySocket.set(sid,characterId); const vip=sincronizarVipGod(accountId,characterId); msg.eu.vip=vip.vip; msg.eu.vipAte=vip.vipAte; msg.eu.vipResta=vip.vipAte>Date.now()?vip.vipAte-Date.now():0; msg.eu.vipGoldAte=vip.vipGoldAte; } if (s) s.emit('m', msg); },
    fechar: sid => { const s = conexoesGod.get(sid); if (s) setTimeout(() => s.disconnect(true), 200); },
    hash: {
      gerar: senha => new Promise((ok, falha) => {
        const sal = crypto.randomBytes(16).toString('hex');
        crypto.scrypt(senha, sal, 32, (e, k) => e ? falha(e) : ok('scrypt$' + sal + '$' + k.toString('hex')));
      }),
      conferir: (senha, guardado) => new Promise(ok => {
        const [tipo, sal, alvo] = String(guardado || '').split('$');
        if (tipo !== 'scrypt' || !sal || !alvo) return ok(false);
        crypto.scrypt(senha, sal, 32, (e, k) => { const b = Buffer.from(alvo, 'hex'); ok(!e && b.length === k.length && crypto.timingSafeEqual(k, b)); });
      }),
    },
    token: () => crypto.randomBytes(18).toString('hex'),
    agora: () => Date.now(),
    aleatorio: Math.random,
    dados: dadosSalvos,
    offline: false,
    log: e => console.error('Projeto GoD 2D:', e),
  });
  function salvarGod() {
    if (global.__L2Xrestaurando) return; // durante a restauração do backup nada pode sobrescrever o arquivo
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(arquivoDados + '.tmp', JSON.stringify(mundoGod.exportar()));
      fs.renameSync(arquivoDados + '.tmp', arquivoDados);
    } catch (e) { console.error('Projeto GoD 2D: falha ao salvar:', e.message); }
  }


// ---- Carregador leve do atualizador (APK/celular) ----
// O app instalado guarda o jogo baixado no localStorage, que tem limite de ~5 milhões de caracteres
// (junto com o save offline). O jogo passou de 4 milhões, então às vezes não cabia mais e a
// atualização falhava ("Não deu para baixar a atualização agora"). Agora /god/api/latest manda um
// carregador pequeno (cabe sempre); ele baixa o jogo completo (?full=1), guarda no IndexedDB
// (sem esse limite) e abre o jogo. Os apps já instalados atualizam sozinhos, sem APK novo.
function carregadorLeve(req, versao, rotaCompleta) {
  const base = REDIRECIONAR_PARA || ('https://' + String(req.get('host') || ''));
  const enche = '/*' + 'L2X'.repeat(34000) + '*/';
  return '<!doctype html>\n<html lang="pt-BR">\n<head>\n<meta charset="UTF-8" />\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />\n' +
    '<style>html,body{margin:0;height:100%;background:#140f12;color:#f3e6c8;font:16px sans-serif}#l2xMsg{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;text-align:center;padding:20px}#l2xMsg button{font:bold 16px sans-serif;padding:12px 22px;border:0;border-radius:10px;background:#c8963e;color:#241912}</style>\n' +
    '</head>\n<body><div id="l2xMsg"><b>L2X</b><span id="l2xTxt">Carregando o jogo...</span></div>\n<script>/* carregador leve · nucleoServidor · __VERSAO_CLIENTE__ */\n(function(){\n' +
    'var V=' + JSON.stringify(String(versao)) + ',URL=' + JSON.stringify(base + rotaCompleta + '?full=1&v=' + encodeURIComponent(String(versao))) + ';\n' +
    'function txt(t,bt){var e=document.getElementById("l2xTxt");if(e)e.textContent=t;if(bt&&!document.getElementById("l2xBt")){var b=document.createElement("button");b.id="l2xBt";b.textContent="Tentar de novo";b.onclick=function(){location.reload()};document.getElementById("l2xMsg").appendChild(b)}}\n' +
    'function abre(h){h=h.replace("<head>","<head><script>window.__L2X_FILHO__=1;<\\/script>");document.open();document.write(h);document.close()}\n' +
    'function banco(cb){try{var r=indexedDB.open("l2x_jogo",1);r.onupgradeneeded=function(){r.result.createObjectStore("html")};r.onsuccess=function(){cb(r.result)};r.onerror=function(){cb(null)}}catch(e){cb(null)}}\n' +
    'function le(db,k,cb){if(!db)return cb(null);try{var q=db.transaction("html","readonly").objectStore("html").get(k);q.onsuccess=function(){cb(q.result||null)};q.onerror=function(){cb(null)}}catch(e){cb(null)}}\n' +
    'function grava(db,h){if(!db)return;try{var o=db.transaction("html","readwrite").objectStore("html");o.put(h,V);o.put(h,"ultimo")}catch(e){}}\n' +
    'function bom(h){return typeof h==="string"&&h.length>100000&&h.indexOf("nucleoServidor")>=0&&h.indexOf("/*<NUCLEO>*/")>=0}\n' +
    'banco(function(db){le(db,V,function(h){if(bom(h))return abre(h);txt("Baixando a nova vers\\u00E3o do jogo...");\n' +
    ' fetch(URL,{cache:"no-store"}).then(function(r){if(!r.ok)throw 0;return r.text()}).then(function(h){if(!bom(h))throw 0;grava(db,h);abre(h)})\n' +
    ' .catch(function(){le(db,"ultimo",function(u){if(bom(u))return abre(u);txt("Sem conex\\u00E3o com o servidor. Verifique a internet.",1)})})})});\n' +
    '})();</script>\n<script>' + enche + '</script>\n</body>\n</html>\n';
}
  app.get(['/god', '/god/'], (_req, res) => { res.set('Cache-Control', 'no-cache'); res.type('html').sendFile(arquivoHtml); });
  // Atualizador do GoD 2D (mesmo esquema do Distrito X): o hash muda quando o god2d.html publicado muda.
  // A versão embutida no cliente não entra no hash, para o atualizador não entrar em ciclo.
  function infoAtualizacaoGod() {
    const { hash, size } = hashArquivoCacheado(arquivoHtml, /const VERSAO_CLIENTE='[^']*';/, "const VERSAO_CLIENTE='__VERSION__';");
    const html = { length: size };
    return { version: hash.slice(0, 12), checksum: hash, size: html.length, updateUrl: '/god/api/latest',
      mandatory: String(process.env.GOD_UPDATE_REQUIRED || 'false').toLowerCase() === 'true',
      releaseNotes: process.env.GOD_UPDATE_NOTES || 'Nova atualização do Projeto GoD 2D.' };
  }
  app.get('/god/api/version', (_req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try { res.json({ ok: true, ...infoAtualizacaoGod() }); } catch (e) { res.status(404).json({ ok: false, error: 'god2d.html não encontrado no servidor.' }); }
  });
  app.get('/god/api/latest', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate'); res.set('Pragma', 'no-cache');
    if (req.query.full !== '1') {
      try { return res.type('html').send(carregadorLeve(req, infoAtualizacaoGod().version, '/god/api/latest')); } catch (e) { /* cai no arquivo completo */ }
    }
    res.set('Content-Disposition', 'attachment; filename="god2d.html"');
    res.type('html').sendFile(arquivoHtml);
  });
  // ---- L2X 360° : segunda versão do cliente (câmera 360). Mesmo mundo, mesmas contas, mesmo /god (Socket.IO).
  // Página: /god360 · atualizador próprio: /god360/api/version e /god360/api/latest (arquivo L2X360.html).
  const arquivo360 = ['L2X360.html', 'public/L2X360.html', 'www/L2X360.html'].map(f => path.join(__dirname, f)).find(f => { try { return fs.existsSync(f); } catch (_) { return false; } });
  function infoAtualizacao360() {
    const { hash, size } = hashArquivoCacheado(arquivo360, /const VERSAO_CLIENTE='[^']*';/, "const VERSAO_CLIENTE='__VERSION__';");
    const html = { length: size };
    return { version: hash.slice(0, 12), checksum: hash, size: html.length, updateUrl: '/god360/api/latest',
      mandatory: String(process.env.GOD_UPDATE_REQUIRED || 'false').toLowerCase() === 'true',
      releaseNotes: process.env.GOD360_UPDATE_NOTES || process.env.GOD_UPDATE_NOTES || 'Nova atualização do L2X 360°.' };
  }
  app.get(['/god360', '/god360/'], (_req, res) => {
    if (!arquivo360) return res.status(404).send('L2X360.html não encontrado no servidor.');
    res.set('Cache-Control', 'no-cache'); res.type('html').sendFile(arquivo360);
  });
  app.get('/god360/api/version', (_req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!arquivo360) return res.status(404).json({ ok: false, error: 'L2X360.html não encontrado no servidor.' });
    try { res.json({ ok: true, ...infoAtualizacao360() }); } catch (e) { res.status(500).json({ ok: false, error: 'falha ao ler L2X360.html' }); }
  });
  app.get('/god360/api/latest', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate'); res.set('Pragma', 'no-cache');
    if (!arquivo360) return res.status(404).send('L2X360.html não encontrado no servidor.');
    if (req.query.full !== '1') {
      try { return res.type('html').send(carregadorLeve(req, infoAtualizacao360().version, '/god360/api/latest')); } catch (e) { /* cai no arquivo completo */ }
    }
    res.set('Content-Disposition', 'attachment; filename="L2X360.html"');
    res.type('html').sendFile(arquivo360);
  });
  console.log(arquivo360 ? 'L2X 360° ativo em /god360' : 'L2X 360°: L2X360.html não encontrado (só /god ativo)');
  // ---- BACKUP / MUDANÇA DE SERVIDOR (só ADM) ----
  // Baixa tudo (contas, personagens, itens, VIP) e restaura em outro servidor, conferindo as quantidades.
  function contagemBackup(god, dist) {
    const g = god || {}, d = dist || {};
    return { contas: Object.keys(g.contas || {}).length, personagens: Object.keys(g.personagens || {}).length,
      vipGold: Object.keys(d.vipGold || {}).length, vipNormal: Object.keys(d.vipNormal || {}).length };
  }
  app.get('/api/admin/backup/resumo', requireAdmin, (_req, res) => {
    try { res.json({ ok: true, ...contagemBackup(mundoGod.exportar(), persisted), online: mundoGod.online(), pastaDados: DATA_DIR }); }
    catch (e) { res.status(500).json({ ok: false, error: 'Falha ao contar as contas.' }); }
  });
  app.get('/api/admin/backup', requireAdmin, (_req, res) => {
    try {
      const god = mundoGod.exportar(); salvarGod();
      const pacote = { tipo: 'backup-l2x', versao: 1, geradoEm: Date.now(), contagem: contagemBackup(god, persisted), god, distrito: persisted };
      const nome = 'backup-l2x-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.json';
      res.set('Cache-Control', 'no-store'); res.set('Content-Disposition', 'attachment; filename="' + nome + '"');
      res.type('application/json').send(JSON.stringify(pacote));
      logAdmin('Backup baixado', pacote.contagem);
    } catch (e) { res.status(500).json({ ok: false, error: 'Falha ao gerar o backup.' }); }
  });
  app.post('/api/admin/backup/restaurar', requireAdmin, express.json({ limit: '80mb' }), (req, res) => {
    const b = req.body || {};
    if (b.tipo !== 'backup-l2x' || !b.god || typeof b.god.contas !== 'object' || typeof b.god.personagens !== 'object' || !b.distrito)
      return res.status(400).json({ ok: false, error: 'Arquivo inválido: use o backup baixado pelo painel.' });
    const conta = contagemBackup(b.god, b.distrito);
    if (b.contagem && (b.contagem.contas !== conta.contas || b.contagem.personagens !== conta.personagens))
      return res.status(400).json({ ok: false, error: 'O arquivo está incompleto (as quantidades não batem). Baixe o backup de novo.' });
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const carimbo = Date.now();
      for (const f of [arquivoDados, DATA_FILE]) { try { if (fs.existsSync(f)) fs.copyFileSync(f, f + '.antes-restaurar-' + carimbo + '.json'); } catch (_) {} }
      global.__L2Xrestaurando = true; // daqui em diante nada salva por cima
      fs.writeFileSync(arquivoDados + '.tmp', JSON.stringify(b.god)); fs.renameSync(arquivoDados + '.tmp', arquivoDados);
      const dist = b.distrito; dist.adminLog = [{ at: Date.now(), action: 'Backup restaurado', details: conta }].concat(dist.adminLog || []).slice(0, 200);
      fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(dist, null, 2)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
      res.json({ ok: true, ...conta, reiniciando: true });
      setTimeout(() => process.exit(0), 1500); // o servidor reinicia sozinho e carrega o backup
    } catch (e) { global.__L2Xrestaurando = false; res.status(500).json({ ok: false, error: 'Falha ao gravar o backup: ' + e.message }); }
  });
  app.get('/god/saude', (_req, res) => res.json({ ok: true, versao: NUCLEO_GOD.VERSAO, online: mundoGod.online(), conexoes: conexoesGod.size }));
  // L2X: o jogador fechou o app ou a aba — desconecta o personagem na hora
  // (quem só foi para o segundo plano continua online; isto é só para quem FECHOU o jogo).
  app.post('/god/api/sair', express.text({ type: '*/*', limit: '2kb' }), (req, res) => {
    let tok = '';
    try { const corpo = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}); tok = String(JSON.parse(corpo).token || ''); }
    catch (_) { tok = String(req.body || '').trim(); }
    let n = 0;
    try { if (typeof mundoGod.sairToken === 'function') n = mundoGod.sairToken(tok.slice(0, 80)); } catch (_) { n = 0; }
    if (n) salvarGod();
    res.json({ ok: true, n });
  });

  // ---- Painel ADM do L2X (mesmo login/token do painel do Distrito X) ----
  // Só lista as contas do L2X e dá/tira o privilégio de ADM. O resto o ADM faz pelo painel dentro do jogo.
  const godTemPainel = () => typeof mundoGod.painelContas === 'function' && typeof mundoGod.painelDefinirAdm === 'function';
  app.get('/api/admin/god/contas', requireAdmin, (_req, res) => {
    if (!godTemPainel()) return res.status(503).json({ ok: false, error: 'Atualize o god2d.html para usar o painel do L2X.' });
    try { res.json(mundoGod.painelContas()); } catch (e) { res.status(500).json({ ok: false, error: 'Falha ao ler as contas do L2X.' }); }
  });
  app.post('/api/admin/god/adm', requireAdmin, (req, res) => {
    if (!godTemPainel()) return res.status(503).json({ ok: false, error: 'Atualize o god2d.html para usar o painel do L2X.' });
    const conta = String((req.body && req.body.conta) || '').trim().slice(0, 32);
    const admin = !!(req.body && req.body.admin);
    if (!conta) return res.status(400).json({ ok: false, error: 'Informe o ID da conta (ex.: 01), o usuário ou o nome do personagem.' });
    let r;
    try { r = mundoGod.painelDefinirAdm(conta, admin); } catch (e) { return res.status(500).json({ ok: false, error: 'Falha ao alterar o ADM no L2X.' }); }
    if (!r || !r.ok) return res.status(404).json(r || { ok: false, error: 'Conta não encontrada.' });
    salvarGod();
    logAdmin(admin ? 'L2X: deu ADM' : 'L2X: tirou ADM', { conta: r.id, usuario: r.usuario });
    res.json(r);
  });

  nsp.on('connection', socket => {
    if (REDIRECIONAR_PARA) { // servidor antigo: ninguém joga mais aqui
      socket.emit('m', { t: 'erro', msg: 'O L2X mudou de servidor! Feche e abra o jogo de novo para atualizar. Pelo navegador: ' + REDIRECIONAR_PARA + '/god' });
      setTimeout(() => socket.disconnect(true), 1500);
      return;
    }
    conexoesGod.set(socket.id, socket);
    mundoGod.conectar(socket.id);
    let janela = 0, contagem = 0;
    socket.on('m', msg => {
      const agora = Date.now();
      if (agora - janela > 1000) { janela = agora; contagem = 0; }
      if (++contagem > 60 || !msg || typeof msg !== 'object') return;
      if (msg.t === 'vip:redeem') { socket.emit('m', { t:'vip:redeem:result', ...resgatarGoldGod(socket.id,msg.code) }); return; }
      mundoGod.receber(socket.id, msg);
    });
    socket.on('disconnect', () => { conexoesGod.delete(socket.id); godPlayerBySocket.delete(socket.id); godCharacterBySocket.delete(socket.id); mundoGod.desconectar(socket.id); });
  });

  let ultimoTick = Date.now();
  setInterval(() => { const agora = Date.now(); mundoGod.tick(Math.min(0.25, (agora - ultimoTick) / 1000)); ultimoTick = agora; }, 50);
  setInterval(() => { if (mundoGod.precisaSalvar()) salvarGod(); }, 30000);
  // Ao desligar (deploy/reinício), salva o GoD 2D e também os dados do Distrito X antes de sair.
  for (const sinal of ['SIGINT', 'SIGTERM']) process.once(sinal, () => { salvarGod(); try { saveData(); } catch (_) { /* nada */ } process.exit(0); });
  console.log('Projeto GoD 2D v' + NUCLEO_GOD.VERSAO + ' ativo em /god (dados: ' + arquivoDados + ')');
})();

server.listen(PORT,()=>console.log(`Servidor do L2X online na porta ${PORT}.`));
