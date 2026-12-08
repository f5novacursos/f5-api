/* ═══════════════════════════════════════════════════════════════
   CADASTRO PÚBLICO POR LINK — pré-cadastros (Fase 5 do admin novo)
   ─────────────────────────────────────────────────────────────
   A pessoa preenche a página pública (matricula.html, link geral ou
   ?turma=ID) e o envio vira um PRÉ-CADASTRO PENDENTE. O Eduardo
   confere no admin ("Novos cadastros"), completa o valor e:
     • aprova  → cria o aluno matriculado na turma (mesmas colunas do
                 POST /api/alunos) e soma a vaga na turma;
     • recusa  → fica marcado como recusado (nada é apagado; dá para
                 reabrir).
   Só ACRESCENTA a tabela pre_cadastros; não mexe em alunos/turmas
   fora da aprovação.

   Proteções da parte pública (sem login):
     • tudo é validado aqui (CPF com dígito, telefone, e-mail, idade);
     • limite de envios por IP (memória: 8 a cada 15 min, 30 por dia);
     • campo isca "site": robô que preenche recebe "ok" e nada é gravado;
     • Cloudflare Turnstile pronto para ligar: basta pôr TURNSTILE_SECRET
       no ambiente (e a chave do site na página);
     • mesmo CPF com cadastro ainda pendente ATUALIZA esse cadastro em
       vez de criar outro;
     • o link da turma só devolve curso/horário/datas — nada de alunos.
═══════════════════════════════════════════════════════════════ */
const express   = require('express');
const https     = require('https');
const router    = express.Router();
const db        = require('../db');
const adminAuth = require('../middleware/adminAuth');

const pronto = db.query(`
  CREATE TABLE IF NOT EXISTS pre_cadastros (
    id                SERIAL PRIMARY KEY,
    protocolo         VARCHAR(20),
    turma_id          INTEGER,
    curso_interesse   VARCHAR(200) DEFAULT '',
    nome              VARCHAR(200) NOT NULL,
    cpf               VARCHAR(14)  NOT NULL,
    data_nasc         DATE,
    email             VARCHAR(200) DEFAULT '',
    whatsapp          VARCHAR(30)  DEFAULT '',
    cep               VARCHAR(10)  DEFAULT '',
    cidade            VARCHAR(120) DEFAULT '',
    resp_nome         VARCHAR(200) DEFAULT '',
    resp_cpf          VARCHAR(14)  DEFAULT '',
    resp_parentesco   VARCHAR(40)  DEFAULT '',
    resp_whatsapp     VARCHAR(30)  DEFAULT '',
    mensagem          TEXT         DEFAULT '',
    origem            VARCHAR(20)  DEFAULT 'link_geral',
    lgpd_em           TIMESTAMP,
    ip                VARCHAR(60)  DEFAULT '',
    envios            INTEGER      DEFAULT 1,
    situacao          VARCHAR(20)  DEFAULT 'pendente',
    aluno_id          INTEGER,
    motivo            TEXT         DEFAULT '',
    obs_admin         TEXT         DEFAULT '',
    decidido_em       TIMESTAMP,
    criado_em         TIMESTAMP    DEFAULT NOW(),
    atualizado_em     TIMESTAMP    DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_pre_cad_cpf ON pre_cadastros(cpf);
  CREATE INDEX IF NOT EXISTS idx_pre_cad_sit ON pre_cadastros(situacao);
`).catch(e => console.error('[pre-cadastros] tabela:', e.message));

/* ── validações (as mesmas regras da página) ── */
const so = v => String(v == null ? '' : v).replace(/\D/g, '');
const txt = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
function cpfOk(v) {
  v = so(v);
  if (v.length !== 11 || /^(\d)\1+$/.test(v)) return false;
  for (let t = 9; t < 11; t++) {
    let s = 0;
    for (let i = 0; i < t; i++) s += +v[i] * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== +v[t]) return false;
  }
  return true;
}
const telOk = v => { v = so(v); return (v.length === 11 && v[2] === '9') || v.length === 10; };
const emailOk = v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && v.length <= 200;
const fmtCPF = v => so(v).replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
const fmtTel = v => { v = so(v); return v.length === 11 ? `(${v.slice(0,2)}) ${v.slice(2,7)}-${v.slice(7)}` : `(${v.slice(0,2)}) ${v.slice(2,6)}-${v.slice(6)}`; };
function idade(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  if (d.getMonth() !== +m[2] - 1) return null;
  const h = new Date();
  let a = h.getFullYear() - +m[1];
  if (h.getMonth() + 1 < +m[2] || (h.getMonth() + 1 === +m[2] && h.getDate() < +m[3])) a--;
  return a;
}

