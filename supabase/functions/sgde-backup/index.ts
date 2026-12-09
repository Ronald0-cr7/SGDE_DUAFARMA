import { createClient } from 'npm:@supabase/supabase-js@2.57.4';

// Nunca colocar SUPABASE_SERVICE_ROLE_KEY en el frontend.
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
type BackupSnapshot = {
  revision: string;
  esquema: unknown[];
  tablas: Record<string, unknown[]>;
  archivos: unknown[];
};
const origins = (Deno.env.get('SGDE_BACKUP_ORIGINS') || '').split(',').map((s: string) => s.trim()).filter(Boolean);
const encoder = new TextEncoder();
const digest = async (data: BufferSource) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
  .map(b => b.toString(16).padStart(2, '0')).join('');
function fail(message: string, status = 400): never { throw { message, status }; }
const checked = <T>(result: { data: T; error: unknown }): NonNullable<T> => {
  if (result.error) fail('La operación de base de datos falló. Comprueba la migración y los datos.');
  return result.data as NonNullable<T>;
};

async function admin(req: Request) {
  const token = req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) fail('Sesión requerida.', 401);
  const { data: { user }, error: authError } = await db.auth.getUser(token);
  if (authError || !user?.email) fail('Sesión inválida.', 401);
  const { data, error } = await db.from('usuarios').select('username')
    .eq('auth_user_id', user.id).eq('activo', true).eq('rol', 'admin').maybeSingle();
  if (error || !data) fail('Se requiere un administrador activo.', 403);
  return { id: user.id, email: user.email, username: data.username as string };
}

async function confirmarClave(body: Record<string, unknown>, email: string, id: string) {
  const password = typeof body.password === 'string' ? body.password : '';
  if (!password || password.length > 1024) fail('Credenciales inválidas.', 401);
  const auth = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await auth.auth.signInWithPassword({ email, password });
  if (error || data.user?.id !== id) fail('Contraseña de administrador incorrecta.', 401);
  await auth.auth.signOut({ scope: 'local' });
}

