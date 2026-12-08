/* ═══════════════════════════════════════════════════════════════
   PROPOSTAS COMERCIAIS — Fase 6 do admin novo
   ─────────────────────────────────────────────────────────────
   Tabela cliente_propostas (só ACRESCENTA): cada proposta tem número
   NNN/ano automático (sem repetir: trava + UNIQUE(ano,numero)), conteúdo
   estruturado em JSON (escopo, fases, itens, pagamento, prazos, condições)
   e situação rascunho → enviada → aceita | recusada.
   Pode ser de um cliente (cliente_id) ou de um prospect (só nome/contato).
   Aceitar = cria a solução e as parcelas do cliente (e a solução mensal,
   se houver), UMA vez só, numa transação. Prospect aceito vira cliente.
   Nada é apagado: recusar/voltar só muda a situação.
   Todas as rotas exigem login de admin.
═══════════════════════════════════════════════════════════════ */
const express   = require('express');
const router    = express.Router();
const db        = require('../db');
const adminAuth = require('../middleware/adminAuth');

db.query(`
  CREATE TABLE IF NOT EXISTS cliente_propostas (
    id                SERIAL PRIMARY KEY,
    cliente_id        INTEGER,
    prospect_nome     VARCHAR(200)  DEFAULT '',
    prospect_whatsapp VARCHAR(30)   DEFAULT '',
    numero            INTEGER       NOT NULL,
    ano               INTEGER       NOT NULL,
    titulo            VARCHAR(200)  NOT NULL,
    tipo              VARCHAR(40)   DEFAULT 'sistema',
    conteudo          JSONB         NOT NULL DEFAULT '{}'::jsonb,
    total             NUMERIC(10,2) DEFAULT 0,
    mensal            NUMERIC(10,2) DEFAULT 0,
    validade_dias     INTEGER       DEFAULT 15,
    data_proposta     DATE          DEFAULT CURRENT_DATE,
    situacao          VARCHAR(20)   DEFAULT 'rascunho',
    enviada_em        DATE,
    respondida_em     DATE,
    solucao_id        INTEGER,
    solucao_mensal_id INTEGER,
    origem_id         INTEGER,
    obs               TEXT          DEFAULT '',
    criado_em         TIMESTAMP     DEFAULT NOW(),
    atualizado_em     TIMESTAMP     DEFAULT NOW(),
    UNIQUE (ano, numero)
  );
  CREATE INDEX IF NOT EXISTS idx_cli_prop_cliente ON cliente_propostas(cliente_id);
`).catch(err => console.error('[propostas] migration erro:', err.message));