/* ── limite por IP (memória do processo; reinício zera, tudo bem) ── */
const ENVIOS = new Map();
function limiteIP(ip) {
  const agora = Date.now();
  const lista = (ENVIOS.get(ip) || []).filter(t => agora - t < 24 * 3600e3);
  const ultimos15 = lista.filter(t => agora - t < 15 * 60e3).length;
  if (ultimos15 >= 8 || lista.length >= 30) { ENVIOS.set(ip, lista); return false; }
  lista.push(agora); ENVIOS.set(ip, lista);
  if (ENVIOS.size > 5000) for (const [k, v] of ENVIOS) if (!v.some(t => agora - t < 24 * 3600e3)) ENVIOS.delete(k);
  return true;
}

/* ── Turnstile: só exige quando TURNSTILE_SECRET existir ── */
function turnstileOk(token, ip) {
  const secret = process.env.TURNSTILE_SECRET;
  if (!secret) return Promise.resolve(true);
  if (!token) return Promise.resolve(false);
  return new Promise(resolve => {
    const body = new URLSearchParams({ secret, response: String(token), remoteip: ip || '' }).toString();
    const r = https.request({ hostname: 'challenges.cloudflare.com', path: '/turnstile/v0/siteverify', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, timeout: 8000 },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(!!JSON.parse(d).success); } catch (e) { resolve(false); } }); });
    r.on('error', () => resolve(false));
    r.on('timeout', () => { r.destroy(); resolve(false); });
    r.write(body); r.end();
  });
}

/* Turma como o público pode ver: só curso, código, dias, horário e datas */
const CAMPOS_TURMA = 'id, nome, turma, dias, horario, data_ini, data_fim, status, vagas_total, vagas_ocupadas';
function turmaPublica(t) {
  const total = Number(t.vagas_total) || 0, ocup = Number(t.vagas_ocupadas) || 0;
  return {
    id: t.id, curso: t.nome || '', turma: t.turma || '', dias: t.dias || '', horario: t.horario || '',
    data_ini: t.data_ini ? String(t.data_ini instanceof Date ? t.data_ini.toISOString() : t.data_ini).slice(0, 10) : null,
    lotada: total > 0 && ocup >= total,
  };
}
async function turmaAberta(id) {
  if (!/^\d{1,9}$/.test(String(id || ''))) return null;
  const { rows } = await db.query(`SELECT ${CAMPOS_TURMA} FROM turmas WHERE id = $1`, [id]);
  const t = rows[0];
  if (!t || t.status === 'encerrada' || (t.data_fim && new Date(t.data_fim) < new Date(new Date().toDateString()))) return null;
  return t;
}

/* ═════════════ PÚBLICO (sem login) ═════════════ */

