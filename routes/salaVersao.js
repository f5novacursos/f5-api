// F5 Sala — entrega das atualizações do programa do professor.
// As versões ficam em data/sala/<versao>/ (app.asar, app.asar.sig, versao.json) e data/sala/latest.json aponta a mais nova.
// Quem confere a ASSINATURA é o computador do professor (atualizador do Windows), então este servidor só entrega arquivos:
// mesmo que alguém trocasse um arquivo aqui, ele seria recusado lá por não ter a assinatura da F5.
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const PASTA = process.env.SALA_DATA || path.join(__dirname, '..', 'data', 'sala'); // SALA_DATA só para testes
const ARQUIVOS = new Set(['app.asar', 'app.asar.sig', 'versao.json']);

// GET /api/sala/versao  → { versao, sha256, tamanho, dependencias, publicadoEm, novidades: [...] }
router.get('/versao', (req, res) => {
  try {
    const latest = JSON.parse(fs.readFileSync(path.join(PASTA, 'latest.json'), 'utf8'));
    res.setHeader('Cache-Control', 'no-store');
    res.json(latest);
  } catch {
    res.status(404).json({ error: 'Nenhuma versão publicada ainda.' });
  }
});

// Proteção do pacote (auditoria 18/11): o app.asar só sai para quem mostra um RECIBO de licença assinado por este servidor
// (cabeçalho x-f5sala-recibo = base64 do JSON {dados,sig}) ou o token das instalações internas da F5 (x-f5sala-interno = SALA_TOKEN_INTERNO).
// Liga com SALA_PACOTE_PROTEGIDO=1 no Coolify DEPOIS que os professores estiverem numa versão que manda o recibo (1.0.0+).
const crypto = require('crypto');
const L = require('../lib/salaLicenca');
const RECIBO_TOLERANCIA_DIAS = 30; // recibo vencido há até 30 dias ainda baixa a atualização (quem está offline/atrasado)
async function podeBaixar(req) {
  const interno = process.env.SALA_TOKEN_INTERNO;
  const tok = String(req.get('x-f5sala-interno') || '');
  if (interno && tok.length === interno.length && crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(interno))) return true;
  const bruto = String(req.get('x-f5sala-recibo') || '');
  if (!bruto || bruto.length > 20000) return false;
  try {
    const rec = JSON.parse(Buffer.from(bruto, 'base64').toString('utf8'));
    if (!rec || typeof rec.dados !== 'string' || typeof rec.sig !== 'string') return false;
    const pub = crypto.createPublicKey(await L.chavePublica());
    if (!crypto.verify(null, Buffer.from(rec.dados, 'utf8'), pub, Buffer.from(rec.sig, 'base64'))) return false;
    const d = JSON.parse(rec.dados);
    if (d.estado === 'suspenso') return false;
    const ate = new Date(d.valido_ate);
    return !isNaN(ate) && ate.getTime() + RECIBO_TOLERANCIA_DIAS * L.DIA > Date.now();
  } catch { return false; }
}

// GET /api/sala/pacote/0.9.23/app.asar
router.get('/pacote/:versao/:arquivo', async (req, res) => {
  const { versao, arquivo } = req.params;
  if (!/^\d+\.\d+\.\d+$/.test(versao) || !ARQUIVOS.has(arquivo)) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  if (arquivo === 'app.asar' && process.env.SALA_PACOTE_PROTEGIDO === '1' && !(await podeBaixar(req))) {
    return res.status(403).json({ error: 'Atualização disponível só para escolas com licença ativa do F5 Sala.' });
  }
  const caminho = path.join(PASTA, versao, arquivo);
  if (!caminho.startsWith(PASTA + path.sep) || !fs.existsSync(caminho)) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  res.setHeader('Cache-Control', arquivo === 'app.asar' ? 'private, no-store' : 'public, max-age=3600');
  res.sendFile(caminho);
});

module.exports = router;
