const express = require('express');
const router  = express.Router();
const db      = require('../db');
const lixeira = require('../lib/lixeira');

/* ── Auto-migration ──────────────────────────────────────── */
db.query(`
  CREATE TABLE IF NOT EXISTS financeiro (
    id          SERIAL PRIMARY KEY,
    tipo        VARCHAR(10)   NOT NULL CHECK (tipo IN ('receita','despesa')),
    categoria   VARCHAR(100)  NOT NULL DEFAULT '',
    cliente     VARCHAR(200)  NOT NULL DEFAULT '',
    descricao   VARCHAR(300)  NOT NULL DEFAULT '',
    valor       NUMERIC(10,2) NOT NULL DEFAULT 0,
    data        DATE          NOT NULL DEFAULT CURRENT_DATE,
    status      VARCHAR(20)   NOT NULL DEFAULT 'pago' CHECK (status IN ('pago','pendente')),
    obs         TEXT          DEFAULT '',
    criado_em   TIMESTAMP     DEFAULT NOW()
  )
`).catch(err => console.error('[financeiro] create erro:', err.message));

db.query(`ALTER TABLE financeiro ADD COLUMN IF NOT EXISTS cliente VARCHAR(200) NOT NULL DEFAULT ''`)
  .catch(() => {});
db.query(`ALTER TABLE financeiro ADD COLUMN IF NOT EXISTS recibo_url VARCHAR(600) DEFAULT ''`)
  .catch(() => {});
/* Despesas recorrentes — templates mensais */
db.query(`ALTER TABLE financeiro ADD COLUMN IF NOT EXISTS recorrente BOOLEAN DEFAULT false`)
  .catch(() => {});
/* Tabela separada para templates recorrentes */
db.query(`
  CREATE TABLE IF NOT EXISTS financeiro_recorrente (
    id          SERIAL PRIMARY KEY,
    categoria   VARCHAR(100) NOT NULL DEFAULT '',
    descricao   VARCHAR(300) NOT NULL DEFAULT '',
    valor       NUMERIC(10,2) NOT NULL DEFAULT 0,
    dia_venc    INTEGER DEFAULT 10,
    ativo       BOOLEAN DEFAULT true,
    criado_em   TIMESTAMP DEFAULT NOW()
  )
`).catch(() => {});

