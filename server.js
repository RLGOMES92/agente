import 'dotenv/config';
import 'express-async-errors';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { loadCompaniesFromDatabase, askAI, parseReply, FALLBACK_HANDOFF } from './agent.js';
import { sendText } from './whatsapp.js';
import * as db from './db-supabase.js';
import { waitUntil } from '@vercel/functions';
import { verifyMetaSignature, parseReactivationCommand } from './security.js';

let companies = {};
let byPhoneId = {};
async function refreshCompanies() {
  companies = await loadCompaniesFromDatabase();
  for (const company of Object.values(companies)) {
    const envName = `TEAM_NUMBER_${company.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
    const configuredNumber = process.env[envName] || company.team_number || '';
    company.team_number = /^\d{8,15}$/.test(configuredNumber) ? configuredNumber : '';
    if (configuredNumber && !company.team_number) {
      console.warn(`[CONFIG] ${company.id}: ${envName} deve conter de 8 a 15 dígitos; transbordo sem notificação.`);
    }
  }
  byPhoneId = Object.fromEntries(Object.values(companies).filter((c) => c.phone_number_id).map((c) => [c.phone_number_id, c]));
  return companies;
}
let initialization;
async function ensureInitialized() {
  if (!initialization) {
    initialization = refreshCompanies().catch((error) => {
      // Allow a later request to retry after a transient Supabase/network failure.
      initialization = null;
      throw error;
    });
  }
  await initialization;
}
if (!process.env.APP_SECRET && !process.env.META_APP_SECRET) console.warn('[SEGURANÇA] APP_SECRET ausente: webhooks serão rejeitados em qualquer ambiente.');
const app = express();
// Vercel sits behind one trusted proxy; use its forwarded client IP for rate limiting.
app.set('trust proxy', 1);
const scrypt = promisify(crypto.scrypt);
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const USER_ROLES = new Set(['platform_admin', 'company_admin', 'operator', 'viewer']);
const root = path.dirname(fileURLToPath(import.meta.url));
const companyIdPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const tokenEnvPattern = /^WA_TOKEN_[A-Z0-9_]{1,56}$/;
const companyVariableKeys = [
  'NOME_EMPRESA', 'OBJETIVO_FINAL', 'TOM_DE_VOZ', 'EMOJIS',
  'REGRAS_ESPECIFICAS', 'DADOS_INSTITUCIONAIS', 'CATALOGO_PRECOS',
  'RESTRICOES', 'LINK_FECHAMENTO', 'PERGUNTA_QUALIFICACAO',
  'REGRA_DE_FECHAMENTO', 'DESCRICAO_CURTA_NEGOCIO',
];
function validateCompanyConfig(id, input) {
  if (!companyIdPattern.test(id) || id.startsWith('_')) return 'Identificador inválido.';
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Configuração inválida.';
  if (typeof input.phone_number_id !== 'string' || (input.phone_number_id && !/^\d{8,30}$/.test(input.phone_number_id))) return 'phone_number_id deve conter somente de 8 a 30 dígitos.';
  if (typeof input.team_number !== 'string' || (input.team_number && !/^\d{8,15}$/.test(input.team_number))) return 'team_number deve conter de 8 a 15 dígitos.';
  if (typeof input.token_env !== 'string' || !tokenEnvPattern.test(input.token_env)) return 'token_env inválido.';
  if (!input.variables || typeof input.variables !== 'object' || Array.isArray(input.variables)) return 'variables é obrigatório.';
  for (const key of companyVariableKeys) {
    const value = input.variables[key];
    if (typeof value !== 'string' || !value.trim() || value.length > 4000) return `Campo variables.${key} inválido.`;
  }
  const duplicate = Object.values(companies).find((company) => company.id !== id && input.phone_number_id && company.phone_number_id === input.phone_number_id);
  if (duplicate) return 'Este phone_number_id já está associado a outra empresa.';
  return null;
}
function safeCompanyConfig(company) {
  return {
    id: company.id,
    phone_number_id: company.phone_number_id || '',
    token_env: company.token_env,
    team_number: company.team_number || '',
    variables: company.variables || {},
  };
}

app.use(express.static(path.join(root, 'public'), { index: 'index.html', maxAge: '1h' }));
app.get('/painel', (_req,res)=>res.redirect(302,'/'));
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.raw = buf; } }));
// /health fica antes do middleware de inicialização: o smoke test do deploy
// não deve depender do Supabase nem dos segredos para responder.
app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, service: 'agente-whatsapp' });
});
app.use(async (_req,res,next)=>{try{await ensureInitialized();next();}catch(e){console.error('[INIT]',e);res.status(503).json({ok:false,error:'Serviço indisponível.'});}});

app.get('/webhook', (req, res) => {
  const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
  if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN && process.env.VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhook', async (req,res)=>{
 const secret=(process.env.APP_SECRET||process.env.META_APP_SECRET||''),signature=req.get('x-hub-signature-256')||'';
 if(!secret)return res.sendStatus(503);
 if(!verifyMetaSignature(req.raw,signature,secret))return res.sendStatus(401);
 let queued=false;
 try{for(const entry of req.body?.entry||[])for(const change of entry.changes||[]){
  const value=change.value||{},company=byPhoneId[value.metadata?.phone_number_id];if(!company)continue;
  for(const msg of value.messages||[]){if(!msg?.id||!msg?.from||!msg?.type)continue;queued=(await db.enqueueMessageJob(company.id,msg.from,msg))||queued;}
 }}catch(e){console.error('[WEBHOOK]',e);return res.sendStatus(503);}
 res.sendStatus(200);if(queued){if(process.env.VERCEL)waitUntil(processQueue());else void processQueue();}
});

async function handoff(company, phone, summary, inboundId) {
  await db.markHandoffInbound(company.id, phone, inboundId, summary);
  if (!company.team_number) {
    console.warn(`[TRANSBORDO] ${company.id}: equipe sem team_number; conversa ${phone} pausada, aviso não enfileirado.`);
    await db.setPaused(company.id, phone, true);
    return;
  }
  const businessName = company.variables?.NOME_EMPRESA || company.id;
  const message = `🔔 *Transbordo* (${businessName})\nCliente: +${phone}\nMotivo: ${summary || 'não informado'}\nLink: https://wa.me/${phone}\n\nPara reativar o bot: #reativar ${phone}`;
  await db.enqueueOutbound(company.id, company.team_number, message, `${inboundId}:handoff`);
  await db.setPaused(company.id, phone, true);
}

async function notifyCustomer(company, phone, message, inboundId, suffix = 'customer') {
  await db.enqueueOutbound(company.id, phone, message, `${inboundId}:${suffix}`);
}

// Palavras de agradecimento (após remoção de acentos). Padrão propositalmente
// restrito: só mensagens de agradecimento recebem a resposta de encerramento.
const THANKS_WORD = /^(obrigad\w*|obg|valeu|agradec\w*|brigad\w*)$/;
export function isThanksMessage(text) {
  if (typeof text !== 'string') return false;
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return normalized.split(/[^a-z0-9]+/).some((word) => THANKS_WORD.test(word));
}

export function buildThanksClosing(variables = {}) {
  const site = typeof variables.SITE === 'string' ? variables.SITE.trim() : '';
  const instagram = typeof variables.INSTAGRAM === 'string' ? variables.INSTAGRAM.trim() : '';
  let text = 'Por nada! Foi um prazer te atender! 😊 Qualquer coisa, estamos por aqui.';
  const links = [];
  if (site) links.push(site);
  if (instagram) links.push(instagram);
  if (links.length) {
    const where = site && instagram ? 'no site e no Instagram' : site ? 'no site' : 'no Instagram';
    text += ` Dá uma olhadinha nos nossos bolos e doces ${where}: ${links.join(' | ')} ✨`;
  }
  return text;
}

async function handle(company, msg) {
  const phone = msg.from;
  const inboundId = msg.id;
  if (inboundId && await db.hasCustomerReplyForInbound(inboundId)) {
    if (await db.hasHandoffForInbound(inboundId)) await db.setPaused(company.id, phone, true);
    return;
  }

  if (phone === company.team_number) {
    const customerPhone = parseReactivationCommand(msg.text?.body);
    if (customerPhone) {
      await db.setPaused(company.id, customerPhone, false);
      await db.clearHistory(company.id, customerPhone);
      await notifyCustomer(company, phone, `✅ Bot reativado para +${customerPhone}.`, inboundId);
    }
    return;
  }

  // A saved response is authoritative: retries finish history, handoff and outbox without calling the AI again.
  let response = inboundId ? await db.getInboundResponse(inboundId) : null;
  if (!response) {
    await db.touchConversation(company.id, phone);
    if (await db.isPaused(company.id, phone)) {
      // Conversa pausada (atendimento com a equipe): não chama a IA, não
      // reativa o bot e não transfere de novo — mas um agradecimento do
      // cliente não fica sem resposta. A resposta sai pela outbox com a
      // mesma chave de idempotência de uma resposta normal, então uma nova
      // tentativa do webhook não a duplica nem re-enfileira nada.
      if (msg.type === 'text' && isThanksMessage(msg.text?.body)) {
        await notifyCustomer(company, phone, buildThanksClosing(company.variables || {}), inboundId);
      }
      return;
    }

    if (msg.type !== 'text' || typeof msg.text?.body !== 'string' || !msg.text.body.trim()) {
      response = await db.saveInboundResponse({
        inbound_message_id: inboundId,
        company_id: company.id,
        phone,
        inbound_text: `[Mensagem não textual: ${msg.type || 'desconhecido'}]`,
        assistant_content: 'Cliente enviou conteúdo não textual; encaminhar para atendimento humano.',
        customer_reply: 'Recebi sua mensagem! 😊 Vou encaminhar para nossa equipe continuar o atendimento.',
        should_handoff: true,
        handoff_summary: `Cliente enviou conteúdo do tipo ${msg.type || 'desconhecido'}`,
      });
    } else {
      const inboundText = msg.text.body.trim();
      let raw;
      try {
        const history = [...await db.getHistory(company.id, phone), { role: 'user', content: inboundText }];
        raw = await askAI(company.system, history);
      } catch (error) {
        console.error('[IA] Erro ao gerar resposta:', error);
        response = await db.saveInboundResponse({
          inbound_message_id: inboundId,
          company_id: company.id,
          phone,
          inbound_text: inboundText,
          assistant_content: FALLBACK_HANDOFF,
          customer_reply: FALLBACK_HANDOFF,
          should_handoff: true,
          handoff_summary: 'Erro técnico na IA',
        });
      }

      if (!response) {
        const parsed = parseReply(raw);
        response = await db.saveInboundResponse({
          inbound_message_id: inboundId,
          company_id: company.id,
          phone,
          inbound_text: inboundText,
          assistant_content: raw,
          customer_reply: parsed.text,
          should_handoff: parsed.handoff,
          handoff_summary: parsed.summary,
        });
      }
    }
  }

  if (!response) throw new Error('Não foi possível persistir a resposta da mensagem recebida.');
  await db.commitInboundResponseHistory(inboundId);
  if (response.should_handoff) await handoff(company, phone, response.handoff_summary, inboundId);
  await notifyCustomer(company, phone, response.customer_reply, inboundId);
}

async function processOutboundQueue() {
  let processed = 0;
  // Claim only when ready to send: a batch reservation can expire while later rows wait behind slow sends.
  for (let index = 0; index < 10; index += 1) {
    const [job] = await db.claimOutbound(1);
    if (!job) break;
    processed += 1;
    try {
      const company = companies[job.company_id];
      if (!company) throw new Error('Empresa não encontrada para mensagem de saída');
      const result = await sendText(company, job.destination, job.body);
      await db.completeOutbound(job.id, job.lease_token, result?.messages?.[0]?.id || null);
    } catch (error) {
      console.error('[OUTBOX] Falha no envio; mensagem será reprocessada:', error);
      await db.failOutbound(job.id, job.attempts, error, job.lease_token);
    }
  }
  return processed;
}

async function processQueue() {
  await ensureInitialized();
  await db.purgeSeen();
  await db.purgeUserSessions();
  await db.purgeMessageJobs();
  await db.purgeOutbound();
  await db.purgeHandoffs();
  await db.purgeInboundResponses();

  let processedInbound = 0;
  // Acquire one lease immediately before handling it, never reserve a batch that waits behind other AI calls.
  for (let index = 0; index < 10; index += 1) {
    const [job] = await db.claimMessageJobs(1);
    if (!job) break;
    processedInbound += 1;
    try {
      const company = companies[job.company_id];
      if (!company) throw new Error('Empresa não encontrada');
      await handle(company, job.payload);
      await db.completeMessageJob(job.id, job.lease_token);
    } catch (error) {
      console.error('[JOB]', error);
      await db.failMessageJob(job.id, job.attempts, error, job.lease_token);
    }
  }

  const processedOutbound = await processOutboundQueue();
  return processedInbound + processedOutbound;
}
app.get('/worker',async(req,res)=>{const secret=process.env.CRON_SECRET||'',p=bearerToken(req),a=Buffer.from(p),b=Buffer.from(secret);if(!secret||a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(401);try{return res.json({ok:true,processed:await processQueue()});}catch(e){console.error(e);return res.sendStatus(500);}});
function isAdmin(req) {
  const expected = process.env.ADMIN_TOKEN || '';
  const provided = req.get('x-admin-token') || '';
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function bearerToken(req) {
  const header = req.get('authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}
async function sessionUser(req) {
  const token = bearerToken(req);
  if (!token || token.length > 200) return null;
  return await db.getSessionUser(crypto.createHash('sha256').update(token).digest('hex')) || null;
}
function loginKeys(ip, email) {
  const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
  return [digest(`ip:${ip}`), digest(`email:${String(email || '').toLowerCase()}`)];
}
async function audit(action, user = null, targetType = null, targetId = null, metadata = {}) {
  try {
    await db.addAuditLog({
      company_id: user?.company_id || null,
      actor_user_id: user?.id || null,
      action, target_type: targetType, target_id: targetId,
      metadata,
    });
  } catch (error) {
    console.error('[AUDITORIA] Falha ao registrar evento:', error.message);
  }
}
app.post('/auth/login', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const keys = loginKeys(ip, email);
  if (await db.isLoginBlocked(keys)) return res.status(429).json({ ok: false, error: 'Muitas tentativas. Aguarde 15 minutos.' });
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!email || email.length > 254 || password.length > 1024) {
    const blocked = await db.recordLoginFailure([keys[0]]);
    if (blocked) return res.status(429).json({ ok: false, error: 'Muitas tentativas. Aguarde 15 minutos.' });
    return res.status(400).json({ ok: false, error: 'Credenciais inválidas.' });
  }
  const user = await db.getUserByEmail(email);
  const salt = user?.password_salt || 'veyrion-login-dummy-salt';
  const candidate = await scrypt(password, salt, 64);
  const expected = user ? Buffer.from(user.password_hash, 'hex') : Buffer.alloc(64);
  if (!user || !user.active || expected.length !== candidate.length || !crypto.timingSafeEqual(expected, candidate)) {
    const blocked = await db.recordLoginFailure(keys);
    if (blocked) return res.status(429).json({ ok: false, error: 'Muitas tentativas. Aguarde 15 minutos.' });
    return res.status(401).json({ ok: false, error: 'E-mail ou senha inválidos.' });
  }
  // Keep the IP-wide counter: a successful login for one account must not reset abuse against other accounts behind the same source.
  await db.clearLoginAttempts([keys[1]]);
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await db.createUserSession(crypto.createHash('sha256').update(token).digest('hex'), user.id, expiresAt);
  await db.updateUserLogin(user.id);
  await audit('auth.login', user, 'user', String(user.id));
  return res.json({ ok: true, token, expires_at: expiresAt, user: { id: user.id, email: user.email, role: user.role, company_id: user.company_id } });
});

app.get('/auth/me', async (req, res) => {
  const user = await sessionUser(req);
  if (!user) return res.sendStatus(401);
  return res.json({ ok: true, user: { id: user.id, email: user.email, role: user.role, company_id: user.company_id } });
});

app.post('/auth/logout', async (req, res) => {
  const token = bearerToken(req);
  const user = await sessionUser(req);
  if (token) await db.deleteUserSession(crypto.createHash('sha256').update(token).digest('hex'));
  if (user) await audit('auth.logout', user, 'user', String(user.id));
  return res.json({ ok: true });
});

app.post('/auth/change-password', async (req, res) => {
  const user = await sessionUser(req);
  if (!user) return res.sendStatus(401);
  const currentPassword = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
  if (!currentPassword || currentPassword.length > 1024) return res.status(400).json({ ok: false, error: 'Senha atual inválida.' });
  const newPassword = typeof req.body?.new_password === 'string' ? req.body.new_password : '';
  if (newPassword.length < 12 || newPassword.length > 1024) {
    return res.status(400).json({ ok: false, error: 'A nova senha deve ter entre 12 e 1024 caracteres.' });
  }
  const stored = await db.getUserByEmail(user.email);
  const candidate = await scrypt(currentPassword, stored.password_salt, 64);
  const expected = Buffer.from(stored.password_hash, 'hex');
  if (expected.length !== candidate.length || !crypto.timingSafeEqual(expected, candidate)) {
    return res.status(401).json({ ok: false, error: 'Senha atual incorreta.' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(newPassword, salt, 64);
  await db.changeUserPassword(user.id, hash.toString('hex'), salt);
  const token = bearerToken(req);
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  await db.revokeOtherUserSessions(user.id, tokenHash);
  await audit('auth.password_changed', user, 'user', String(user.id));
  return res.json({ ok: true, message: 'Senha alterada. Outras sessões foram encerradas.' });
});

app.get('/tenant/audit', async (req, res) => {
  const user = await sessionUser(req);
  if (!user) return res.sendStatus(401);
  if (!user.company_id || !['company_admin', 'operator', 'viewer'].includes(user.role)) return res.sendStatus(403);
  if (user.role !== 'company_admin') return res.sendStatus(403);
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, logs: await db.getCompanyAuditLogs(user.company_id, req.query.limit) });
});

app.get('/admin/audit', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, logs: await db.getAuditLogs(req.query.limit) });
});

app.get('/admin/users', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, users: await db.listUsers() });
});

