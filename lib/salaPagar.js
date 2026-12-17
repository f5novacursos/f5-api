// F5 Sala — cobrança pelo Mercado Pago (mesmo molde do F5 Caixa): Pix, Checkout Pro (cartão/boleto) e o webhook que soma dias no vencimento.
// Não é cobrança automática: a cada período a escola paga (Pix/cartão) e o vencimento anda 30 (mensal) ou 365 (anual) dias.
// Segredo SÓ por variável de ambiente (Coolify): SALA_MERCADOPAGO_ACCESS_TOKEN (cai no MERCADOPAGO_ACCESS_TOKEN da escola se não existir). Nunca escrever token em arquivo.
const crypto = require('crypto');
const db = require('../db');
const L = require('./salaLicenca');

const MP = process.env.MP_API_URL || 'https://api.mercadopago.com'; // MP_API_URL só existe para testes locais
const API_PUBLICA = process.env.SALA_PUBLIC_URL || 'https://api.f5novacursos.com.br';
const SITE = process.env.SALA_SITE_URL || 'https://f5sala.com.br';

// Token próprio da aplicação F5-Sala (SALA_MERCADOPAGO_ACCESS_TOKEN). Enquanto não existir, usa o da escola (MERCADOPAGO_ACCESS_TOKEN).
// Um pagamento só pode ser consultado pelo token que o criou: por isso a CONSULTA tenta o token do Sala e, se o Mercado Pago
// disser que não conhece o pagamento, tenta o antigo (pagamentos criados antes da troca continuam sendo aplicados).
function tokens() {
  const lista = [process.env.SALA_MERCADOPAGO_ACCESS_TOKEN, process.env.MERCADOPAGO_ACCESS_TOKEN].filter(Boolean);
  if (!lista.length) { const e = new Error('Pagamento ainda não disponível (token do Mercado Pago não configurado).'); e.status = 503; throw e; }
  return [...new Set(lista)];
}
async function mp(caminho, opcoes = {}, soConsulta = false) {
  const lista = soConsulta ? tokens() : [tokens()[0]]; // criar cobrança: sempre com o primeiro (o do Sala, quando existe)
  let ultimo;
  for (const t of lista) {
    const r = await fetch(MP + caminho, { ...opcoes, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t, ...(opcoes.headers || {}) } });
    const d = await r.json().catch(() => ({}));
    if (r.ok) return d;
    const e = new Error(d.message || ('Mercado Pago respondeu ' + r.status)); e.status = 502; e.detalhe = d; ultimo = e;
    if (![401, 403, 404].includes(r.status)) break; // só tenta o outro token quando o MP não reconhece o pagamento neste
  }
  throw ultimo;
}

// valor do ciclo para ESTA licença (preço de lançamento, ou o preço travado de quem já assinou na promoção); `em` = momento da cobrança
const valorDoCiclo = async (ciclo, lic = null, em = new Date()) => L.valorDaLicenca(lic, await L.precos(em), ciclo, em);
const descricao = (lic, ciclo) => `F5 Sala — ${lic.escola || 'licença'} (${lic.sala}) — ${ciclo === 'anual' ? '12 meses' : '1 mês'}`;
const referencia = (lic, ciclo) => JSON.stringify({ sala: 1, licenca_id: lic.id, ciclo });

async function criarPix(lic, cliente, ciclo) {
  const valor = await valorDoCiclo(ciclo, lic);
  const d = await mp('/v1/payments', {
    method: 'POST', headers: { 'X-Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({
      transaction_amount: valor, description: descricao({ ...lic, escola: cliente.escola }, ciclo), payment_method_id: 'pix',
      payer: { email: cliente.email }, external_reference: referencia(lic, ciclo),
      notification_url: `${API_PUBLICA}/api/sala/pagar/webhook`,
    }),
  });
  const t = (d.point_of_interaction && d.point_of_interaction.transaction_data) || {};
  return { payment_id: String(d.id), valor, copia_cola: t.qr_code || '', qr_base64: t.qr_code_base64 || '', ticket_url: t.ticket_url || '' };
}

async function criarCheckout(lic, cliente, ciclo) {
  const valor = await valorDoCiclo(ciclo, lic);
  const d = await mp('/checkout/preferences', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ title: descricao({ ...lic, escola: cliente.escola }, ciclo), quantity: 1, unit_price: valor, currency_id: 'BRL' }],
      payer: { email: cliente.email }, external_reference: referencia(lic, ciclo),
      notification_url: `${API_PUBLICA}/api/sala/pagar/webhook`,
      back_urls: { success: `${SITE}/obrigado.html`, failure: `${SITE}/#preco`, pending: `${SITE}/obrigado.html?pendente=1` },
      auto_return: 'approved',
    }),
  });
  return { url: d.init_point, valor };
}

const buscarPagamento = (id) => mp('/v1/payments/' + encodeURIComponent(id), {}, true);

