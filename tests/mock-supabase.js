// Tiny local stand-in for Supabase's REST layer, for testing only (NOT part of the deployed app).
// It maps /rest/v1/rpc/<fn> and /rest/v1/<table> onto a local Postgres, always as the `anon` role,
// and serves index.html with the Supabase URL filled in. Realtime is not emulated (the page polls).
// Run:  NODE_PATH=<dir with pg + @supabase/supabase-js> node tests/mock-supabase.js
const http = require('http'), fs = require('fs'), path = require('path');
const { Pool } = require('pg');
const pool = new Pool({ host: process.env.PGHOST || '/tmp', port: +(process.env.PGPORT || 54329), user: 'postgres', database: 'postgres' });
const PORT = +(process.env.PORT || 54321);
const ROOT = path.join(__dirname, '..');
const UMD = require.resolve('@supabase/supabase-js/dist/umd/supabase.js');
const ident = s => { if (/^[a-z_][a-z0-9_]*$/i.test(s)) return s; throw new Error('bad identifier'); };

async function asAnon(fn) {
  const c = await pool.connect();
  try { await c.query('begin'); await c.query('set local role anon'); const r = await fn(c); await c.query('commit'); return r; }
  catch (e) { await c.query('rollback').catch(() => {}); throw e; }
  finally { c.release(); }
}
function body(req) { return new Promise(r => { let b = ''; req.on('data', d => b += d); req.on('end', () => r(b ? JSON.parse(b) : {})); }); }
function send(res, code, obj, type) {
  res.writeHead(code, { 'content-type': type || 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' });
  res.end(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
}
const fail = (res, e) => send(res, e.code === '42501' ? 401 : 400, { code: e.code, message: e.message, details: e.detail || null, hint: e.hint || null });

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') return send(res, 200, '');
    if (u.pathname === '/' || u.pathname === '/index.html') {
      const h = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
        .replace("SUPABASE_URL: ''", `SUPABASE_URL: 'http://localhost:${PORT}'`)
        .replace("SUPABASE_ANON_KEY: ''", "SUPABASE_ANON_KEY: 'test-anon-key'")
        .replace('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2', '/supabase.js')
        .replace(/<link[^>]*fonts\.(googleapis|gstatic)[^>]*>/g, '');
      return send(res, 200, h, 'text/html');
    }
    if (u.pathname === '/supabase.js') return send(res, 200, fs.readFileSync(UMD), 'application/javascript');
    let m = u.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (m) {
      const args = await body(req), fn = ident(m[1]);
      const out = await asAnon(async c => {
        const meta = await c.query(`select p.proargnames n, array(select format_type(t,null) from unnest(p.proargtypes) t) t from pg_proc p join pg_namespace s on s.oid=p.pronamespace where s.nspname='public' and p.proname=$1`, [fn]);
        if (!meta.rows.length) throw Object.assign(new Error('function not found'), { code: '42883' });
        const { n, t } = meta.rows[0], vals = [], parts = [];
        (n || []).forEach((name, i) => {
          if (name in args) { vals.push(Array.isArray(args[name]) && /\[\]$/.test(t[i]) ? '{' + args[name].join(',') + '}' : typeof args[name] === 'object' && args[name] !== null ? JSON.stringify(args[name]) : args[name]); parts.push(`${ident(name)} => $${vals.length}::${t[i]}`); }
        });
        const r = await c.query(`select public.${fn}(${parts.join(',')}) as v`, vals);
        return r.rows[0].v;
      });
      return send(res, 200, JSON.stringify(out === undefined ? null : out));
    }
    m = u.pathname.match(/^\/rest\/v1\/(\w+)$/);
    if (m) {
      const t = ident(m[1]);
      if (req.method === 'GET') {
        const ord = (u.searchParams.get('order') || '').split(',').filter(Boolean).map(o => { const [c, d] = o.split('.'); return `${ident(c)} ${d === 'asc' ? 'asc' : 'desc'}`; });
        const lim = parseInt(u.searchParams.get('limit') || '1000', 10);
        const rows = await asAnon(c => c.query(`select * from public.${t}${ord.length ? ' order by ' + ord.join(',') : ''} limit ${lim}`));
        return send(res, 200, rows.rows);
      }
      const b = await body(req), k = Object.keys(b);
      await asAnon(c => {
        if (req.method === 'POST') return c.query(k.length ? `insert into public.${t}(${k.map(ident).join(',')}) values (${k.map((_, i) => '$' + (i + 1)).join(',')})` : `insert into public.${t} default values`, k.map(x => b[x]));
        if (req.method === 'DELETE') return c.query(`truncate public.${t}`);
        return c.query(`update public.${t} set ${k.map((x, i) => ident(x) + '=$' + (i + 1)).join(',')}`, k.map(x => b[x]));
      });
      return send(res, 200, []);
    }
    send(res, 404, { message: 'not found' });
  } catch (e) { fail(res, e); }
}).listen(PORT, () => console.log('mock supabase on', PORT));