app.post('/admin/users', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  const { email, password, role, company_id: companyId = null } = req.body || {};
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ ok: false, error: 'E-mail inválido.' });
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 1024) {
    return res.status(400).json({ ok: false, error: 'A senha deve ter entre 12 e 1024 caracteres.' });
  }
  if (!USER_ROLES.has(role)) return res.status(400).json({ ok: false, error: 'Papel de usuário inválido.' });
  await refreshCompanies();
  if (role === 'platform_admin' ? companyId !== null : (typeof companyId !== 'string' || !companies[companyId])) {
    return res.status(400).json({ ok: false, error: 'Vínculo de empresa inválido para este papel.' });
  }
  if (await db.getUserByEmail(email.trim().toLowerCase())) return res.status(409).json({ ok: false, error: 'Este e-mail já está cadastrado.' });
  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scrypt(password, salt, 64);
    const id = await db.createUser({ email: email.trim().toLowerCase(), password_hash: hash.toString('hex'), password_salt: salt, role, company_id: companyId });
    await audit('admin.user_created', null, 'user', String(id), { role, company_id: companyId });
    return res.status(201).json({ ok: true, user: await db.getUserById(id) });
  } catch (error) {
    if (['23505', 'SQLITE_CONSTRAINT_UNIQUE'].includes(error.code)) return res.status(409).json({ ok: false, error: 'Este e-mail já está cadastrado.' });
    console.error('[ADMIN] Falha ao criar usuário:', error);
    return res.status(500).json({ ok: false, error: 'Não foi possível criar o usuário.' });
  }
});

