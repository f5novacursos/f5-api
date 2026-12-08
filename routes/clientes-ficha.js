/* ═══════════════════════════════════════════════════════════════
   FICHA DO CLIENTE WEB — soluções e cobranças (Fase 3 do admin novo)
   ─────────────────────────────────────────────────────────────
   Antes: clientes_web tinha 1 linha por contrato, só setup + mensalidade
   e um status_pgto único → não dava para mostrar "pagou X, falta Y" nem
   cobranças extras (a Future virou 2 cadastros).
   Agora (só ACRESCENTA, não altera nem apaga nada de clientes_web):
     cliente_solucoes  → o que o cliente comprou (site, sistema, manutenção…)
     cliente_cobrancas → cada valor a receber (parcela, extra, mensalidade)
   "Pago" e "falta" saem da soma de cliente_cobrancas.
   Nada é apagado: solução/cobrança é cancelada (situacao='cancelada').
   Importar do cadastro antigo é um botão na ficha (o Eduardo confere
   cliente a cliente) — não existe migração automática.
   Todas as rotas exigem login de admin.
═══════════════════════════════════════════════════════════════ */
const express   = require('express');
const router    = express.Router();
const db        = require('../db');
const adminAuth = require('../middleware/adminAuth');

db.query(`
  CREATE TABLE IF NOT EXISTS cliente_solucoes (
    id          SERIAL PRIMARY KEY,
    cliente_id  INTEGER NOT NULL,
    tipo        VARCHAR(40)   DEFAULT 'site',
    titulo      VARCHAR(200)  NOT NULL,
    valor_total NUMERIC(10,2) DEFAULT 0,
    forma       VARCHAR(20)   DEFAULT 'avista',
    mensalidade NUMERIC(10,2) DEFAULT 0,
    data_inicio DATE,
    situacao    VARCHAR(20)   DEFAULT 'ativa',
    link        VARCHAR(300)  DEFAULT '',
    obs         TEXT          DEFAULT '',
    criado_em   TIMESTAMP     DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_cli_sol_cliente ON cliente_solucoes(cliente_id);
  CREATE TABLE IF NOT EXISTS cliente_cobrancas (
    id            SERIAL PRIMARY KEY,
    cliente_id    INTEGER NOT NULL,
    solucao_id    INTEGER,
    descricao     VARCHAR(200)  NOT NULL,
    valor         NUMERIC(10,2) NOT NULL DEFAULT 0,
    vencimento    DATE,
    situacao      VARCHAR(20)   DEFAULT 'pendente',
    pago_em       DATE,
    forma_pgto    VARCHAR(30)   DEFAULT '',
    financeiro_id INTEGER,
    obs           TEXT          DEFAULT '',
    criado_em     TIMESTAMP     DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_cli_cob_cliente ON cliente_cobrancas(cliente_id);
`).catch(err => console.error('[clientes-ficha] migration erro:', err.message));
/* Colunas novas em clientes_web, separadas: se a tabela ainda não existir (banco
   novo), não derrubam a criação das tabelas acima. */
db.query(`ALTER TABLE clientes_web ADD COLUMN IF NOT EXISTS logo_url VARCHAR(500) DEFAULT ''`)
  .catch(err => console.error('[clientes-ficha] migration logo_url:', err.message));
db.query(`ALTER TABLE clientes_web ADD COLUMN IF NOT EXISTS encerrado_em DATE`)
  .catch(err => console.error('[clientes-ficha] migration encerrado_em:', err.message));

const TIPOS_SOL = ['site','landing','sistema','loja','manutencao','suporte','plataforma','hospedagem','outro'];
const FORMAS    = ['avista','parcelado','mensal'];
const SIT_SOL   = ['ativa','entregue','encerrada','cancelada'];
const num  = v => { const n = Number(String(v ?? '').replace(',', '.')); return isFinite(n) ? n : 0; };
const data = v => (v && /^\d{4}-\d{2}-\d{2}/.test(String(v))) ? String(v).slice(0,10) : null;
const txt  = (v, max) => String(v ?? '').trim().slice(0, max);
const mais1mes = (iso, n) => { const [y,m,d] = iso.split('-').map(Number); const x = new Date(Date.UTC(y, m-1+n, 1));
  const ult = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth()+1, 0)).getUTCDate();
  x.setUTCDate(Math.min(d, ult)); return x.toISOString().slice(0,10); };