const INTERNAL = 'sgde-backup-interno/';
type Metadata = { metadata?: { mimetype?: string; cacheControl?: string }; user_metadata?: Record<string, unknown> };
type Journal = {
  job_id: string; bucket: string; path: string; sha256: string; bytes: number;
  object_revision: string; rollback_path: string | null; rollback_metadata: Metadata & { sha256?: string };
};
function uploadOptions(meta: Metadata, upsert: boolean) {
  const cache = meta.metadata?.cacheControl?.match(/(?:^|max-age=)([0-9]+)/)?.[1];
  return { upsert, contentType: meta.metadata?.mimetype || 'application/octet-stream',
    ...(cache ? { cacheControl: cache } : {}), ...(meta.user_metadata ? { metadata: meta.user_metadata } : {}) };
}
async function objectRevision(bucket: string, path: string) {
  return checked(await db.rpc('sgde_backup_object_revision', { p_bucket: bucket, p_path: path }));
}
async function activeJob() {
  return checked(await db.from('sgde_backup_jobs').select('id')
    .not('data_revision', 'is', null).in('estado', ['preparando', 'revirtiendo']).maybeSingle());
}
async function job(req: Request, actor: string) {
  const id = req.headers.get('x-backup-job');
  const token = req.headers.get('x-backup-token');
  if (!id || !/^[0-9a-f-]{36}$/i.test(id) || !token || token.length > 200) fail('Sesión de restauración inválida.', 401);
  const { data, error } = await db.from('sgde_backup_jobs').select('*').eq('id', id).maybeSingle();
  if (error || !data || data.actor_id !== actor || !data.data_revision ||
      data.token_hash !== await digest(encoder.encode(token))) fail('La sesión no es válida.', 401);
  return data;
}
async function withLease<T>(id: string, recover: boolean, run: () => Promise<T>) {
  if (!checked(await db.rpc('sgde_backup_lease', { p_job: id, p_recover: recover }))) {
    fail('El trabajo está ocupado, venció o ya terminó. Comprueba su estado antes de reintentar.', 409);
  }
  try { return await run(); }
  finally { checked(await db.from('sgde_backup_jobs').update({ lease_until: null }).eq('id', id)); }
}
async function removeRollback(row: Journal) {
  if (row.rollback_path) await db.storage.from(row.bucket).remove([row.rollback_path]);
}
async function rollback(id: string, actor: string) {
  return withLease(id, true, async () => {
    const [row] = checked<Journal[]>(await db.from('sgde_backup_files').select('*').eq('job_id', id).limit(1));
    if (!row) {
      checked(await db.rpc('sgde_backup_aborted', { p_job: id, p_actor: actor }));
      return { pendiente: false };
    }
    const storage = db.storage.from(row.bucket);
    if (row.rollback_path) {
      const previous = checked<Blob>(await storage.download(row.rollback_path));
      const bytes = await previous.arrayBuffer();
      if (await digest(bytes) !== row.rollback_metadata.sha256) fail('La copia de reversión está dañada.');
      checked(await storage.upload(row.path, bytes, uploadOptions(row.rollback_metadata, true)));
      const restored = checked<Blob>(await storage.download(row.path));
      if (await digest(await restored.arrayBuffer()) !== await digest(bytes)) fail('No se pudo verificar la reversión.');
    } else if (await objectRevision(row.bucket, row.path)) {
      checked(await storage.remove([row.path]));
      if (await objectRevision(row.bucket, row.path)) fail('El objeto nuevo sigue presente tras la reversión.');
    }
    checked(await db.from('sgde_backup_files').delete().eq('job_id', id).eq('bucket', row.bucket).eq('path', row.path));
    await removeRollback(row);
    return { pendiente: true };
  });
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin') || '';
  const cors = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-backup-job, x-backup-token, x-file-bucket, x-file-sha256, x-file-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin',
  };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
  if (!origins.length || !origins.includes(origin)) return reply({ error: 'Origen no autorizado. Configura SGDE_BACKUP_ORIGINS.' }, 403);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return reply({ error: 'Método no permitido.' }, 405);
  try {
    const action = new URL(req.url).searchParams.get('action');
    const actor = await admin(req);
    if (['snapshot', 'audit', 'start', 'recover'].includes(action || '')) {
      const body = await req.json();
      await confirmarClave(body, actor.email, actor.id);
      const pending = await activeJob();
      if (action === 'recover') return reply(pending ? await rollback(pending.id, actor.username) : { pendiente: false });
      if (pending) fail('Existe una restauración pendiente. Usa Recuperar restauración pendiente para revertirla.', 409);
      if (action === 'audit') {
        const receipt = crypto.randomUUID();
        const { data, error } = await db.rpc('sgde_backup_audit', {
          p_revision: body.revision, p_actor: actor.username, p_receipt: receipt,
        });
        if (error) fail('No se pudo registrar la descarga o cambió el estado respaldado.');
        return reply({ revision: data, receipt });
      }
      if (action === 'snapshot') return reply(checked<BackupSnapshot>(await db.rpc('sgde_backup_snapshot')));
      const id = crypto.randomUUID();
      const token = crypto.randomUUID() + crypto.randomUUID();
      const { error } = await db.rpc('sgde_backup_start', {
        p_id: id, p_actor: actor.username, p_actor_id: actor.id, p_revision: body.revision,
        p_receipt: body.receipt, p_schema: body.esquema, p_users: body.usuarios,
        p_token_hash: await digest(encoder.encode(token)),
      });
      if (error) fail(error.code === '23505' ? 'Ya existe una restauración pendiente.' : error.message);
      return reply({ id, token });
    }
    const session = await job(req, actor.id);
    if (action === 'status') return reply({ estado: session.estado });
    if (action === 'cleanup') {
      if (session.estado !== 'completado') fail('El trabajo sigue activo.', 409);
      const rows = checked<Journal[]>(await db.from('sgde_backup_files').select('*').eq('job_id', session.id)
        .not('rollback_path', 'is', null).limit(20));
      for (const row of rows) {
        if (!row.rollback_path?.startsWith(`${INTERNAL}${session.id}/`)) fail('Ruta temporal inválida.');
        checked(await db.storage.from(row.bucket).remove([row.rollback_path]));
        checked(await db.from('sgde_backup_files').update({ rollback_path: null, rollback_metadata: null })
          .eq('job_id', session.id).eq('bucket', row.bucket).eq('path', row.path));
      }
      return reply({ pendiente: rows.length === 20 });
    }
    if (action === 'rollback') {
      if (session.estado === 'completado' || session.estado === 'revertido') return reply({ estado: session.estado, pendiente: false });
      return reply(await rollback(session.id, actor.username));
    }
    if (action === 'upload') {
      const bucket = req.headers.get('x-file-bucket') || '';
      const hash = req.headers.get('x-file-sha256') || '';
      let info;
      try { info = JSON.parse(decodeURIComponent(req.headers.get('x-file-info') || '%7B%7D')); }
      catch { fail('Metadatos de archivo inválidos.'); }
      const path = info.path;
      if (!['repositorios', 'documentos'].includes(bucket) || !/^[a-f0-9]{64}$/.test(hash) ||
          typeof path !== 'string' || path.length > 1024 || path.startsWith(INTERNAL) ||
          path.includes(String.fromCharCode(92)) || path.split('/').some(p => !p || p === '.' || p === '..')) fail('Archivo o ruta inválidos.');
      if (Number(req.headers.get('content-length')) > 50_000_000) fail('El archivo supera 50 MB.', 413);
      const bytes = await req.arrayBuffer();
      if (bytes.byteLength > 50_000_000) fail('El archivo supera 50 MB.', 413);
      if (await digest(bytes) !== hash) fail('El contenido del archivo no coincide con su huella de integridad.');
      return reply(await withLease(session.id, false, async () => {
        const storage = db.storage.from(bucket);
        const existing = await objectRevision(bucket, path);
        let rollbackPath = null;
        let rollbackMetadata: Journal['rollback_metadata'] = {};
        if (existing) {
          rollbackMetadata = checked<Metadata>(await db.rpc('sgde_backup_storage_metadata', { p_bucket: bucket, p_path: path }));
          const previous = checked<Blob>(await storage.download(path));
          if (previous.size > 50_000_000) fail('Un objeto actual supera el límite del respaldo preventivo.');
          rollbackPath = `${INTERNAL}${session.id}/${crypto.randomUUID()}`;
          const oldBytes = await previous.arrayBuffer();
          rollbackMetadata.sha256 = await digest(oldBytes);
          checked(await storage.upload(rollbackPath, oldBytes, uploadOptions(rollbackMetadata, false)));
          const copy = checked<Blob>(await storage.download(rollbackPath));
          if (await digest(await copy.arrayBuffer()) !== rollbackMetadata.sha256) {
            await storage.remove([rollbackPath]);
            fail('No se pudo verificar la copia de reversión.');
          }
        }
        if (await objectRevision(bucket, path) !== existing) {
          if (rollbackPath) await storage.remove([rollbackPath]);
          fail('El objeto cambió durante la restauración.');
        }
        // El diario se escribe antes de modificar el destino.
        const row: Journal = { job_id: session.id, bucket, path, sha256: hash, bytes: bytes.byteLength,
          object_revision: 'pendiente', rollback_path: rollbackPath, rollback_metadata: rollbackMetadata };
        const { error } = await db.from('sgde_backup_files').insert(row);
        if (error) { await removeRollback(row); fail('No se pudo registrar el objeto o la ruta está duplicada.'); }
        checked(await storage.upload(path, bytes, uploadOptions(info, !!existing)));
        const revision = await objectRevision(bucket, path);
        const stored = checked<Blob>(await storage.download(path));
        if (!revision || await objectRevision(bucket, path) !== revision ||
            await digest(await stored.arrayBuffer()) !== hash) fail('No se pudo verificar el archivo almacenado.');
        checked(await db.from('sgde_backup_files').update({ object_revision: revision })
          .eq('job_id', session.id).eq('bucket', bucket).eq('path', path));
        return { bucket, path, sha256: hash, bytes: bytes.byteLength };
      }));
    }
    if (action === 'commit') {
      const body = await req.json();
      if (!Array.isArray(body.archivos)) fail('Lista de archivos inválida.');
      return reply(await withLease(session.id, false, async () => {
        const { data, error } = await db.rpc('sgde_backup_restore', {
          p_job: session.id, p_tablas: body.tablas, p_esquema: body.esquema, p_archivos: body.archivos,
        });
        if (error) fail(error.message || 'La transacción de registros fue revertida.');
        return data;
      }));
    }
    fail('Operación desconocida.');
  } catch (err) {
    const error = err as { status?: number; message?: string };
    // Nunca devolver objetos de base de datos ni registrar credenciales.
    return reply({ error: error.status ? error.message : 'No se pudo completar la operación. Revisa el servicio de respaldo.' }, error.status || 500);
  }
});