app.get('/tenant/users', async (req, res) => {
  const user = await sessionUser(req);
  if (!user) return res.sendStatus(401);
  if (user.role !== 'company_admin' || !user.company_id) return res.sendStatus(403);
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, users: await db.listCompanyUsers(user.company_id) });
});

app.post('/tenant/users', async (req, res) => {
  const user = await sessionUser(req);
  if (!user) return res.sendStatus(401);
  if (user.role !== 'company_admin' || !user.company_id) return res.sendStatus(403);
  const { email, password, role } = req.body || {};
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ ok: false, error: 'E-mail inválido.' });
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 1024) {
    return res.status(400).json({ ok: false, error: 'A senha deve ter entre 12 e 1024 caracteres.' });
  }
  if (!['operator', 'viewer'].includes(role)) return res.status(400).json({ ok: false, error: 'O administrador da empresa pode criar apenas operadores e visualizadores.' });
  if (await db.getUserByEmail(email.trim().toLowerCase())) return res.status(409).json({ ok: false, error: 'Este e-mail já está cadastrado.' });
  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scrypt(password, salt, 64);
    const id = await db.createUser({ email: email.trim().toLowerCase(), password_hash: hash.toString('hex'), password_salt: salt, role, company_id: user.company_id });
    await audit('tenant.user_created', user, 'user', String(id), { role });
    return res.status(201).json({ ok: true, user: await db.getUserById(id) });
  } catch (error) {
    if (['23505', 'SQLITE_CONSTRAINT_UNIQUE'].includes(error.code)) return res.status(409).json({ ok: false, error: 'Este e-mail já está cadastrado.' });
    console.error('[TENANT] Falha ao criar usuário da empresa:', error);
    return res.status(500).json({ ok: false, error: 'Não foi possível criar o usuário.' });
  }
});

