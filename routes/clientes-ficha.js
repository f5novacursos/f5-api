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

const TIPOS_SOL = ['site','landing','sistema','loja','manutencao','suporte','plataforma','hospedagem','automacao','outro'];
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
    const [sol, cob, prop] = await Promise.all([
      db.query('SELECT * FROM cliente_solucoes WHERE cliente_id=$1 ORDER BY data_inicio NULLS LAST, id', [c.id]),
      db.query('SELECT * FROM cliente_cobrancas WHERE cliente_id=$1 ORDER BY vencimento NULLS LAST, id', [c.id]),
      /* propostas (Fase 6, routes/propostas.js): se a tabela ainda não existir, a ficha abre igual */
      db.query('SELECT * FROM cliente_propostas WHERE cliente_id=$1 ORDER BY ano DESC, numero DESC', [c.id]).catch(() => ({ rows: [] })),
    ]);
    res.json({ cliente: c, solucoes: sol.rows, cobrancas: cob.rows, propostas: prop.rows });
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

/* ── Financeiro (Fase 4): todas as cobranças de todos os clientes ──
   GET /api/cliente-cobrancas → { cobrancas (com nome do cliente e da solução), solucoes } */
router.get('/cliente-cobrancas', adminAuth, async (req, res) => {
  try {
    const [cob, sol] = await Promise.all([
      db.query(`SELECT cc.*, cw.nome AS cliente_nome, s.titulo AS solucao_titulo
        FROM cliente_cobrancas cc LEFT JOIN clientes_web cw ON cw.id = cc.cliente_id
        LEFT JOIN cliente_solucoes s ON s.id = cc.solucao_id
        WHERE cc.situacao <> 'cancelada' ORDER BY cc.vencimento NULLS LAST, cc.id`),
      db.query(`SELECT s.*, cw.nome AS cliente_nome, cw.encerrado_em AS cliente_encerrado_em, cw.status AS cliente_status
        FROM cliente_solucoes s LEFT JOIN clientes_web cw ON cw.id = s.cliente_id ORDER BY s.cliente_id, s.id`),
    ]);
    res.json({ cobrancas: cob.rows, solucoes: sol.rows });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/* POST /api/cliente-cobrancas/gerar-mensalidades { mes:'YYYY-MM' }
   Cria a cobrança PENDENTE do mês para cada solução mensal ativa de cliente ativo
   que ainda não tem cobrança com vencimento naquele mês (nem cancelada — se o
   Eduardo cancelou, não recria). Só cria pendente: nada vai para o Financeiro
   até a baixa. Clicar duas vezes não duplica (trava + checagem). */
router.post('/cliente-cobrancas/gerar-mensalidades', adminAuth, async (req, res) => {
  const mes = String((req.body || {}).mes || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ erro: 'Mês inválido (use AAAA-MM).' });
  let q;
  try {
    q = await db.connect();
    await q.query('BEGIN');
    await q.query(`SELECT pg_advisory_xact_lock(4042026)`);
    const ini = mes + '-01';
    const { rows: sols } = await q.query(`
      SELECT s.* FROM cliente_solucoes s JOIN clientes_web cw ON cw.id = s.cliente_id
      WHERE s.forma='mensal' AND s.situacao='ativa' AND s.mensalidade > 0
        AND cw.encerrado_em IS NULL AND COALESCE(cw.status,'ativo') = 'ativo'
        AND (s.data_inicio IS NULL OR s.data_inicio <= (DATE_TRUNC('month', $1::date) + INTERVAL '1 month' - INTERVAL '1 day'))
        AND NOT EXISTS (SELECT 1 FROM cliente_cobrancas cc WHERE cc.solucao_id = s.id
          AND DATE_TRUNC('month', cc.vencimento) = DATE_TRUNC('month', $1::date))
      ORDER BY s.cliente_id, s.id`, [ini]);
    const [y, m] = mes.split('-').map(Number);
    const ultimo = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const NOMES = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
    const criadas = [];
    for (const s of sols) {
      const dia = s.data_inicio ? Math.min(new Date(s.data_inicio).getUTCDate(), ultimo) : Math.min(10, ultimo);
      const { rows } = await q.query(
        `INSERT INTO cliente_cobrancas (cliente_id,solucao_id,descricao,valor,vencimento,obs) VALUES ($1,$2,$3,$4,$5,'Mensalidade gerada pelo Financeiro') RETURNING *`,
        [s.cliente_id, s.id, `${s.titulo} — ${NOMES[m-1]}/${y}`, num(s.mensalidade), `${mes}-${String(dia).padStart(2,'0')}`]);
      criadas.push(rows[0]);
    }
    await q.query('COMMIT');
    res.status(201).json({ criadas: criadas.length, cobrancas: criadas });
  } catch (err) {
    try { if (q) await q.query('ROLLBACK'); } catch (e) {}
    res.status(500).json({ erro: err.message });
  } finally { if (q) q.release(); }
});

/* ── Passagem do cadastro antigo para soluções/cobranças ──
   importarCliente(c, q): cria a solução de implantação (cobrança paga ou pendente
   conforme status_pgto) e a solução mensal. NÃO lança nada no Financeiro (o que já
   foi recebido já está lá ou fica como estava). Usada pela migração automática e
   pelo botão da ficha (cliente cadastrado depois). */
const NOME_PLANO = { vitrine:'Site Vitrine', lancamento:'Site Lançamento', presenca:'Site Presença', autoridade:'Site Autoridade', site_sistema:'Site + Sistema' };
const isoDia = v => v ? (v instanceof Date ? v.toISOString().slice(0,10) : String(v).slice(0,10)) : null;
async function importarCliente(c, q = db) {
  const setup = num(c.setup_valor), mensal = num(c.mensalidade);
  const inicio = isoDia(c.data_inicio);
  const nomePlano = NOME_PLANO[c.plano] || 'Projeto';
  const sit = (c.status === 'ativo' && !c.encerrado_em) ? 'ativa' : 'encerrada';
  const criadas = { solucoes: [], cobrancas: [] };
  if (setup > 0) {
    const { rows: s } = await q.query(
      `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,data_inicio,situacao,link,obs)
       VALUES ($1,$2,$3,$4,'avista',$5,$6,$7,'Passado do cadastro antigo') RETURNING *`,
      [c.id, c.plano === 'site_sistema' ? 'sistema' : 'site', nomePlano, setup, inicio, sit, c.dominio ? 'https://' + String(c.dominio).replace(/^https?:\/\//,'') : '']);
    criadas.solucoes.push(s[0]);
    const pago = c.status_pgto === 'pago';
    const { rows: cb } = await q.query(
      `INSERT INTO cliente_cobrancas (cliente_id,solucao_id,descricao,valor,vencimento,situacao,pago_em,obs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'Passado do cadastro antigo') RETURNING *`,
      [c.id, s[0].id, nomePlano + ' (implantação)', setup, inicio, pago ? 'pago' : 'pendente', pago ? inicio : null]);
    criadas.cobrancas.push(cb[0]);
  }
  if (mensal > 0 && c.periodicidade !== 'avulso') {
    const { rows: s } = await q.query(
      `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,mensalidade,data_inicio,situacao,obs)
       VALUES ($1,'manutencao',$2,0,'mensal',$3,$4,$5,'Passado do cadastro antigo') RETURNING *`,
      [c.id, 'Mensalidade ' + nomePlano, mensal, isoDia(c.data_primeira_cobranca) || inicio, sit]);
    criadas.solucoes.push(s[0]);
  }
  return criadas;
}

/* Pagamento parcial que hoje só está escrito na obs: troca a cobrança única pela divisão real */
async function dividirCobranca(q, cob, partes) {
  // partes: [{descricao, valor, situacao, vencimento}] — a 1ª reaproveita a cobrança importada
  const [p0, ...resto] = partes;
  await q.query(`UPDATE cliente_cobrancas SET descricao=$1, valor=$2, situacao=$3, pago_em=$4::date, vencimento=COALESCE($5::date, vencimento) WHERE id=$6`,
    [p0.descricao, p0.valor, p0.situacao, p0.situacao === 'pago' ? (p0.vencimento || isoDia(cob.vencimento)) : null, p0.vencimento || null, cob.id]);
  for (const p of resto) {
    await q.query(`INSERT INTO cliente_cobrancas (cliente_id,solucao_id,descricao,valor,vencimento,situacao,obs) VALUES ($1,$2,$3,$4,$5,'pendente','Passado do cadastro antigo (pagamento parcial anotado na obs)')`,
      [cob.cliente_id, cob.solucao_id, p.descricao, p.valor, p.vencimento || null]);
  }
}

/* Migração automática, UMA vez (marca em sistema_migracoes), tudo numa transação.
   Nada é apagado; nada é lançado no Financeiro. */
async function migrarClientesAntigos() {
  await db.query(`CREATE TABLE IF NOT EXISTS sistema_migracoes (nome VARCHAR(80) PRIMARY KEY, feito_em TIMESTAMP DEFAULT NOW(), resumo TEXT)`);
  const { rows: ja } = await db.query(`SELECT 1 FROM sistema_migracoes WHERE nome='clientes_ficha_v1'`);
  if (ja.length) return;
  const q = await db.connect();
  const log = [];
  try {
    await q.query('BEGIN');
    await q.query(`LOCK TABLE cliente_solucoes IN EXCLUSIVE MODE`);
    const { rows: clientes } = await q.query('SELECT * FROM clientes_web ORDER BY id');
    const comSol = new Set((await q.query('SELECT DISTINCT cliente_id FROM cliente_solucoes')).rows.map(r => r.cliente_id));
    /* Future: 2 cadastros (projeto + manutenção) → a manutenção vira solução do 1º */
    const future = clientes.filter(c => /future/i.test(c.nome || ''));
    const futureExtra = future.length === 2 ? future[1] : null, futurePrinc = future.length === 2 ? future[0] : null;
    for (const c of clientes) {
      if (comSol.has(c.id) || (futureExtra && c.id === futureExtra.id)) continue;
      const cr = await importarCliente(c, q);
      const cob = cr.cobrancas[0];
      const setup = num(c.setup_valor);
      if (cob && /quarto/i.test(c.nome) && setup === 6000) {
        await dividirCobranca(q, cob, [
          { descricao: cob.descricao + ' — entrada', valor: 4000, situacao: 'pago' },
          { descricao: cob.descricao + ' — restante', valor: 2000, vencimento: '2026-12-07' },
        ]);
        log.push(`#${c.id} ${c.nome}: pago 4000, falta 2000 (07/12/2026)`);
      } else if (cob && /mb engenharia/i.test(c.nome) && setup === 4000) {
        const ini = isoDia(c.data_inicio);
        await dividirCobranca(q, cob, [1,2,3,4].map(i => ({ descricao: cob.descricao + ` (${i}/4)`, valor: 1000, situacao: i === 1 ? 'pago' : 'pendente', vencimento: ini ? mais1mes(ini, i-1) : null })));
        log.push(`#${c.id} ${c.nome}: 4x 1000, 1ª paga`);
      } else {
        log.push(`#${c.id} ${c.nome}: ${cr.solucoes.length} solução(ões), ${cr.cobrancas.length} cobrança(s)`);
      }
    }
    if (futureExtra && !comSol.has(futureExtra.id)) {
      const valor = num(futureExtra.setup_valor) || num(futureExtra.mensalidade);
      if (valor > 0) {
        const { rows: s } = await q.query(
          `INSERT INTO cliente_solucoes (cliente_id,tipo,titulo,valor_total,forma,data_inicio,situacao,obs)
           VALUES ($1,'manutencao','Manutenção',$2,'avista',$3,'ativa',$4) RETURNING id`,
          [futurePrinc.id, valor, isoDia(futureExtra.data_inicio), 'Veio do cadastro #' + futureExtra.id + ' (unificado)']);
        const pago = futureExtra.status_pgto === 'pago', venc = isoDia(futureExtra.proximo_vencimento) || isoDia(futureExtra.data_inicio);
        await q.query(`INSERT INTO cliente_cobrancas (cliente_id,solucao_id,descricao,valor,vencimento,situacao,pago_em,obs) VALUES ($1,$2,'Manutenção',$3,$4,$5,$6,$7)`,
          [futurePrinc.id, s[0].id, valor, venc, pago ? 'pago' : 'pendente', pago ? venc : null, 'Veio do cadastro #' + futureExtra.id]);
      }
      await q.query(`UPDATE clientes_web SET encerrado_em=COALESCE(encerrado_em, CURRENT_DATE), obs=CONCAT(COALESCE(obs,''), $1::text) WHERE id=$2`,
        [`\n[unificado] Manutenção passou para a ficha do cliente #${futurePrinc.id}. Este cadastro não foi apagado.`, futureExtra.id]);
      log.push(`Future: cadastro #${futureExtra.id} (R$ ${valor}) unificado na ficha #${futurePrinc.id}`);
    }
    await q.query(`INSERT INTO sistema_migracoes (nome, resumo) VALUES ('clientes_ficha_v1', $1)`, [log.join('\n')]);
    await q.query('COMMIT');
    console.log('[clientes-ficha] migração do cadastro antigo concluída:\n' + log.join('\n'));
  } catch (err) {
    try { await q.query('ROLLBACK'); } catch (e) {}
    console.error('[clientes-ficha] migração falhou (nada foi gravado):', err.message);
  } finally { q.release(); }
}
setTimeout(() => migrarClientesAntigos().catch(e => console.error('[clientes-ficha] migração:', e.message)), 4000);

/* GET /api/clientes-web-migracao → o que a migração automática fez */
router.get('/clientes-web-migracao', adminAuth, async (req, res) => {
  try { const { rows } = await db.query(`SELECT * FROM sistema_migracoes WHERE nome='clientes_ficha_v1'`); res.json(rows[0] || null); }
  catch (err) { res.json(null); }
});

/* POST /api/clientes-web/:id/importar-legado → para cliente sem soluções (ex.: cadastrado depois) */
router.post('/clientes-web/:id/importar-legado', adminAuth, async (req, res) => {
  try {
    const c = await cliente(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    const { rows: ja } = await db.query('SELECT 1 FROM cliente_solucoes WHERE cliente_id=$1 LIMIT 1', [c.id]);
    if (ja.length) return res.status(409).json({ erro: 'Este cliente já tem soluções cadastradas.' });
    const criadas = await importarCliente(c);
    if (!criadas.solucoes.length) return res.status(400).json({ erro: 'O cadastro antigo não tem valor de implantação nem mensalidade para importar.' });
    res.status(201).json(criadas);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;