/* A numeração continua das propostas feitas fora do sistema (a última foi 018/2026). */
const NUMERO_INICIAL = { 2026: 19 };
const TIPOS = ['site','landing','sistema','loja','manutencao','suporte','plataforma','hospedagem','automacao','outro'];
const SITUACOES = ['rascunho','enviada','aceita','recusada'];
const num  = v => { const n = Number(String(v ?? '').replace(',', '.')); return isFinite(n) ? Math.round(n * 100) / 100 : 0; };
const data = v => (v && /^\d{4}-\d{2}-\d{2}/.test(String(v))) ? String(v).slice(0,10) : null;
const txt  = (v, max) => String(v ?? '').trim().slice(0, max);
const hoje = () => { const d = new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
const rotulo = p => String(p.numero).padStart(3,'0') + '/' + p.ano;

/* Conteúdo: só os campos conhecidos, com tamanho limitado */
function lerConteudo(c) {
  c = c && typeof c === 'object' ? c : {};
  const linhas = (arr, campos, max) => (Array.isArray(arr) ? arr : []).slice(0, max).map(x => {
    const o = {}; campos.forEach(([k, t]) => { o[k] = t === 'n' ? num(x && x[k]) : txt(x && x[k], t); }); return o; });
  const itens = linhas(c.itens, [['t',200],['d',500],['v','n'],['k',10]], 40)
    .map(i => ({ ...i, k: ['item','brinde','desconto'].includes(i.k) ? i.k : 'item', v: Math.abs(i.v) }))
    .filter(i => i.t);
  return {
    para: txt(c.para, 300), cidade: txt(c.cidade, 80) || 'João Pessoa',
    secao1: txt(c.secao1, 120), intro: txt(c.intro, 4000), fases: txt(c.fases, 6000), nota: txt(c.nota, 1000),
    itens, incluso_valor: txt(c.incluso_valor, 1500),
    mensal_desc: txt(c.mensal_desc, 200), mensal_texto: txt(c.mensal_texto, 1500),
    pagamento: linhas(c.pagamento, [['q',150],['e',300],['v','n']], 24).filter(p => p.q || p.v),
    pagamento_texto: txt(c.pagamento_texto, 1500),
    prazos: txt(c.prazos, 4000), incluso: txt(c.incluso, 4000), contratante: txt(c.contratante, 4000),
    observacoes: txt(c.observacoes, 4000), assinatura: txt(c.assinatura, 200),
  };
}
const totalItens = itens => Math.round(itens.reduce((s, i) => s + (i.k === 'item' ? i.v : i.k === 'desconto' ? -i.v : 0), 0) * 100) / 100;

function lerProposta(b) {
  const conteudo = lerConteudo(b.conteudo);
  return {
    titulo: txt(b.titulo, 200), tipo: TIPOS.includes(b.tipo) ? b.tipo : 'sistema', conteudo,
    total: totalItens(conteudo.itens), mensal: Math.max(0, num(b.mensal)),
    validade_dias: Math.min(365, Math.max(1, parseInt(b.validade_dias, 10) || 15)),
    data_proposta: data(b.data_proposta) || hoje(), obs: txt(b.obs, 2000),
  };
}

const SELECT = `SELECT p.*, cw.nome AS cliente_nome, cw.whatsapp AS cliente_whatsapp
  FROM cliente_propostas p LEFT JOIN clientes_web cw ON cw.id = p.cliente_id`;

/* Próximo número do ano, dentro de uma transação com trava (não repete) */
async function proximoNumero(q, ano) {
  await q.query('SELECT pg_advisory_xact_lock(6062026)');
  const { rows } = await q.query('SELECT COALESCE(MAX(numero),0) AS m FROM cliente_propostas WHERE ano=$1', [ano]);
  return Math.max(Number(rows[0].m) + 1, NUMERO_INICIAL[ano] || 1);
}

async function inserir(p, dono) {
  const q = await db.connect();
  try {
    await q.query('BEGIN');
    const ano = Number(p.data_proposta.slice(0, 4));
    const numero = await proximoNumero(q, ano);
    const { rows } = await q.query(
      `INSERT INTO cliente_propostas (cliente_id,prospect_nome,prospect_whatsapp,numero,ano,titulo,tipo,conteudo,total,mensal,validade_dias,data_proposta,obs,origem_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [dono.cliente_id, dono.prospect_nome, dono.prospect_whatsapp, numero, ano, p.titulo, p.tipo, JSON.stringify(p.conteudo),
       p.total, p.mensal, p.validade_dias, p.data_proposta, p.obs, dono.origem_id || null]);
    await q.query('COMMIT');
    return rows[0].id;
  } catch (err) { try { await q.query('ROLLBACK'); } catch (e) {} throw err; }
  finally { q.release(); }
}
async function buscar(id) { const { rows } = await db.query(SELECT + ' WHERE p.id=$1', [Number(id)]); return rows[0] || null; }

/* Dono da proposta: cliente cadastrado OU prospect (nome obrigatório) */
async function lerDono(b) {
  if (b.cliente_id) {
    const { rows } = await db.query('SELECT id FROM clientes_web WHERE id=$1', [Number(b.cliente_id)]);
    if (!rows.length) return { erro: 'Cliente não encontrado.' };
    return { cliente_id: rows[0].id, prospect_nome: '', prospect_whatsapp: '' };
  }
  const nome = txt(b.prospect_nome, 200);
  if (!nome) return { erro: 'Escolha o cliente ou escreva o nome de quem vai receber a proposta.' };
  return { cliente_id: null, prospect_nome: nome, prospect_whatsapp: txt(b.prospect_whatsapp, 30) };
}

/* GET /api/propostas[?cliente_id=] */
router.get('/propostas', adminAuth, async (req, res) => {
  try {
    const cid = Number(req.query.cliente_id);
    const { rows } = cid
      ? await db.query(SELECT + ' WHERE p.cliente_id=$1 ORDER BY p.ano DESC, p.numero DESC', [cid])
      : await db.query(SELECT + ' ORDER BY p.ano DESC, p.numero DESC');
    res.json(rows);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.get('/propostas/:id', adminAuth, async (req, res) => {
  try { const p = await buscar(req.params.id); if (!p) return res.status(404).json({ erro: 'Proposta não encontrada.' }); res.json(p); }
  catch (err) { res.status(500).json({ erro: err.message }); }
});

/* POST /api/propostas → nova, já com número */
router.post('/propostas', adminAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const dono = await lerDono(b);
    if (dono.erro) return res.status(400).json({ erro: dono.erro });
    const p = lerProposta(b);
    if (!p.titulo) return res.status(400).json({ erro: 'Escreva o assunto da proposta.' });
    const id = await inserir(p, dono);
    res.status(201).json(await buscar(id));
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* PUT /api/propostas/:id → editar (aceita não muda mais: já virou solução) */
router.put('/propostas/:id', adminAuth, async (req, res) => {
  try {
    const atual = await buscar(req.params.id);
    if (!atual) return res.status(404).json({ erro: 'Proposta não encontrada.' });
    if (atual.situacao === 'aceita') return res.status(409).json({ erro: 'Proposta aceita não muda mais (já virou solução do cliente). Duplique para fazer outra.' });
    const b = req.body || {};
    const p = lerProposta(b);
    if (!p.titulo) return res.status(400).json({ erro: 'Escreva o assunto da proposta.' });
    let dono = { cliente_id: atual.cliente_id, prospect_nome: atual.prospect_nome, prospect_whatsapp: atual.prospect_whatsapp };
    if (b.cliente_id !== undefined || b.prospect_nome !== undefined) {
      dono = await lerDono(b);
      if (dono.erro) return res.status(400).json({ erro: dono.erro });
    }
    await db.query(
      `UPDATE cliente_propostas SET cliente_id=$1, prospect_nome=$2, prospect_whatsapp=$3, titulo=$4, tipo=$5, conteudo=$6,
         total=$7, mensal=$8, validade_dias=$9, data_proposta=$10, obs=$11, atualizado_em=NOW() WHERE id=$12`,
      [dono.cliente_id, dono.prospect_nome, dono.prospect_whatsapp, p.titulo, p.tipo, JSON.stringify(p.conteudo),
       p.total, p.mensal, p.validade_dias, p.data_proposta, p.obs, atual.id]);
    res.json(await buscar(atual.id));
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* POST /api/propostas/:id/duplicar → cópia em rascunho, número novo, data de hoje.
   Corpo opcional: cliente_id ou prospect_nome para mandar a cópia a outra pessoa. */
router.post('/propostas/:id/duplicar', adminAuth, async (req, res) => {
  try {
    const orig = await buscar(req.params.id);
    if (!orig) return res.status(404).json({ erro: 'Proposta não encontrada.' });
    const b = req.body || {};
    let dono = { cliente_id: orig.cliente_id, prospect_nome: orig.prospect_nome, prospect_whatsapp: orig.prospect_whatsapp };
    if (b.cliente_id || b.prospect_nome) { dono = await lerDono(b); if (dono.erro) return res.status(400).json({ erro: dono.erro }); }
    dono.origem_id = orig.id;
    const p = lerProposta({ ...orig, data_proposta: hoje(), obs: 'Cópia da proposta ' + rotulo(orig) });
    const id = await inserir(p, dono);
    res.status(201).json(await buscar(id));
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* POST /api/propostas/:id/situacao { situacao: rascunho|enviada|recusada } (aceitar tem rota própria) */
router.post('/propostas/:id/situacao', adminAuth, async (req, res) => {
  try {
    const s = String((req.body || {}).situacao || '');
    if (!['rascunho','enviada','recusada'].includes(s)) return res.status(400).json({ erro: 'Situação inválida.' });
    const atual = await buscar(req.params.id);
    if (!atual) return res.status(404).json({ erro: 'Proposta não encontrada.' });
    if (atual.situacao === 'aceita') return res.status(409).json({ erro: 'Proposta aceita não volta atrás (já virou solução do cliente).' });
    await db.query(
      `UPDATE cliente_propostas SET situacao=$1::varchar,
         enviada_em = CASE WHEN $1::varchar='enviada' THEN COALESCE(enviada_em, CURRENT_DATE) ELSE enviada_em END,
         respondida_em = CASE WHEN $1::varchar='recusada' THEN CURRENT_DATE ELSE NULL END, atualizado_em=NOW() WHERE id=$2`, [s, atual.id]);
    res.json(await buscar(atual.id));
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* POST /api/propostas/:id/aceitar
   { parcelas:[{descricao,valor,vencimento}], titulo_solucao, tipo, mensal_inicio, cliente:{nome,whatsapp} }
   Cria (uma vez só): cliente (se era prospect) + solução + cobranças pendentes + solução mensal. */
router.post('/propostas/:id/aceitar', adminAuth, async (req, res) => {
  let q;
  try {
    const b = req.body || {};
    q = await db.connect();
    await q.query('BEGIN');
    const { rows } = await q.query('SELECT * FROM cliente_propostas WHERE id=$1 FOR UPDATE', [Number(req.params.id)]);
    if (!rows.length) { await q.query('ROLLBACK'); return res.status(404).json({ erro: 'Proposta não encontrada.' }); }
    const p = rows[0];
    if (p.situacao === 'aceita' || p.solucao_id || p.solucao_mensal_id) { await q.query('ROLLBACK'); return res.status(409).json({ erro: 'Esta proposta já foi aceita e já virou solução do cliente.' }); }
    const total = num(p.total), mensal = num(p.mensal), dia = hoje();
    const parcelas = (Array.isArray(b.parcelas) ? b.parcelas : []).slice(0, 48)
      .map(x => ({ descricao: txt(x && x.descricao, 180), valor: num(x && x.valor), vencimento: data(x && x.vencimento) }))
      .filter(x => x.valor > 0);
    const soma = Math.round(parcelas.reduce((s, x) => s + x.valor, 0) * 100) / 100;
    if (total > 0 && Math.abs(soma - total) > 0.01) { await q.query('ROLLBACK'); return res.status(400).json({ erro: `A soma das parcelas (${soma.toFixed(2)}) não bate com o total da proposta (${total.toFixed(2)}).` }); }
    if (parcelas.some(x => !x.descricao)) { await q.query('ROLLBACK'); return res.status(400).json({ erro: 'Toda parcela precisa de descrição.' }); }
    const etiqueta = 'Proposta ' + rotulo(p);

    let clienteId = p.cliente_id;
    if (!clienteId) {
      const nome = txt(b.cliente && b.cliente.nome, 200) || p.prospect_nome;
      if (!nome) { await q.query('ROLLBACK'); return res.status(400).json({ erro: 'Informe o nome do novo cliente.' }); }
      const { rows: c } = await q.query(
        `INSERT INTO clientes_web (nome, whatsapp, setup_valor, mensalidade, data_inicio, status_pgto, status, obs)
         VALUES ($1,$2,$3,$4,$5,'pendente','ativo',$6) RETURNING id`,
        [nome, txt((b.cliente && b.cliente.whatsapp) || p.prospect_whatsapp, 20), total, mensal, dia, 'Cliente criado ao aceitar a ' + etiqueta + '.']);
      clienteId = c[0].id;
    }
    const tipo = TIPOS.includes(b.tipo) ? b.tipo : (p.tipo || 'sistema');
    const titulo = txt(b.titulo_solucao, 200) || p.titulo;
    let solId = null, solMensalId = null;
    if (total > 0) {
      const { rows: s } = await q.query(
        `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,data_inicio,situacao,obs)
         VALUES ($1,$2,$3,$4,$5,$6,'ativa',$7) RETURNING id`,
        [clienteId, tipo, titulo, total, parcelas.length > 1 ? 'parcelado' : 'avista', dia, 'Veio da ' + etiqueta]);
      solId = s[0].id;
      for (const x of parcelas) {
        await q.query(`INSERT INTO cliente_cobrancas (cliente_id,solucao_id,descricao,valor,vencimento,obs) VALUES ($1,$2,$3,$4,$5,$6)`,
          [clienteId, solId, x.descricao, x.valor, x.vencimento, etiqueta]);
      }
    }
    if (mensal > 0) {
      const desc = txt(b.titulo_mensal, 200) || (p.conteudo && p.conteudo.mensal_desc) || ('Mensalidade ' + titulo);
      const { rows: s } = await q.query(
        `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,mensalidade,data_inicio,situacao,obs)
         VALUES ($1,$2,$3,0,'mensal',$4,$5,'ativa',$6) RETURNING id`,
        [clienteId, tipo === 'automacao' ? 'automacao' : 'manutencao', String(desc).slice(0, 200), mensal, data(b.mensal_inicio) || dia, 'Veio da ' + etiqueta]);
      solMensalId = s[0].id;
    }
    if (!solId && !solMensalId) { await q.query('ROLLBACK'); return res.status(400).json({ erro: 'A proposta está sem valor: coloque os itens antes de aceitar.' }); }
    await q.query(
      `UPDATE cliente_propostas SET situacao='aceita', respondida_em=CURRENT_DATE, enviada_em=COALESCE(enviada_em, CURRENT_DATE),
         cliente_id=$1, solucao_id=$2, solucao_mensal_id=$3, atualizado_em=NOW() WHERE id=$4`, [clienteId, solId, solMensalId, p.id]);
    await q.query('COMMIT');
    res.json({ proposta: await buscar(p.id), cliente_id: clienteId, solucao_id: solId, solucao_mensal_id: solMensalId, cobrancas: parcelas.length });
  } catch (err) {
    try { if (q) await q.query('ROLLBACK'); } catch (e) {}
    res.status(500).json({ erro: err.message });
  } finally { if (q) q.release(); }
});

module.exports = router;