// GET /api/cadastro/turmas — turmas abertas para o link geral (só dados públicos)
router.get('/cadastro/turmas', async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT ${CAMPOS_TURMA} FROM turmas WHERE status IN ('aberta','formando')
         AND (data_fim IS NULL OR data_fim >= CURRENT_DATE) ORDER BY data_ini ASC NULLS LAST, id ASC LIMIT 60`);
    res.set('Cache-Control', 'no-store');
    res.json(rows.map(turmaPublica));
  } catch (err) { next(err); }
});

// GET /api/cadastro/turma/:id — dados públicos de uma turma (link por turma)
router.get('/cadastro/turma/:id', async (req, res, next) => {
  try {
    const t = await turmaAberta(req.params.id);
    res.set('Cache-Control', 'no-store');
    if (!t) return res.status(404).json({ error: 'Turma não disponível' });
    res.json(turmaPublica(t));
  } catch (err) { next(err); }
});

// POST /api/cadastro — envio do formulário público
router.post('/cadastro', async (req, res, next) => {
  try {
    await pronto;
    const b = req.body || {};
    const ip = String(req.ip || '').slice(0, 60);

    // isca: gente não vê esse campo; robô preenche. Responde "ok" sem gravar.
    if (txt(b.site, 200)) return res.status(201).json({ ok: true, protocolo: 'F5-' + Date.now().toString(36).toUpperCase().slice(-6) });

    if (!limiteIP(ip)) return res.status(429).json({ error: 'Muitos envios seguidos deste aparelho. Espere alguns minutos e tente de novo, ou fale com a escola no WhatsApp.' });
    if (!(await turnstileOk(b.turnstile, ip))) return res.status(400).json({ error: 'Não conseguimos confirmar que você não é um robô. Recarregue a página e tente de novo.' });

    const erros = {};
    const nome = txt(b.nome, 200);
    if (nome.split(' ').filter(Boolean).length < 2 || nome.length < 5) erros.nome = 'Digite o nome e o sobrenome.';
    if (!cpfOk(b.cpf)) erros.cpf = 'CPF inválido.';
    const nasc = String(b.data_nasc || '').slice(0, 10);
    const anos = idade(nasc);
    if (anos == null || anos < 5 || anos > 100) erros.data_nasc = 'Data de nascimento inválida.';
    if (!telOk(b.whatsapp)) erros.whatsapp = 'WhatsApp inválido.';
    const email = txt(b.email, 200).toLowerCase();
    if (!emailOk(email)) erros.email = 'E-mail inválido.';
    const cep = so(b.cep);
    if (cep && cep.length !== 8) erros.cep = 'CEP inválido.';
    const cidade = txt(b.cidade, 120);
    if (cidade.length < 2) erros.cidade = 'Informe a cidade.';
    const menor = anos != null && anos < 18;
    const resp = { nome: txt(b.resp_nome, 200), cpf: so(b.resp_cpf), par: txt(b.resp_parentesco, 40), tel: so(b.resp_whatsapp) };
    if (menor) {
      if (resp.nome.split(' ').filter(Boolean).length < 2) erros.resp_nome = 'Nome do responsável.';
      if (!cpfOk(resp.cpf)) erros.resp_cpf = 'CPF do responsável inválido.';
      else if (resp.cpf === so(b.cpf)) erros.resp_cpf = 'O CPF do responsável precisa ser diferente do aluno.';
      if (!resp.par) erros.resp_parentesco = 'Parentesco.';
      if (!telOk(resp.tel)) erros.resp_whatsapp = 'WhatsApp do responsável inválido.';
    }
    if (b.lgpd !== true) erros.lgpd = 'É preciso aceitar o uso dos dados.';

    let turma = null, origem = 'link_geral';
    const curso = txt(b.curso_interesse, 200);
    if (b.turma_id != null && b.turma_id !== '') {
      turma = await turmaAberta(b.turma_id);
      if (!turma) erros.turma_id = 'Essa turma não está mais disponível.';
      origem = b.origem === 'link_turma' ? 'link_turma' : 'link_geral';
    } else if (!curso) erros.turma_id = 'Escolha uma turma ou diga o curso que procura.';
    if (Object.keys(erros).length) return res.status(400).json({ error: 'Confira os campos destacados.', campos: erros });

    const dados = [
      turma ? turma.id : null, turma ? '' : curso, nome, fmtCPF(b.cpf), nasc, email, fmtTel(b.whatsapp),
      cep ? cep.slice(0, 5) + '-' + cep.slice(5) : '', cidade,
      menor ? resp.nome : '', menor ? fmtCPF(resp.cpf) : '', menor ? resp.par : '', menor ? fmtTel(resp.tel) : '',
      txt(b.mensagem, 500), origem, ip,
    ];

    // mesmo CPF com cadastro ainda pendente: atualiza (não duplica)
    const { rows: ja } = await db.query(
      "SELECT id, protocolo FROM pre_cadastros WHERE cpf = $1 AND situacao = 'pendente' ORDER BY id DESC LIMIT 1", [fmtCPF(b.cpf)]);
    let reg;
    if (ja.length) {
      const { rows } = await db.query(`UPDATE pre_cadastros SET turma_id=$1, curso_interesse=$2, nome=$3, cpf=$4, data_nasc=$5, email=$6,
        whatsapp=$7, cep=$8, cidade=$9, resp_nome=$10, resp_cpf=$11, resp_parentesco=$12, resp_whatsapp=$13, mensagem=$14,
        origem=$15, ip=$16, lgpd_em=NOW(), envios=envios+1, atualizado_em=NOW() WHERE id=$17 RETURNING id, protocolo`, [...dados, ja[0].id]);
      reg = rows[0];
    } else {
      const { rows } = await db.query(`INSERT INTO pre_cadastros (turma_id, curso_interesse, nome, cpf, data_nasc, email, whatsapp,
        cep, cidade, resp_nome, resp_cpf, resp_parentesco, resp_whatsapp, mensagem, origem, ip, lgpd_em)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW()) RETURNING id`, dados);
      const protocolo = 'F5-' + new Date().getFullYear() + '-' + String(rows[0].id).padStart(4, '0');
      await db.query('UPDATE pre_cadastros SET protocolo=$1 WHERE id=$2', [protocolo, rows[0].id]);
      reg = { id: rows[0].id, protocolo };
    }
    res.status(201).json({ ok: true, protocolo: reg.protocolo, atualizado: !!ja.length, turma: turma ? turmaPublica(turma) : null });
  } catch (err) { next(err); }
});

/* ═════════════ ADMIN (com login) ═════════════ */

// GET /api/pre-cadastros/contagem — número de pendentes (contador do menu)
router.get('/pre-cadastros/contagem', adminAuth, async (req, res, next) => {
  try {
    await pronto;
    const { rows } = await db.query("SELECT COUNT(*)::int AS n FROM pre_cadastros WHERE situacao = 'pendente'");
    res.json({ pendentes: rows[0].n });
  } catch (err) { next(err); }
});

// GET /api/pre-cadastros — lista (com nome da turma e aviso de CPF que já é aluno)
router.get('/pre-cadastros', adminAuth, async (req, res, next) => {
  try {
    await pronto;
    const { rows } = await db.query(`
      SELECT p.*, t.nome AS turma_curso, t.turma AS turma_nome, t.dias AS turma_dias, t.horario AS turma_horario,
             t.status AS turma_status, t.vagas_total, t.vagas_ocupadas,
             (SELECT json_agg(json_build_object('id', a.id, 'nome', a.nome, 'curso', a.curso, 'status', a.status, 'turma_id', a.turma_id) ORDER BY a.id DESC)
                FROM alunos a WHERE regexp_replace(COALESCE(a.cpf,''), '\\D', '', 'g') = regexp_replace(p.cpf, '\\D', '', 'g')
                  AND (p.aluno_id IS NULL OR a.id <> p.aluno_id)) AS ja_alunos
        FROM pre_cadastros p LEFT JOIN turmas t ON t.id = p.turma_id
       ORDER BY (p.situacao = 'pendente') DESC, p.atualizado_em DESC LIMIT 500`);
    res.json(rows);
  } catch (err) { next(err); }
});

// PUT /api/pre-cadastros/:id — o admin corrige dados antes de aprovar
router.put('/pre-cadastros/:id', adminAuth, async (req, res, next) => {
  try {
    const b = req.body || {}, sets = [], params = [];
    const campo = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if ('nome' in b) campo('nome', txt(b.nome, 200));
    if ('cpf' in b) { if (!cpfOk(b.cpf)) return res.status(400).json({ error: 'CPF inválido.' }); campo('cpf', fmtCPF(b.cpf)); }
    if ('data_nasc' in b) campo('data_nasc', idade(b.data_nasc) != null ? b.data_nasc : null);
    if ('email' in b) campo('email', txt(b.email, 200));
    if ('whatsapp' in b) campo('whatsapp', telOk(b.whatsapp) ? fmtTel(b.whatsapp) : txt(b.whatsapp, 30));
    if ('cidade' in b) campo('cidade', txt(b.cidade, 120));
    if ('turma_id' in b) campo('turma_id', /^\d+$/.test(String(b.turma_id)) ? Number(b.turma_id) : null);
    if ('obs_admin' in b) campo('obs_admin', txt(b.obs_admin, 1000));
    if (!sets.length) return res.status(400).json({ error: 'Nada para salvar.' });
    params.push(req.params.id);
    const { rows } = await db.query(`UPDATE pre_cadastros SET ${sets.join(', ')}, atualizado_em = NOW() WHERE id = $${params.length} RETURNING *`, params);
    if (!rows.length) return res.status(404).json({ error: 'Cadastro não encontrado' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// POST /api/pre-cadastros/:id/aprovar — vira aluno matriculado (uma vez só)
router.post('/pre-cadastros/:id/aprovar', adminAuth, async (req, res, next) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: pr } = await client.query('SELECT * FROM pre_cadastros WHERE id = $1 FOR UPDATE', [req.params.id]);
    const p = pr[0];
    if (!p) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Cadastro não encontrado' }); }
    if (p.situacao !== 'pendente') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Este cadastro já foi ' + (p.situacao === 'aprovado' ? 'aprovado' : 'recusado') + '.' }); }

    const b = req.body || {};
    const turmaId = /^\d+$/.test(String(b.turma_id || '')) ? Number(b.turma_id) : p.turma_id;
    let turma = null;
    if (turmaId) {
      const { rows } = await client.query('SELECT id, nome, turma FROM turmas WHERE id = $1', [turmaId]);
      turma = rows[0] || null;
      if (!turma) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Turma não encontrada.' }); }
    }
    const curso = txt(b.curso, 200) || (turma && turma.nome) || p.curso_interesse || '';
    const endereco = [p.cidade, p.cep ? 'CEP ' + p.cep : ''].filter(Boolean).join(' · ');
    const linhasObs = [`Cadastro pelo link (${p.protocolo || 'sem protocolo'}) em ${new Date(p.criado_em).toLocaleDateString('pt-BR')}.`];
    if (p.resp_nome) linhasObs.push(`Responsável: ${p.resp_nome} (${p.resp_parentesco}) · CPF ${p.resp_cpf} · WhatsApp ${p.resp_whatsapp}`);
    if (p.mensagem) linhasObs.push('Mensagem: ' + p.mensagem);
    if (b.obs) linhasObs.push(txt(b.obs, 1000));
    const statusPgto = ['pendente', 'pago', 'parcial'].includes(b.status_pagamento) ? b.status_pagamento : 'pendente';

    // mesmas colunas do POST /api/alunos (+ obs, que já existe na tabela)
    const { rows: a } = await client.query(
      'INSERT INTO alunos (nome, cpf, data_nasc, email, whatsapp, endereco, curso, turma_id, status, pagamento, valor, status_pagamento, tem_notebook, obs) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *',
      [p.nome, p.cpf, p.data_nasc, p.email, p.whatsapp, endereco, curso, turma ? turma.id : null, 'ativo',
       b.pagamento || null, b.valor === '' || b.valor == null ? null : b.valor, statusPgto, false, linhasObs.join('\n')]);
    if (turma) await client.query('UPDATE turmas SET vagas_ocupadas = vagas_ocupadas + 1 WHERE id = $1', [turma.id]);
    const { rows: up } = await client.query(
      "UPDATE pre_cadastros SET situacao='aprovado', aluno_id=$1, turma_id=$2, decidido_em=NOW(), atualizado_em=NOW() WHERE id=$3 RETURNING *",
      [a[0].id, turma ? turma.id : null, p.id]);
    await client.query('COMMIT');
    res.status(201).json({ aluno: a[0], pre_cadastro: up[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally { client.release(); }
});

// POST /api/pre-cadastros/:id/recusar — marca recusado (não apaga)
router.post('/pre-cadastros/:id/recusar', adminAuth, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      "UPDATE pre_cadastros SET situacao='recusado', motivo=$1, decidido_em=NOW(), atualizado_em=NOW() WHERE id=$2 AND situacao='pendente' RETURNING *",
      [txt((req.body || {}).motivo, 500), req.params.id]);
    if (!rows.length) return res.status(409).json({ error: 'Só dá para recusar cadastro pendente.' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// POST /api/pre-cadastros/:id/reabrir — recusado volta a pendente
router.post('/pre-cadastros/:id/reabrir', adminAuth, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      "UPDATE pre_cadastros SET situacao='pendente', decidido_em=NULL, atualizado_em=NOW() WHERE id=$1 AND situacao='recusado' RETURNING *",
      [req.params.id]);
    if (!rows.length) return res.status(409).json({ error: 'Só dá para reabrir cadastro recusado.' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

module.exports = router;
module.exports._teste = { cpfOk, telOk, idade };