async function cliente(id) {
  const { rows } = await db.query('SELECT * FROM clientes_web WHERE id=$1', [Number(id)]);
  return rows[0] || null;
}

/* GET /api/clientes-web/:id/ficha → cliente + soluções + cobranças */
router.get('/clientes-web/:id/ficha', adminAuth, async (req, res) => {
  try {
    const c = await cliente(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    const [sol, cob] = await Promise.all([
      db.query('SELECT * FROM cliente_solucoes WHERE cliente_id=$1 ORDER BY data_inicio NULLS LAST, id', [c.id]),
      db.query('SELECT * FROM cliente_cobrancas WHERE cliente_id=$1 ORDER BY vencimento NULLS LAST, id', [c.id]),
    ]);
    res.json({ cliente: c, solucoes: sol.rows, cobrancas: cob.rows });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* Resumo de todos (lista: pago/falta por cliente) — GET /api/clientes-web-resumo */
router.get('/clientes-web-resumo', adminAuth, async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT cliente_id,
        COALESCE(SUM(valor) FILTER (WHERE situacao='pago'),0)     AS pago,
        COALESCE(SUM(valor) FILTER (WHERE situacao='pendente'),0) AS falta,
        COUNT(*) FILTER (WHERE situacao='pendente' AND vencimento < CURRENT_DATE) AS atrasadas
      FROM cliente_cobrancas GROUP BY cliente_id`);
    res.json(rows);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* PUT /api/clientes-web/:id/extra → logo e encerramento (o resto continua no PUT antigo) */
router.put('/clientes-web/:id/extra', adminAuth, async (req, res) => {
  try {
    const { logo_url, encerrado_em } = req.body || {};
    const { rows } = await db.query(
      `UPDATE clientes_web SET logo_url = COALESCE($1, logo_url),
         encerrado_em = CASE WHEN $2::text = 'limpar' THEN NULL ELSE COALESCE($3::date, encerrado_em) END
       WHERE id=$4 RETURNING *`,
      [logo_url != null ? txt(logo_url, 500) : null, encerrado_em === '' ? 'limpar' : null, data(encerrado_em), Number(req.params.id)]);
    if (!rows.length) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── Soluções ── */
function lerSolucao(b) {
  return {
    tipo: TIPOS_SOL.includes(b.tipo) ? b.tipo : 'outro', titulo: txt(b.titulo, 200),
    valor_total: num(b.valor_total), forma: FORMAS.includes(b.forma) ? b.forma : 'avista',
    mensalidade: num(b.mensalidade), data_inicio: data(b.data_inicio),
    situacao: SIT_SOL.includes(b.situacao) ? b.situacao : 'ativa', link: txt(b.link, 300), obs: txt(b.obs, 2000),
  };
}
router.post('/clientes-web/:id/solucoes', adminAuth, async (req, res) => {
  try {
    const c = await cliente(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    const s = lerSolucao(req.body || {});
    if (!s.titulo) return res.status(400).json({ erro: 'Dê um nome para a solução.' });
    const { rows } = await db.query(
      `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,mensalidade,data_inicio,situacao,link,obs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [c.id, s.tipo, s.titulo, s.valor_total, s.forma, s.mensalidade, s.data_inicio, s.situacao, s.link, s.obs]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});
router.put('/cliente-solucoes/:id', adminAuth, async (req, res) => {
  try {
    const s = lerSolucao(req.body || {});
    if (!s.titulo) return res.status(400).json({ erro: 'Dê um nome para a solução.' });
    const { rows } = await db.query(
      `UPDATE cliente_solucoes SET tipo=$1,titulo=$2,valor_total=$3,forma=$4,mensalidade=$5,data_inicio=$6,situacao=$7,link=$8,obs=$9
       WHERE id=$10 RETURNING *`,
      [s.tipo, s.titulo, s.valor_total, s.forma, s.mensalidade, s.data_inicio, s.situacao, s.link, s.obs, Number(req.params.id)]);
    if (!rows.length) return res.status(404).json({ erro: 'Solução não encontrada.' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* ── Cobranças ── (parcelas>1 cria N cobranças mensais "(1/N)") */
router.post('/clientes-web/:id/cobrancas', adminAuth, async (req, res) => {
  try {
    const c = await cliente(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    const b = req.body || {};
    const descricao = txt(b.descricao, 180), valor = num(b.valor), venc = data(b.vencimento);
    const parcelas = Math.min(48, Math.max(1, parseInt(b.parcelas, 10) || 1));
    const solucao_id = b.solucao_id ? Number(b.solucao_id) : null;
    if (!descricao || valor <= 0) return res.status(400).json({ erro: 'Informe descrição e valor.' });
    if (parcelas > 1 && !venc) return res.status(400).json({ erro: 'Parcelado precisa do 1º vencimento.' });
    const criadas = [];
    for (let i = 0; i < parcelas; i++) {
      const { rows } = await db.query(
        `INSERT INTO cliente_cobrancas (cliente_id,solucao_id,descricao,valor,vencimento,obs) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [c.id, solucao_id, parcelas > 1 ? `${descricao} (${i+1}/${parcelas})` : descricao, valor, venc ? mais1mes(venc, i) : null, txt(b.obs, 2000)]);
      criadas.push(rows[0]);
    }
    res.status(201).json(criadas);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});
router.put('/cliente-cobrancas/:id', adminAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const { rows: atual } = await db.query('SELECT * FROM cliente_cobrancas WHERE id=$1', [Number(req.params.id)]);
    if (!atual.length) return res.status(404).json({ erro: 'Cobrança não encontrada.' });
    if (atual[0].situacao === 'pago' && (b.valor != null || b.situacao === 'cancelada'))
      return res.status(409).json({ erro: 'Cobrança já paga: o valor não muda (o recebimento já está no Financeiro).' });
    const situacao = ['pendente','cancelada'].includes(b.situacao) && atual[0].situacao !== 'pago' ? b.situacao : atual[0].situacao;
    const { rows } = await db.query(
      `UPDATE cliente_cobrancas SET descricao=COALESCE($1,descricao), valor=COALESCE($2,valor), vencimento=COALESCE($3,vencimento),
         solucao_id=$4, situacao=$5, obs=COALESCE($6,obs) WHERE id=$7 RETURNING *`,
      [b.descricao != null ? txt(b.descricao, 200) : null, b.valor != null ? num(b.valor) : null, data(b.vencimento),
       b.solucao_id !== undefined ? (b.solucao_id ? Number(b.solucao_id) : null) : atual[0].solucao_id,
       situacao, b.obs != null ? txt(b.obs, 2000) : null, Number(req.params.id)]);
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* POST /api/cliente-cobrancas/:id/baixa → marca pago e lança a receita no Financeiro (uma vez só) */
router.post('/cliente-cobrancas/:id/baixa', adminAuth, async (req, res) => {
  let cli;
  try {
    cli = await db.connect();
    const b = req.body || {};
    const pago_em = data(b.pago_em) || new Date().toISOString().slice(0,10);
    await cli.query('BEGIN');
    const { rows } = await cli.query('SELECT * FROM cliente_cobrancas WHERE id=$1 FOR UPDATE', [Number(req.params.id)]);
    if (!rows.length) { await cli.query('ROLLBACK'); return res.status(404).json({ erro: 'Cobrança não encontrada.' }); }
    const cob = rows[0];
    if (cob.situacao !== 'pendente') { await cli.query('ROLLBACK'); return res.status(409).json({ erro: 'Esta cobrança não está pendente.' }); }
    const { rows: cr } = await cli.query('SELECT nome FROM clientes_web WHERE id=$1', [cob.cliente_id]);
    let finId = null;
    if (b.lancar_financeiro !== false) {
      const { rows: f } = await cli.query(
        `INSERT INTO financeiro (tipo, categoria, cliente, descricao, valor, data, status, obs)
         VALUES ('receita','Clientes Web',$1,$2,$3,$4,'pago',$5) RETURNING id`,
        [cr[0] ? cr[0].nome : '', cob.descricao, cob.valor, pago_em, 'cliente_cobranca #' + cob.id]);
      finId = f[0].id;
    }
    const { rows: up } = await cli.query(
      `UPDATE cliente_cobrancas SET situacao='pago', pago_em=$1, forma_pgto=$2, financeiro_id=$3 WHERE id=$4 RETURNING *`,
      [pago_em, txt(b.forma_pgto, 30), finId, cob.id]);
    await cli.query('COMMIT');
    res.json(up[0]);
  } catch (err) {
    try { if (cli) await cli.query('ROLLBACK'); } catch (e) {}
    res.status(500).json({ erro: err.message });
  } finally { if (cli) cli.release(); }
});

/* POST /api/clientes-web/:id/importar-legado → cria solução/cobrança a partir do cadastro antigo.
   Só roda se o cliente ainda não tem nenhuma solução. Setup marcado como pago entra como cobrança
   paga SEM lançar no Financeiro (o recebimento antigo já foi registrado lá ou fica como estava). */
router.post('/clientes-web/:id/importar-legado', adminAuth, async (req, res) => {
  try {
    const c = await cliente(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    const { rows: ja } = await db.query('SELECT 1 FROM cliente_solucoes WHERE cliente_id=$1 LIMIT 1', [c.id]);
    if (ja.length) return res.status(409).json({ erro: 'Este cliente já tem soluções cadastradas.' });
    const setup = num(c.setup_valor), mensal = num(c.mensalidade);
    const inicio = c.data_inicio ? new Date(c.data_inicio).toISOString().slice(0,10) : null;
    const nomePlano = { vitrine:'Site Vitrine', lancamento:'Site Lançamento', presenca:'Site Presença', autoridade:'Site Autoridade', site_sistema:'Site + Sistema' }[c.plano] || 'Projeto';
    const criadas = { solucoes: [], cobrancas: [] };
    if (setup > 0) {
      const { rows: s } = await db.query(
        `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,data_inicio,situacao,link,obs)
         VALUES ($1,$2,$3,$4,'avista',$5,$6,$7,'Importado do cadastro antigo') RETURNING *`,
        [c.id, c.plano === 'site_sistema' ? 'sistema' : 'site', nomePlano, setup, inicio, c.status === 'ativo' ? 'ativa' : 'encerrada', c.dominio ? 'https://' + String(c.dominio).replace(/^https?:\/\//,'') : '']);
      criadas.solucoes.push(s[0]);
      const pago = c.status_pgto === 'pago';
      const { rows: cb } = await db.query(
        `INSERT INTO cliente_cobrancas (cliente_id,solucao_id,descricao,valor,vencimento,situacao,pago_em,obs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'Importado do cadastro antigo — confira o valor pago') RETURNING *`,
        [c.id, s[0].id, nomePlano + ' (implantação)', setup, inicio, pago ? 'pago' : 'pendente', pago ? inicio : null]);
      criadas.cobrancas.push(cb[0]);
    }
    if (mensal > 0 && c.periodicidade !== 'avulso') {
      const { rows: s } = await db.query(
        `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,mensalidade,data_inicio,situacao,obs)
         VALUES ($1,'manutencao',$2,0,'mensal',$3,$4,$5,'Importado do cadastro antigo') RETURNING *`,
        [c.id, 'Mensalidade ' + nomePlano, mensal, data(c.data_primeira_cobranca) || inicio, c.status === 'ativo' ? 'ativa' : 'encerrada']);
      criadas.solucoes.push(s[0]);
    }
    if (!criadas.solucoes.length) return res.status(400).json({ erro: 'O cadastro antigo não tem valor de implantação nem mensalidade para importar.' });
    res.status(201).json(criadas);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;
