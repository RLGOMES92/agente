const GRAPH_VERSION = process.env.WHATSAPP_API_VERSION || 'v26.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

export async function sendText(company, to, body) {
  if (typeof company.token_env !== 'string' || !/^WA_TOKEN_[A-Z0-9_]{1,56}$/.test(company.token_env)) {
    throw new Error(`Nome de variável de token inválido para a empresa ${company.id}`);
  }
  // O token da DaPaz está cadastrado na Vercel como WHATSAPP_TOKEN;
  // aceitá-lo como alternativa ao nome WA_TOKEN_DAPAZ usado no cadastro
  // da empresa evita reemitir o segredo só para renomeá-lo.
  const token = process.env[company.token_env]
    || (company.token_env === 'WA_TOKEN_DAPAZ' ? process.env.WHATSAPP_TOKEN : undefined);
  if (!token) throw new Error(`Token ausente: defina ${company.token_env} no .env`);
  if (typeof company.phone_number_id !== 'string' || !/^\d{8,30}$/.test(company.phone_number_id)) {
    throw new Error(`Phone Number ID inválido para a empresa ${company.id}`);
  }

  const res = await fetch(`${GRAPH}/${company.phone_number_id}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body }
    }),
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = payload.error?.message || JSON.stringify(payload);
    throw new Error(`WhatsApp API (${res.status}): ${detail}`);
  }
  return payload;
}