app.post('/tenant/users/:id/disable', async (req, res) => {
  const user = await sessionUser(req);
  if (!user) return res.sendStatus(401);
  if (user.role !== 'company_admin' || !user.company_id) return res.sendStatus(403);
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(id) || id < 1 || id === user.id) return res.sendStatus(400);
  const target = await db.getUserById(id);
  if (!target || target.company_id !== user.company_id || !['operator', 'viewer'].includes(target.role)) return res.sendStatus(404);
  const disabled = await db.disableUser(id) === 1;
  if (disabled) await audit('tenant.user_disabled', user, 'user', String(id));
  return res.json({ ok: true, disabled });
});

app.get('/tenant/overview', async (req, res) => {
  const user = await sessionUser(req);
  if (!user) return res.sendStatus(401);
  if (!user.company_id || !['company_admin', 'operator', 'viewer'].includes(user.role)) return res.sendStatus(403);
  res.set('Cache-Control', 'no-store');
  const limit = Number.parseInt(req.query.limit, 10) || 50;
  return res.json({ ok: true, company_id: user.company_id, ...(await db.getCompanyOverview(user.company_id, limit)) });
});

app.post('/admin/users/:id/disable', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(400);
  const user = await db.getUserById(id);
  if (!user) return res.sendStatus(404);
  if (!user.active) return res.json({ ok: true, already_disabled: true });
  const disabled = await db.disableUser(id);
  if (disabled === 1) await audit('admin.user_disabled', null, 'user', String(id));
  return res.json({ ok: true, disabled: disabled === 1 });
});

