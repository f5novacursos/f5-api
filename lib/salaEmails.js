// F5 Sala — e-mails bonitos para o cliente: "sua licença chegou" (com chave e botão de baixar), pagamento confirmado e chave de demonstração.
// HTML simples (tabelas e estilo na própria tag) para funcionar em qualquer leitor de e-mail.
const db = require('../db');
const L = require('./salaLicenca');

const API = () => process.env.SALA_PUBLIC_URL || 'https://api.f5novacursos.com.br';
const SITE = () => process.env.SALA_SITE_URL || 'https://f5sala.com.br';
const dataBR = (iso) => String(iso || '').slice(0, 10).split('-').reverse().join('/');
const esc = L.escapar;

const botao = (url, texto, secundario = false) => `<a href="${url}" style="display:inline-block;background:${secundario ? '#ffffff' : '#0e7490'};color:${secundario ? '#164e63' : '#ffffff'};border:2px solid ${secundario ? '#a5f3fc' : '#0e7490'};font:700 16px Arial,Helvetica,sans-serif;text-decoration:none;padding:14px 28px;border-radius:12px">${texto}</a>`;

function layout(titulo, corpo) {
  return `<div style="background:#f3f9fa;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#0b2b33">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #d3e6e9">
    <tr><td style="background:#0b2b33;padding:20px 30px"><span style="display:inline-block;vertical-align:middle;width:30px;height:22px;border:3px solid #ffffff;border-radius:5px;margin-right:10px;background:#0e7490"></span><span style="vertical-align:middle;font:800 24px Arial,Helvetica,sans-serif;color:#ffffff">F5 <span style="color:#67e8f9">Sala</span></span></td></tr>
    <tr><td style="padding:32px 30px 8px"><h1 style="margin:0 0 14px;font:800 28px/1.15 Arial,Helvetica,sans-serif;color:#0b2b33">${titulo}</h1>${corpo}</td></tr>
    <tr><td style="padding:12px 30px 28px;color:#64748b;font-size:12px;line-height:1.6;border-top:1px solid #e6f2f4">F5 Sala · um sistema da <a href="https://f5solucoesdigitais.com.br" style="color:#64748b">F5 Soluções Digitais</a>, João Pessoa/PB.<br>Dúvidas? Responda pela aba Suporte do programa: respondemos em até 24 horas.</td></tr>
  </table></div>`;
}
const caixaChave = (chave) => `<div style="background:#ecfeff;border:2px dashed #67e8f9;border-radius:14px;padding:20px;text-align:center;margin:20px 0"><div style="color:#164e63;font:700 12px Arial;letter-spacing:1.5px;text-transform:uppercase">Sua chave de licença</div><div style="color:#164e63;font:800 27px/1.2 'Courier New',Consolas,monospace;letter-spacing:2px;margin-top:8px;word-break:break-all">${esc(chave)}</div></div>`;
const passos = `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 6px;font-size:15px;line-height:1.5">
  <tr><td style="padding:6px 12px 6px 0;vertical-align:top"><span style="display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:50%;background:#0e7490;color:#ffffff;font:700 14px Arial">1</span></td><td style="padding:9px 0"><b>Baixe e instale</b> o F5 Sala no computador do professor.</td></tr>
  <tr><td style="padding:6px 12px 6px 0;vertical-align:top"><span style="display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:50%;background:#0e7490;color:#ffffff;font:700 14px Arial">2</span></td><td style="padding:9px 0">Ao abrir, <b>digite a chave</b> acima.</td></tr>
  <tr><td style="padding:6px 12px 6px 0;vertical-align:top"><span style="display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:50%;background:#0e7490;color:#ffffff;font:700 14px Arial">3</span></td><td style="padding:9px 0">Instale o mesmo programa nos alunos e escolha <b>“Aluno”</b>.</td></tr></table>`;

// e-mail de entrega: licença paga ou demonstração
function htmlEntrega({ cliente, lic, demo, vencimento }) {
  const nome = esc((cliente.responsavel || '').split(' ')[0] || 'tudo bem');
  const intro = demo
    ? `<p style="font-size:16px;line-height:1.55;margin:0 0 6px">Olá, ${nome}! Sua demonstração de ${L.DEMO_DIAS} dias (com até ${L.DEMO_ALUNOS} alunos) está liberada para a <b>${esc(cliente.escola)}</b>.</p>`
    : `<p style="font-size:16px;line-height:1.55;margin:0 0 6px">Olá, ${nome}! O pagamento foi confirmado e a licença da <b>${esc(cliente.escola)}</b> (sala <b>${esc(lic.sala)}</b>) já está ativa${vencimento ? ` até <b>${dataBR(vencimento)}</b>` : ''}.</p>`;
  return layout(demo ? 'Sua demonstração chegou' : 'Sua licença chegou', `${intro}${caixaChave(lic.chave)}
    <div style="text-align:center;margin:8px 0 24px">${botao(`${API()}/api/sala/licenca/download`, 'Baixar o F5 Sala')}</div>
    ${passos}
    <p style="margin:22px 0 4px;font-size:14px;color:#64748b">Guarde este e-mail: a chave é da escola e fica sempre na <a href="${SITE()}/cliente.html" style="color:#164e63;font-weight:700">Área do cliente</a>.</p>
    <div style="margin:6px 0 20px">${botao(`${SITE()}/cliente.html`, 'Abrir a Área do cliente', true)}</div>`);
}
function textoEntrega({ cliente, lic, demo, vencimento }) {
  return `${demo ? 'Demonstração liberada' : 'Licença ativa'} — ${cliente.escola} (${lic.sala})${vencimento ? ' até ' + dataBR(vencimento) : ''}.\nChave: ${lic.chave}\nBaixar: ${API()}/api/sala/licenca/download\nÁrea do cliente: ${SITE()}/cliente.html`;
}
const entrega = (dados) => L.enviarEmail({ to: dados.cliente.email, subject: dados.demo ? 'Sua demonstração do F5 Sala chegou' : 'Sua licença do F5 Sala chegou', html: htmlEntrega(dados), text: textoEntrega(dados) });

// Depois de um pagamento aplicado: o 1º pagamento manda a entrega (chave + baixar); os seguintes mandam só a confirmação
async function aposPagamento(lic, nova) {
  const { rows } = await db.query('SELECT entrega_enviada_em FROM sala_licencas WHERE id = $1', [lic.id]);
  const cliente = { escola: lic.escola, email: lic.email, responsavel: lic.responsavel };
  if (rows.length && !rows[0].entrega_enviada_em) {
    await db.query('UPDATE sala_licencas SET entrega_enviada_em = NOW() WHERE id = $1', [lic.id]);
    return entrega({ cliente, lic, demo: false, vencimento: nova });
  }
  return L.enviarEmail({
    to: lic.email, subject: 'Pagamento confirmado — F5 Sala',
    html: layout('Pagamento confirmado', `<p style="font-size:16px;line-height:1.55">Recebemos o pagamento da licença <b>${esc(lic.sala)}</b> (${esc(lic.escola)}). Ela está ativa até <b>${dataBR(nova)}</b>. Obrigado!</p><div style="margin:18px 0 20px">${botao(`${SITE()}/cliente.html`, 'Abrir a Área do cliente', true)}</div>`),
    text: `Pagamento confirmado. Licença ${lic.sala} ativa até ${dataBR(nova)}.`,
  });
}

module.exports = { entrega, aposPagamento, htmlEntrega, layout, botao, SITE };