// Soma dias à licença e guarda o pagamento (uma vez só por pagamento: idempotente)
async function registrarPagamento({ licencaId, valor, ciclo, metodo, origem = 'mp', obs = null, mpId = null, quando = new Date() }) {
  const { rows } = await db.query(`SELECT l.*, c.escola, c.email, c.telefone, c.responsavel FROM sala_licencas l JOIN sala_clientes c ON c.id = l.cliente_id WHERE l.id = $1`, [licencaId]);
  if (!rows.length) return { ok: false, erro: 'licenca_inexistente' };
  const lic = rows[0];
  if (mpId) { const ja = await db.query('SELECT id FROM sala_pagamentos WHERE mp_payment_id = $1', [mpId]); if (ja.rows.length) return { ok: true, repetido: true }; } // mesmo pagamento nunca soma duas vezes
  const ins = await db.query(
    `INSERT INTO sala_pagamentos (licenca_id, mp_payment_id, valor, ciclo, metodo, origem, obs) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (mp_payment_id) DO NOTHING RETURNING id`, [licencaId, mpId, valor, ciclo, metodo || null, origem, obs]);
  if (!ins.rows.length) return { ok: true, repetido: true };
  const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
  const atual = lic.proximo_vencimento ? new Date(L.diaISO(lic.proximo_vencimento) + 'T00:00:00') : null;
  const base = atual && atual > hoje && lic.plano !== 'demo' ? atual : hoje;
  const novo = L.somarDias(base, ciclo === 'anual' ? 365 : 30);
  const nova = L.diaISO(novo);
  await db.query(
    `UPDATE sala_licencas SET plano = CASE WHEN vitalicia THEN plano ELSE 'sala' END, ciclo = $1, valor = $2, proximo_vencimento = $3, demo_ate = NULL,
            limite_alunos = $4, status = CASE WHEN status = 'suspenso' THEN status ELSE 'ativo' END WHERE id = $5`,
    [ciclo, valor, nova, Math.max(lic.limite_alunos || 0, L.LIMITE_PADRAO), licencaId]);
  await db.query(`UPDATE sala_pagamentos SET novo_vencimento = $1 WHERE id = $2`, [nova, ins.rows[0].id]);
  // primeira assinatura durante o preço de lançamento: trava esse preço por 12 meses (só uma vez por licença; vitalícia não)
  if (!lic.vitalicia && !lic.preco_travado_ate) {
    const p = await L.precos(quando);
    if (p.promocao) {
      await db.query(`UPDATE sala_licencas SET preco_travado_mensal = $1, preco_travado_anual = $2, preco_travado_ate = $3 WHERE id = $4 AND preco_travado_ate IS NULL`,
        [p.promocao.mensal, p.promocao.anual, L.diaISO(L.somarDias(quando, L.TRAVA_DIAS)), licencaId]);
    }
  }
  require('./salaEmails').aposPagamento(lic, nova).catch((e) => console.error('[sala] e-mail de entrega:', e.message));
  return { ok: true, novo_vencimento: nova };
}

// Aplica um pagamento do Mercado Pago (já consultado na API do MP — nunca confiamos no corpo do webhook)
async function aplicarPagamentoMP(pag) {
  if (!pag || pag.status !== 'approved' || !pag.external_reference) return { ok: false, motivo: 'nao_aprovado' };
  let ext; try { ext = JSON.parse(pag.external_reference); } catch { return { ok: false, motivo: 'referencia_invalida' }; }
  if (!ext || !ext.sala || !ext.licenca_id) return { ok: false, motivo: 'outro_sistema' };
  const ciclo = ext.ciclo === 'anual' ? 'anual' : 'mensal';
  const quando = pag.date_created && !isNaN(new Date(pag.date_created)) ? new Date(pag.date_created) : new Date(); // vale o preço de quando a cobrança foi criada
  const licRow = (await db.query('SELECT * FROM sala_licencas WHERE id = $1', [Number(ext.licenca_id)])).rows[0];
  if (!licRow) return { ok: false, motivo: 'licenca_inexistente' };
  const esperado = await valorDoCiclo(ciclo, licRow, quando);
  if (Number(pag.transaction_amount || 0) + 0.01 < esperado) { console.warn(`[sala] pagamento ${pag.id} abaixo do preço (${pag.transaction_amount} < ${esperado}) — NÃO aplicado`); return { ok: false, motivo: 'valor_menor' }; }
  return registrarPagamento({ licencaId: Number(ext.licenca_id), valor: Number(pag.transaction_amount), ciclo, metodo: pag.payment_type_id || pag.payment_method_id || null, origem: 'mp', mpId: String(pag.id), quando });
}

module.exports = { criarPix, criarCheckout, buscarPagamento, registrarPagamento, aplicarPagamentoMP, valorDoCiclo };