app.get('/admin/companies', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  res.set('Cache-Control', 'no-store');
  await refreshCompanies();
  return res.json({ ok: true, companies: Object.values(companies).map(safeCompanyConfig) });
});

app.post('/admin/companies', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  await refreshCompanies();
  const { id, ...config } = req.body || {};
  if (typeof id !== 'string' || companies[id]) return res.status(400).json({ ok: false, error: 'ID inválido ou já cadastrado.' });
  const error = validateCompanyConfig(id, config);
  if (error) return res.status(400).json({ ok: false, error });
  try {
    await db.saveCompany(id, config);
  await refreshCompanies();
    await audit('admin.company_created', null, 'company', id);
    return res.status(201).json({ ok: true, company: safeCompanyConfig(companies[id]) });
  } catch (cause) {
    console.error('[ADMIN] Falha ao cadastrar empresa:', cause);
    return res.status(500).json({ ok: false, error: 'Não foi possível salvar a empresa.' });
  }
});

app.put('/admin/companies/:id', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  const { id } = req.params;
  await refreshCompanies();
  if (!companies[id] || id.startsWith('_')) return res.sendStatus(404);
  const error = validateCompanyConfig(id, req.body);
  if (error) return res.status(400).json({ ok: false, error });
  try {
    await db.saveCompany(id, req.body);
  await refreshCompanies();
    await audit('admin.company_updated', null, 'company', id);
    return res.json({ ok: true, company: safeCompanyConfig(companies[id]) });
  } catch (cause) {
    console.error('[ADMIN] Falha ao atualizar empresa:', cause);
    return res.status(500).json({ ok: false, error: 'Não foi possível atualizar a empresa.' });
  }
});

app.get('/admin/overview', async (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  res.set('Cache-Control', 'no-store');
  const limit = Number.parseInt(req.query.limit, 10) || 50;
  return res.json({ ok: true, ...(await db.getOverview(limit)) });
});

app.post('/admin/resume', async (req, res) => {
  if (!isAdmin(req)) {
    return res.sendStatus(401);
  }
  await refreshCompanies();
  const { company, phone } = req.body || {};
  if (!companies[company] || typeof phone !== 'string' || !/^\d{8,15}$/.test(phone)) {
    return res.sendStatus(400);
  }
  await db.setPaused(company, phone, false);
  await db.clearHistory(company, phone);
  await audit('admin.conversation_resumed', null, 'conversation', `${company}:${phone}`);
  return res.json({ ok: true });
});

app.use((error, _req, res, _next) => {
  console.error('[HTTP] Erro na requisição:', error);
  if (res.headersSent) return;
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  return res.status(status).json({ ok: false, error: status >= 500 ? 'Erro interno do servidor.' : 'Requisição inválida.' });
});

export default app;
if (!process.env.VERCEL) app.listen(process.env.PORT || 3000, () => console.log('Agente no ar'));
