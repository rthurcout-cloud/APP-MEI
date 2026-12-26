// Banco gratuito (Neon/Postgres) no lugar do Upstash. Entende os mesmos comandos que o app já usava,
// então o resto do código não muda. Usado quando a variável DATABASE_URL existe (a Vercel cria ao conectar o Neon).
const LIMPO = '(expira IS NULL OR expira > now())';
let consultar = null, pronta = null;

function conexao() {
  if (!consultar) {
    const { neon } = require('@neondatabase/serverless');
    const sql = neon(process.env.DATABASE_URL);
    consultar = (texto, valores) => sql.query(texto, valores);
  }
  return consultar;
}
function preparar(q) {
  if (!pronta) {
    pronta = q("CREATE TABLE IF NOT EXISTS banco_horas_kv (chave text NOT NULL, campo text NOT NULL DEFAULT '', valor text NOT NULL, expira timestamptz, PRIMARY KEY (chave, campo))", [])
      .catch(e => { pronta = null; throw e; });
  }
  return pronta;
}

async function kv(comando) {
  const q = conexao();
  await preparar(q);
  const [op, ...a] = comando.map(String);
  const gravar = (chave, campo, valor) => q('INSERT INTO banco_horas_kv (chave, campo, valor) VALUES ($1,$2,$3) ON CONFLICT (chave, campo) DO UPDATE SET valor = EXCLUDED.valor, expira = NULL', [chave, campo, valor]);
  switch (op) {
    case 'GET': case 'MGET': {
      const l = await q(`SELECT chave, valor FROM banco_horas_kv WHERE chave = ANY($1::text[]) AND campo = '' AND ${LIMPO}`, [a]);
      const por = Object.fromEntries(l.map(x => [x.chave, x.valor])), r = a.map(k => (k in por ? por[k] : null));
      return { result: op === 'GET' ? r[0] : r };
    }
    case 'SET': {
      const nx = a.includes('NX', 2), ex = a.indexOf('EX', 2), seg = ex > 0 ? +a[ex + 1] : null;
      // NX: só grava se a chave não existe (ou se já venceu)
      const l = await q(`INSERT INTO banco_horas_kv AS t (chave, valor, expira) VALUES ($1,$2, now() + $3::float8 * interval '1 second')
        ON CONFLICT (chave, campo) DO UPDATE SET valor = EXCLUDED.valor, expira = EXCLUDED.expira ${nx ? 'WHERE t.expira <= now()' : ''} RETURNING chave`, [a[0], a[1], seg]);
      return { result: l.length ? 'OK' : null };
    }
    case 'MSET': {        // um comando só: grava tudo ou nada
      const chaves = a.filter((_, i) => i % 2 === 0), valores = a.filter((_, i) => i % 2 === 1);
      await q('INSERT INTO banco_horas_kv (chave, valor) SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (chave, campo) DO UPDATE SET valor = EXCLUDED.valor, expira = NULL', [chaves, valores]);
      return { result: 'OK' };
    }
    case 'INCR': {        // se já venceu, recomeça do 1
      const l = await q(`INSERT INTO banco_horas_kv AS t (chave, valor) VALUES ($1,'1') ON CONFLICT (chave, campo) DO UPDATE SET
        valor = CASE WHEN t.expira <= now() THEN '1' ELSE (t.valor::int + 1)::text END, expira = CASE WHEN t.expira <= now() THEN NULL ELSE t.expira END RETURNING valor`, [a[0]]);
      return { result: +l[0].valor };
    }
    case 'EXPIRE': await q("UPDATE banco_horas_kv SET expira = now() + $2::float8 * interval '1 second' WHERE chave = $1", [a[0], +a[1]]); return { result: 1 };
    case 'DEL': await q('DELETE FROM banco_horas_kv WHERE chave = $1', [a[0]]); return { result: 1 };
    case 'HSET': await gravar(a[0], a[1], a[2]); return { result: 1 };
    case 'HDEL': await q('DELETE FROM banco_horas_kv WHERE chave = $1 AND campo = $2', [a[0], a[1]]); return { result: 1 };
    case 'HLEN': return { result: (await q('SELECT count(*)::int AS n FROM banco_horas_kv WHERE chave = $1', [a[0]]))[0].n };
    case 'HGETALL': return { result: (await q('SELECT campo, valor FROM banco_horas_kv WHERE chave = $1', [a[0]])).flatMap(x => [x.campo, x.valor]) };
    case 'LPUSH': await gravar(a[0], String(Date.now()).padStart(15, '0') + '-' + Math.random().toString(36).slice(2, 8), a[1]); return { result: 1 };
    case 'LTRIM': await q('DELETE FROM banco_horas_kv WHERE chave = $1 AND campo NOT IN (SELECT campo FROM banco_horas_kv WHERE chave = $1 ORDER BY campo DESC LIMIT $2)', [a[0], +a[2] + 1]); return { result: 'OK' };
    default: throw new Error('comando não suportado: ' + op);
  }
}
module.exports = { kv, _usar: q => { consultar = q; pronta = null; } };   // _usar: só para teste
