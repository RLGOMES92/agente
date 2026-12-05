import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReply, FALLBACK_HANDOFF, loadCompanies, toGeminiContents, askAI, askGemini } from './agent.js';

test('carrega a configuração da DaPaz', () => {
  const companies = loadCompanies();
  assert.ok(companies.dapaz);
  assert.equal(companies.dapaz.variables.NOME_EMPRESA, 'DaPaz Confeitaria');
});

test('mantém resposta normal sem transbordo', () => {
  assert.deepEqual(parseReply('Olá! Como posso ajudar?'), {
    text: 'Olá! Como posso ajudar?',
    handoff: false,
    summary: ''
  });
});

test('remove as tags e identifica transbordo', () => {
  assert.deepEqual(parseReply('Vou chamar a equipe.\n[TRANSBORDO_HUMANO]\n[RESUMO: pedido personalizado]'), {
    text: 'Vou chamar a equipe.',
    handoff: true,
    summary: 'pedido personalizado'
  });
});

test('bloqueia placeholder antes de enviar ao cliente', () => {
  const result = parseReply('Preço: {{PRECO}}');
  assert.equal(result.handoff, true);
  assert.equal(result.text, FALLBACK_HANDOFF);
});

test('converte histórico para o formato Gemini (assistant vira model)', () => {
  assert.deepEqual(toGeminiContents([
    { role: 'user', content: 'Oi' },
    { role: 'assistant', content: 'Olá!' },
    { role: 'user', content: 'Quanto custa?' },
  ]), [
    { role: 'user', parts: [{ text: 'Oi' }] },
    { role: 'model', parts: [{ text: 'Olá!' }] },
    { role: 'user', parts: [{ text: 'Quanto custa?' }] },
  ]);
});

test('askAI sem nenhuma chave de IA rejeita com erro claro', async () => {
  const savedGemini = process.env.GEMINI_API_KEY;
  const savedAnthropic = process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(() => askAI('sys', [{ role: 'user', content: 'oi' }]), /GEMINI_API_KEY/);
    await assert.rejects(() => askGemini('sys', [{ role: 'user', content: 'oi' }]), /GEMINI_API_KEY/);
  } finally {
    if (savedGemini !== undefined) process.env.GEMINI_API_KEY = savedGemini;
    if (savedAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropic;
  }
});
