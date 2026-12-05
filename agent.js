import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { listCompanies } from './db-supabase.js';

const root = path.dirname(fileURLToPath(import.meta.url));
// Provedor padrão: Google Gemini (nível gratuito). O modelo pode ser
// trocado via MODEL; gemini-3.5-flash-lite é elegível ao nível gratuito
// (gemini-2.5-flash foi desativado pela Google em 01/12/2026).
const MODEL = process.env.MODEL || 'gemini-3.5-flash-lite';

function fill(tpl, vars, id) {
  const s = tpl.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in vars ? String(vars[k]).trim() : m));
  const left = s.match(/\{\{[A-Z_]+\}\}/g);
  if (left) throw new Error(`Empresa "${id}": variáveis faltando: ${[...new Set(left)].join(', ')}`);
  return s;
}

export function loadCompanies() {
  const tpl = fs.readFileSync(path.join(root, 'prompt.template.txt'), 'utf8');
  const dir = path.join(root, 'companies');
  const out = {};
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    const c = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    c.id = f.replace('.json', '');
    c.system = fill(tpl, c.variables || {}, c.id);
    out[c.id] = c;
  }
  if (!Object.keys(out).length) throw new Error('Nenhuma empresa configurada em companies/*.json');
  return out;
}

// Converte o histórico interno ({ role: 'user'|'assistant', content })
// para o formato da API Gemini (roles 'user'/'model').
export function toGeminiContents(history) {
  return history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
}

export async function askGemini(system, history) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY não configurada. Crie uma chave gratuita no Google AI Studio (aistudio.google.com) e preencha o arquivo .env.');
  }
  const client = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  const model = client.getGenerativeModel({
    model: MODEL,
    systemInstruction: system,
    generationConfig: { maxOutputTokens: 600 },
  });
  const res = await model.generateContent({ contents: toGeminiContents(history) });
  return res.response.text();
}

export async function askClaude(system, history) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY não configurada. Preencha o arquivo .env.');
  }
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const res = await client.messages.create({
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    max_tokens: 600,
    system,
    messages: history,
  });
  return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

// Ponto único de chamada da IA: usa o Gemini (gratuito) quando houver
// GEMINI_API_KEY; sem ela, volta para a Anthropic se houver crédito/chave.
// Com a chave do Gemini, a ANTHROPIC_API_KEY não é mais necessária.
export async function askAI(system, history) {
  if (process.env.GEMINI_API_KEY) return askGemini(system, history);
  if (process.env.ANTHROPIC_API_KEY) return askClaude(system, history);
  throw new Error('Nenhuma chave de IA configurada. Configure GEMINI_API_KEY (gratuita, Google AI Studio) ou ANTHROPIC_API_KEY.');
}

export const FALLBACK_HANDOFF =
  'Vou conectar você com um de nossos especialistas para prosseguir. Só um instante! 😊';

export function parseReply(raw) {
  let handoff = /\[TRANSBORDO_HUMANO\]/.test(raw);
  const m = raw.match(/\[RESUMO:\s*([\s\S]*?)\]/);
  let summary = m ? m[1].trim() : '';
  let text = raw
    .replace(/\[TRANSBORDO_HUMANO\]/g, '')
    .replace(/\[RESUMO:[\s\S]*?\]/g, '')
    .trim();
  if (/\{\{|\[PREENCHER/.test(text)) {
    handoff = true;
    summary = summary || 'Resposta bloqueada: continha placeholder não preenchido';
    text = FALLBACK_HANDOFF;
  }
  if (handoff && !text) text = FALLBACK_HANDOFF;
  return { text, handoff, summary };
}


export async function loadCompaniesFromDatabase() {
  const tpl = fs.readFileSync(path.join(root, 'prompt.template.txt'), 'utf8');
  const rows = await listCompanies();
  const out = {};
  for (const row of rows) {
    const company = {
      id: row.id,
      phone_number_id: row.phone_number_id || '',
      token_env: row.token_env,
      team_number: row.team_number || '',
      variables: row.variables || {},
      active: row.active !== false,
    };
    company.system = fill(tpl, company.variables, company.id);
    out[company.id] = company;
  }
  return out;
}
