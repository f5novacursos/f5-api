// F5 Sala — entrar/cadastrar com o Google. O navegador manda o "credential" (token do Google); aqui conferimos com o Google que ele é
// verdadeiro, que foi emitido para o app da F5 (aud) e que o e-mail está verificado. Mesmo ID de cliente usado no resto do sistema F5.
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '163041222391-rmnha7n1jcni0nu19bflgvpq6f6ufm0j.apps.googleusercontent.com';

async function verificar(credential) {
  if (!credential || typeof credential !== 'string' || credential.length > 4000) return null;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 7000);
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential), { signal: ctl.signal });
    const p = await r.json().catch(() => ({}));
    const ok = r.ok && p.aud === CLIENT_ID && String(p.email_verified) === 'true' && p.email && p.sub;
    return ok ? { email: String(p.email).trim().toLowerCase(), nome: String(p.name || '').trim(), sub: String(p.sub) } : null;
  } catch { return null; } finally { clearTimeout(t); }
}

module.exports = { CLIENT_ID, verificar };