/* ── GET /api/financeiro ─────────────────────────────────── */
router.get('/', async (req, res) => {
  try {
    const { tipo, mes, ano } = req.query;
    const params = [];
    const where  = ['(recorrente IS NULL OR recorrente = false)'];
    if (tipo) { params.push(tipo); where.push(`tipo = $${params.length}`); }
    if (mes)  {
      params.push(mes + '-01');
      where.push(`DATE_TRUNC('month', data) = DATE_TRUNC('month', $${params.length}::date)`);
    }
    if (ano)  { params.push(ano); where.push(`EXTRACT(YEAR FROM data) = $${params.length}`); }
    const sql = `SELECT * FROM financeiro WHERE ${where.join(' AND ')} ORDER BY data DESC, id DESC`;
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── GET /api/financeiro/recorrentes — lista templates ─────── */
router.get('/recorrentes', async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM financeiro_recorrente WHERE ativo=true ORDER BY id ASC'
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── POST /api/financeiro/recorrentes — cria template ──────── */
router.post('/recorrentes', async (req, res) => {
  try {
    const { categoria='', descricao='', valor, dia_venc=10 } = req.body;
    if (!valor) return res.status(400).json({ erro: 'valor obrigatório' });
    const { rows } = await db.query(
      `INSERT INTO financeiro_recorrente (categoria, descricao, valor, dia_venc)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [categoria, descricao, valor, dia_venc]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── PUT /api/financeiro/recorrentes/:id — edita template ───── */
router.put('/recorrentes/:id', async (req, res) => {
  try {
    const { categoria, descricao, valor, dia_venc } = req.body;
    const { rows } = await db.query(
      `UPDATE financeiro_recorrente SET
        categoria = COALESCE($1, categoria),
        descricao = COALESCE($2, descricao),
        valor     = COALESCE($3, valor),
        dia_venc  = COALESCE($4, dia_venc)
       WHERE id=$5 AND ativo=true RETURNING *`,
      [categoria ?? null, descricao ?? null, valor ?? null, dia_venc ?? null, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ erro: 'Não encontrado' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── DELETE /api/financeiro/recorrentes/:id — remove template ─ */
router.delete('/recorrentes/:id', async (req, res) => {
  try {
    const { rows } = await db.query(
      'UPDATE financeiro_recorrente SET ativo=false WHERE id=$1 AND ativo=true RETURNING *',
      [req.params.id]
    );
    if (rows.length) {
      const r = rows[0];
      await lixeira.guardar({
        entidade: 'financeiro_recorrente', ref_id: r.id, por: req,
        rotulo: `Despesa recorrente ${r.descricao || r.categoria || ''}`.trim(),
        dados: r,
      });
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── POST /api/financeiro/recorrentes/:id/pagar — paga um mês ─ */
router.post('/recorrentes/:id/pagar', async (req, res) => {
  try {
    const { mes } = req.body; // 'YYYY-MM'
    const { rows: rec } = await db.query(
      'SELECT * FROM financeiro_recorrente WHERE id=$1', [req.params.id]
    );
    if (!rec.length) return res.status(404).json({ erro: 'Recorrente não encontrado' });
    const r = rec[0];
    const data = mes ? `${mes}-${String(r.dia_venc).padStart(2,'0')}` : new Date().toISOString().split('T')[0];
    const { rows } = await db.query(
      `INSERT INTO financeiro (tipo, categoria, descricao, valor, data, status, obs)
       VALUES ('despesa',$1,$2,$3,$4,'pago','Pago via recorrente') RETURNING *`,
      [r.categoria, r.descricao, r.valor, data]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── GET /api/financeiro/resumo ──────────────────────────── */
router.get('/resumo', async (req, res) => {
  try {
    const { mes } = req.query;
    const refMes = mes || new Date().toISOString().slice(0, 7);
    const [ano, m] = refMes.split('-');

    /* status incluso no agrupamento — "pago" é dinheiro que já entrou/saiu de
       verdade; "pendente" é receita a receber / despesa a pagar (futura).
       Antes essa query somava os dois juntos, então um serviço avulso ainda
       não recebido ou uma despesa ainda não paga já contava como se tivesse
       acontecido. */
    const { rows: lancMes } = await db.query(`
      SELECT tipo, categoria, status, SUM(valor) as total, COUNT(*) as qt
      FROM financeiro
      WHERE EXTRACT(YEAR FROM data)=$1 AND EXTRACT(MONTH FROM data)=$2
        AND (recorrente IS NULL OR recorrente = false)
      GROUP BY tipo, categoria, status
    `, [ano, m]);

    const { rows: matriculas } = await db.query(`
      SELECT COUNT(*) as qt, COALESCE(SUM(valor),0) as total
      FROM alunos
      WHERE valor IS NOT NULL AND valor>0 AND status_pagamento IN ('pago','parcial')
        AND EXTRACT(YEAR FROM pagamento)=$1 AND EXTRACT(MONTH FROM pagamento)=$2
    `, [ano, m]);

    /* CLIENTES WEB (Fase 4, 07/12/2026) — antes era o "MRR" lido de clientes_web
       (status_pgto='pago' × mensalidade): um palpite, não dinheiro que entrou.
       Agora o recebido de clientes vem das cobranças (cliente_cobrancas) com
       baixa: a baixa lança a receita em `financeiro` (obs 'cliente_cobranca #id',
       financeiro_id na cobrança). Para NÃO contar duas vezes, essas linhas de
       `financeiro` saem de "avulsa" e entram em "clientes" — o total não muda.
       Cobrança paga SEM lançamento (importada do cadastro antigo ou baixa com
       "não lançar") não soma: o dinheiro já está no Financeiro por outro caminho
       ou é de antes; aparece só como informação (receita_clientes_fora).
       MRR agora = mensalidades das soluções mensais ativas (previsão). */
    const vazio = { rows: [] };
    const { rows: cobLig } = await db.query(
      `SELECT id, financeiro_id, cliente_id FROM cliente_cobrancas WHERE financeiro_id IS NOT NULL`).catch(() => vazio);
    const finDeCob = new Map(cobLig.map(c => [Number(c.financeiro_id), c]));
    const { rows: cobFora } = await db.query(`
      SELECT cc.id, cc.cliente_id, cw.nome, cc.descricao, cc.valor, cc.pago_em
      FROM cliente_cobrancas cc LEFT JOIN clientes_web cw ON cw.id = cc.cliente_id
      LEFT JOIN financeiro f ON f.id = cc.financeiro_id
      WHERE cc.situacao='pago' AND f.id IS NULL
        AND EXTRACT(YEAR FROM cc.pago_em)=$1 AND EXTRACT(MONTH FROM cc.pago_em)=$2
      ORDER BY cc.pago_em DESC`, [ano, m]).catch(() => vazio);
    const { rows: mrr } = await db.query(`
      SELECT COALESCE(SUM(s.mensalidade),0) as mrr, COUNT(DISTINCT s.cliente_id) as qt
      FROM cliente_solucoes s JOIN clientes_web cw ON cw.id = s.cliente_id
      WHERE s.forma='mensal' AND s.situacao='ativa' AND s.mensalidade > 0
        AND cw.encerrado_em IS NULL AND COALESCE(cw.status,'ativo') = 'ativo'
        AND (s.data_inicio IS NULL OR s.data_inicio <= (DATE_TRUNC('month', $1::date) + INTERVAL '1 month' - INTERVAL '1 day'))
    `, [refMes + '-01']).catch(() => vazio);
    const { rows: aReceberCli } = await db.query(`
      SELECT COALESCE(SUM(valor),0) as total, COUNT(*) as qt,
             COALESCE(SUM(valor) FILTER (WHERE vencimento < CURRENT_DATE),0) as atrasado,
             COUNT(*) FILTER (WHERE vencimento < CURRENT_DATE) as qt_atrasadas
      FROM cliente_cobrancas WHERE situacao='pendente'`).catch(() => vazio);

    /* Inadimplência: antes só contava quem tinha status='inadimplente' (flag
       manual), ignorando aluno com status_pagamento 'pendente' ou 'parcial'
       (que tem valor_restante). Agora soma o que falta receber de verdade:
       parcial → valor_restante; pendente ou inadimplente → valor cheio. */
    const { rows: inadimp } = await db.query(`
      SELECT COUNT(*) FILTER (WHERE devendo > 0) as qt, COALESCE(SUM(devendo),0) as total
      FROM (
        SELECT CASE
          WHEN status_pagamento = 'parcial' THEN
            COALESCE(NULLIF(regexp_replace(REPLACE(valor_restante::text, ',', '.'), '[^0-9.]', '', 'g'), '')::numeric, 0)
          WHEN status_pagamento = 'pendente' OR status = 'inadimplente' THEN
            COALESCE(valor, 0)
          ELSE 0
        END as devendo
        FROM alunos
      ) t
    `);

    const { rows: historico } = await db.query(`
      SELECT TO_CHAR(data,'Mon') as mes,
             EXTRACT(YEAR FROM data) as ano,
             EXTRACT(MONTH FROM data) as mes_num,
             SUM(CASE WHEN tipo='receita' AND status='pago' THEN valor ELSE 0 END) as rec,
             SUM(CASE WHEN tipo='despesa' AND status='pago' THEN valor ELSE 0 END) as dep
      FROM financeiro
      WHERE data >= (DATE_TRUNC('month',CURRENT_DATE) - INTERVAL '5 months')
        AND (recorrente IS NULL OR recorrente = false)
      GROUP BY TO_CHAR(data,'Mon'), EXTRACT(YEAR FROM data), EXTRACT(MONTH FROM data)
      ORDER BY ano, mes_num
    `);

    const { rows: histMatriculas } = await db.query(`
      SELECT TO_CHAR(pagamento,'Mon') as mes,
             EXTRACT(YEAR FROM pagamento) as ano,
             EXTRACT(MONTH FROM pagamento) as mes_num,
             COALESCE(SUM(valor),0) as rec
      FROM alunos
      WHERE valor IS NOT NULL AND valor>0 AND status_pagamento IN ('pago','parcial')
        AND pagamento >= (DATE_TRUNC('month',CURRENT_DATE) - INTERVAL '5 months')
      GROUP BY TO_CHAR(pagamento,'Mon'), EXTRACT(YEAR FROM pagamento), EXTRACT(MONTH FROM pagamento)
      ORDER BY ano, mes_num
    `);

    const { rows: lancDetalhes } = await db.query(`
      SELECT id, tipo, categoria, cliente, descricao, valor, data, status, obs
      FROM financeiro
      WHERE EXTRACT(YEAR FROM data)=$1 AND EXTRACT(MONTH FROM data)=$2
        AND (recorrente IS NULL OR recorrente = false)
      ORDER BY data DESC
    `, [ano, m]);

    const { rows: alunosMes } = await db.query(`
      SELECT id, nome, curso, valor, pagamento, forma_pgto
      FROM alunos
      WHERE valor IS NOT NULL AND valor>0 AND status_pagamento IN ('pago','parcial')
        AND EXTRACT(YEAR FROM pagamento)=$1 AND EXTRACT(MONTH FROM pagamento)=$2
      ORDER BY pagamento DESC
    `, [ano, m]);

    const { rows: totaisAno } = await db.query(`
      SELECT tipo, COALESCE(SUM(valor),0) as total
      FROM financeiro
      WHERE EXTRACT(YEAR FROM data)=$1 AND status='pago'
        AND (recorrente IS NULL OR recorrente = false)
      GROUP BY tipo
    `, [ano]);
    const idsCob = [...finDeCob.keys()];
    const { rows: anoCli } = idsCob.length ? await db.query(`
      SELECT COALESCE(SUM(valor),0) as total FROM financeiro
      WHERE EXTRACT(YEAR FROM data)=$1 AND status='pago' AND tipo='receita' AND id = ANY($2::int[])
    `, [ano, idsCob]) : { rows: [{ total: 0 }] };

    const { rows: totalMatriculasAno } = await db.query(`
      SELECT COALESCE(SUM(valor),0) as total
      FROM alunos
      WHERE valor IS NOT NULL AND valor>0 AND status_pagamento IN ('pago','parcial') AND EXTRACT(YEAR FROM pagamento)=$1
    `, [ano]);

    /* Recorrentes: lista todos + marca quais já foram pagos este mês */
    const { rows: recTemplates } = await db.query(
      'SELECT * FROM financeiro_recorrente WHERE ativo=true ORDER BY id ASC'
    );
    const { rows: recPagos } = await db.query(`
      SELECT descricao FROM financeiro
      WHERE tipo='despesa' AND status='pago'
        AND EXTRACT(YEAR FROM data)=$1 AND EXTRACT(MONTH FROM data)=$2
        AND obs='Pago via recorrente'
    `, [ano, m]);
    const descPagos = new Set(recPagos.map(r => r.descricao));
    const recorrentes = recTemplates.map(r => ({
      ...r,
      pago_mes: descPagos.has(r.descricao),
    }));

    /* Cada lançamento do mês diz se veio de uma cobrança de cliente (baixa) */
    lancDetalhes.forEach(l => { const c = finDeCob.get(Number(l.id)); l.cobranca_id = c ? c.id : null; l.cliente_id = c ? c.cliente_id : null; });
    const somaLanc = f => lancDetalhes.filter(f).reduce((s,l)=>s+parseFloat(l.valor||0),0);
    const receitaClientes  = somaLanc(l => l.tipo==='receita' && l.status==='pago' && l.cobranca_id);
    const receitaAvulsa    = somaLanc(l => l.tipo==='receita' && l.status==='pago' && !l.cobranca_id);
    const receitaAvulsaPendente = lancMes.filter(l=>l.tipo==='receita' && l.status==='pendente').reduce((s,l)=>s+parseFloat(l.total),0);
    const despesaTotal     = lancMes.filter(l=>l.tipo==='despesa' && l.status==='pago').reduce((s,l)=>s+parseFloat(l.total),0);
    const despesaPendente  = lancMes.filter(l=>l.tipo==='despesa' && l.status==='pendente').reduce((s,l)=>s+parseFloat(l.total),0);
    const receitaMatriculas = parseFloat(matriculas[0]?.total||0);
    const mrrPrevisto      = parseFloat(mrr[0]?.mrr||0);
    const receitaTotal     = receitaMatriculas + receitaAvulsa + receitaClientes;
    const saldo            = receitaTotal - despesaTotal;
    /* Tela antiga: a fatia "Clientes Web" abre a lista clientes_mrr → agora quem pagou no mês */
    const clientesMrr = lancDetalhes.filter(l => l.tipo==='receita' && l.status==='pago' && l.cobranca_id)
      .map(l => ({ id: l.cliente_id, nome: l.cliente || '—', plano: l.descricao, mensalidade: l.valor }));

    const anoRecCli     = parseFloat(anoCli[0]?.total||0);
    const anoRecAvulsa  = (totaisAno.find(t=>t.tipo==='receita') ? parseFloat(totaisAno.find(t=>t.tipo==='receita').total) : 0) - anoRecCli;
    const anoDesp       = totaisAno.find(t=>t.tipo==='despesa') ? parseFloat(totaisAno.find(t=>t.tipo==='despesa').total) : 0;
    const anoMatriculas = parseFloat(totalMatriculasAno[0]?.total||0);

    res.json({
      mes: refMes,
      receita_matriculas: receitaMatriculas,
      receita_avulsa:     receitaAvulsa,
      receita_avulsa_pendente: receitaAvulsaPendente,
      receita_web_mrr:    receitaClientes, // nome mantido (tela antiga e Início): agora = recebido de clientes no mês
      receita_clientes:   receitaClientes,
      receita_clientes_fora: cobFora.reduce((s,c)=>s+parseFloat(c.valor||0),0),
      cobrancas_fora:     cobFora,
      receita_total:      receitaTotal,
      despesa_total:      despesaTotal,
      despesa_pendente:   despesaPendente,
      saldo,
      margem: receitaTotal ? Math.round((saldo/receitaTotal)*100) : 0,
      qt_matriculas:      parseInt(matriculas[0]?.qt||0),
      mrr_clientes:       mrrPrevisto,
      qt_clientes_ativos: parseInt(mrr[0]?.qt||0),
      clientes_a_receber: parseFloat(aReceberCli[0]?.total||0),
      clientes_atrasado:  parseFloat(aReceberCli[0]?.atrasado||0),
      qt_cobrancas_atrasadas: parseInt(aReceberCli[0]?.qt_atrasadas||0),
      ano_receita_clientes:   anoRecCli,
      inadimplencia:      parseFloat(inadimp[0]?.total||0),
      qt_inadimplentes:   parseInt(inadimp[0]?.qt||0),
      ano_receita_matriculas: anoMatriculas,
      ano_receita_avulsa:     anoRecAvulsa,
      ano_despesa:            anoDesp,
      historico,
      hist_matriculas:    histMatriculas,
      lancamentos:        lancDetalhes,
      matriculas_mes:     alunosMes,
      clientes_mrr:       clientesMrr,
      recorrentes,
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── POST /api/financeiro ────────────────────────────────── */
router.post('/', async (req, res) => {
  try {
    const { tipo, categoria, cliente='', descricao='', valor, data, status='pago', obs='', recibo_url='' } = req.body;
    if (!tipo || !valor || !data) return res.status(400).json({ erro: 'tipo, valor e data são obrigatórios' });
    const { rows } = await db.query(`
      INSERT INTO financeiro (tipo, categoria, cliente, descricao, valor, data, status, obs, recibo_url)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *
    `, [tipo, categoria||'', cliente, descricao, valor, data, status, obs, recibo_url]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── GET /api/financeiro/:id ─────────────────────────────── */
router.get('/:id', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM financeiro WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ erro: 'Não encontrado' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── PUT /api/financeiro/:id ─────────────────────────────── */
router.put('/:id', async (req, res) => {
  try {
    const { tipo, categoria, cliente, descricao, valor, data, status, obs } = req.body;
    const { rows } = await db.query(`
      UPDATE financeiro SET
        tipo      = COALESCE($1,tipo),
        categoria = COALESCE($2,categoria),
        cliente   = COALESCE($3,cliente),
        descricao = COALESCE($4,descricao),
        valor     = COALESCE($5,valor),
        data      = COALESCE($6,data),
        status    = COALESCE($7,status),
        obs       = COALESCE($8,obs)
      WHERE id=$9 RETURNING *
    `, [tipo, categoria, cliente, descricao, valor, data, status, obs, req.params.id]);
    if (!rows.length) return res.status(404).json({ erro: 'Não encontrado' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── DELETE /api/financeiro/:id ──────────────────────────── */
router.delete('/:id', async (req, res) => {
  try {
    const { rows } = await db.query('DELETE FROM financeiro WHERE id=$1 RETURNING *', [req.params.id]);
    if (!rows.length) return res.status(404).json({ erro: 'Não encontrado' });
    const f = rows[0];
    await lixeira.guardar({
      entidade: 'financeiro', ref_id: f.id, por: req,
      rotulo: `${f.tipo === 'receita' ? 'Receita' : 'Despesa'} ${f.descricao || f.categoria || ''}`.trim(),
      dados: f,
    });
    res.json({ ok: true, id: f.id });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;
