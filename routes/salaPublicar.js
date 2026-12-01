// F5 Sala — publicação automática do INSTALADOR (tools/publicar.js do projeto f5-sala). Base: /api/sala/publicar
// Sem login do Google (que expira em 1 hora): o script assina cada pedido com a chave PRIVADA de publicação, que fica
// só no computador da F5 (C:\Projetos\f5-sala-chaves\publicar-privada.pem). Aqui fica apenas a chave PÚBLICA.
// Texto assinado: "f5sala-publicar|<acao>|<versao>|<instante em ms>" — vale por 5 minutos e cada assinatura só é aceita uma vez.
//   POST /instalador  { versao, ts, assin }        → { key, url }  (endereço temporário para enviar o .exe por PUT)
//   POST /confirmar   { versao, key, ts, assin }   → confere que o arquivo chegou e passa a usá-lo no botão de baixar
const express = require('express');
const crypto = require('crypto');
const { gravarConfig } = require('../lib/salaDb');
const router = express.Router();

const PUBLICA = crypto.createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAdnreV6WIeKY23z2Aa8bN2cmSLsIc3WaOTkp/V/22f5w=
-----END PUBLIC KEY-----`);
const JANELA_MS = 5 * 60 * 1000;
const usadas = new Map(); // assinatura → validade (impede reaproveitar o mesmo pedido)

function conferir(acao, b) {
  const versao = String((b && b.versao) || '');
  const ts = Number(b && b.ts);
  const assin = String((b && b.assin) || '');
  if (!/^\d+\.\d+\.\d+$/.test(versao)) return { erro: 'versão inválida' };
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > JANELA_MS) return { erro: 'pedido vencido (confira o relógio do computador)' };
  if (!assin || assin.length > 200 || usadas.has(assin)) return { erro: 'assinatura inválida' };
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(`f5sala-publicar|${acao}|${versao}|${ts}`, 'utf8'), PUBLICA, Buffer.from(assin, 'base64')); } catch {}
  if (!ok) return { erro: 'assinatura inválida' };
  const agora = Date.now();
  for (const [k, v] of usadas) if (v < agora) usadas.delete(k);
  usadas.set(assin, agora + JANELA_MS * 2);
  return { versao };
}

router.post('/instalador', async (req, res) => {
  const c = conferir('instalador', req.body);
  if (c.erro) return res.status(401).json({ error: c.erro });
  const r2 = require('../lib/r2');
  if (!r2.r2Configurado()) return res.status(503).json({ error: 'Armazenamento (R2) não configurado no servidor.' });
  const key = `sala/instalador/F5-Sala-Setup-${c.versao}.exe`;
  res.json({ ok: true, key, url: r2.presignPut(key, 3600) });
});

router.post('/confirmar', async (req, res) => {
  const c = conferir('confirmar', req.body);
  if (c.erro) return res.status(401).json({ error: c.erro });
  const key = `sala/instalador/F5-Sala-Setup-${c.versao}.exe`;
  if (String((req.body || {}).key || '') !== key) return res.status(400).json({ error: 'arquivo não confere com a versão' });
  const r2 = require('../lib/r2');
  try {
    const r = await fetch(r2.presignGet(key, 120), { method: 'GET', headers: { Range: 'bytes=0-1' } });
    if (r.status !== 200 && r.status !== 206) return res.status(409).json({ error: 'o instalador ainda não chegou ao armazenamento (' + r.status + ')' });
  } catch (e) { return res.status(502).json({ error: 'não consegui conferir o arquivo: ' + e.message }); }
  await gravarConfig('download_r2_key', key);
  console.log(`[sala] instalador ${c.versao} publicado pelo script (${key})`);
  res.json({ ok: true, key });
});

module.exports = router;
