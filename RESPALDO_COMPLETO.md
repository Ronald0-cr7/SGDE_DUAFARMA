# Respaldo y restauración de SGDE DUA FARMA

Los controles están en **Repositorios** y requieren una cuenta de administrador activa y su contraseña actual de Supabase Auth.

## Instalación en Supabase

1. Usa primero un proyecto de pruebas. Aplica el esquema y las migraciones actuales del SGDE, incluida la configuración de Supabase Auth y RLS. Comprueba que los buckets privados `repositorios` y `documentos` existen.
2. Ejecuta [sql/respaldo_completo.sql](sql/respaldo_completo.sql) en SQL Editor. Actualiza las tablas de control existentes, instala los RPC del rol de servicio y agrega las políticas de mantenimiento. El prefijo `sgde-backup-interno/` de ambos buckets queda reservado para el módulo.
3. Vincula el proyecto y despliega la función desde esta carpeta. Sustituye la referencia y los orígenes por los de tu entorno, sin barra final.

   ```powershell
   supabase link --project-ref TU_REFERENCIA
   supabase secrets set SGDE_BACKUP_ORIGINS="https://tu-dominio.example,http://localhost:5500"
   supabase functions deploy sgde-backup
   ```

4. La función usa `SUPABASE_URL`, `SUPABASE_ANON_KEY` y `SUPABASE_SERVICE_ROLE_KEY` en su entorno. Mantén la clave de servicio en Supabase. Conserva la configuración de `supabase/config.toml`. La función verifica el JWT con Auth y comprueba el rol en cada solicitud.
5. Publica `html/repositorios.html`, `js/respaldoCompleto.js` y `js/backupZip.js` junto con el sitio. Usa Chrome o Edge con HTTPS o localhost para guardar el ZIP directamente en disco.

## Descargar copia de seguridad

El ZIP v4 contiene las diez tablas operativas de SGDE, incluidos perfiles, roles e historial de auditoría, además de los objetos activos de ambos buckets, incluso los que carecen de referencias en las tablas. Conserva UUID, enlaces, jerarquías, rutas y metadatos. Las cantidades numéricas de PostgreSQL se exportan como texto para preservar su precisión.

El manifiesto `sgde.json` incluye el esquema, el inventario, los conteos y los SHA-256. `sgde.sha256` verifica el manifiesto y `datos/` contiene el JSON de cada tabla. Los archivos referenciados se organizan para su consulta y `archivos-fisicos/` contiene los archivos sin referencia. El manifiesto conserva la ruta exacta de cada objeto de Storage, incluida la de los archivos organizados bajo un nombre diferente dentro del ZIP. Guarda el ZIP en un lugar privado.

Si un registro apunta a un objeto ausente o cambia el estado durante la descarga, el flujo informa del problema. El respaldo preventivo de una restauración puede documentar referencias ya rotas en `referencias_faltantes` y guardar todos los objetos presentes. Ese ZIP preventivo documenta el estado previo y se rechaza como origen de una restauración completa.

## Restaurar copia de seguridad

1. Coordina una ventana de mantenimiento. Detén las escrituras con credenciales de servicio o procesos externos durante la operación. El flujo limita el acceso de los clientes normales a Storage mientras se aplica o revierte un trabajo.
2. Elige un ZIP y revisa el resumen. Confirma con tu contraseña actual y elige el destino del ZIP preventivo. La función exige que se registre el respaldo preventivo y que su revisión siga vigente antes de abrir el trabajo.
3. Los UUID de Supabase Auth referenciados deben existir en el proyecto destino. También se requiere que la copia conserve activo como administrador al usuario que inicia la restauración. En una migración entre proyectos, prepara previamente las cuentas con los UUID originales mediante un procedimiento administrativo separado. Las contraseñas, sesiones, tokens y las tablas técnicas de respaldo quedan fuera del ZIP.
4. Storage se restaura por bucket y ruta original. Los objetos que ya ocupan esas rutas se guardan temporalmente y se verifica su copia antes de reemplazarlos. El módulo vuelve a leer cada objeto restaurado para comprobar el SHA-256. Los objetos que solo existen en el destino se conservan.
5. PostgreSQL restaura las tablas en una transacción, verifica claves y relaciones y añade el evento `RESTORE` a `log_auditoria`. Conserva el evento `BACKUP` preventivo. Después se eliminan las copias temporales del trabajo completado y se solicita iniciar sesión nuevamente.
6. Ante un fallo confirmado, el módulo intenta revertir los cambios de Storage mediante el diario de `sgde_backup_files`. Si se cierra el navegador o falla la conexión, usa **Recuperar restauración pendiente** con una cuenta de administrador. Esta opción revierte el trabajo pendiente aun cuando su token haya vencido. Si la solicitud anterior dejó un bloqueo de ejecución, espera hasta diez minutos y vuelve a pulsar el botón. Un trabajo confirmado queda fuera de la reversión.

Los metadatos de aplicación se restauran con los registros. El módulo conserva en el ZIP los metadatos originales de Storage y vuelve a enviar el tipo MIME, el tiempo de caché y los metadatos personalizados. Supabase controla el propietario, las fechas internas, las versiones y los ETags de nuevos objetos. El módulo escribe archivos mediante la API de Storage. [Esquema de Storage](https://supabase.com/docs/guides/storage/schema/design) · [Opciones de carga](https://supabase.com/docs/reference/javascript/file-buckets-upload).

Se aceptan también los respaldos completos anteriores v2 y v3 si coinciden con el esquema vigente. Los ZIP antiguos de biblioteca son parciales y se rechazan. El módulo admite hasta 50 MB por objeto y el ZIP clásico tiene un límite inferior a 4 GB y de hasta 65 534 entradas. La restauración lee el ZIP en memoria. Reserva espacio adicional para la copia temporal de los objetos reemplazados. Si una interrupción deja temporales de un trabajo confirmado o revertido, revisa su identificador en `sgde_backup_jobs` antes de limpiar su prefijo mediante la API de Storage.

## Verificación

Desde la raíz del proyecto:

```powershell
npm ci --prefix .test-tools --ignore-scripts --no-audit --no-fund
node pruebas/validar-respaldo-completo.cjs
node pruebas/validar-respaldo-frontend.cjs
node --disable-warning=ExperimentalWarning pruebas/validar-respaldo-servidor.cjs
node pruebas/validar-kardex-actas.cjs
```

Las pruebas locales usan PostgreSQL embebido (PGlite), un navegador simulado y un cliente Storage simulado. Verifican los registros y sus relaciones, el ZIP y sus hashes, las rutas originales, los objetos sin referencia y la reversión ante fallos. En Supabase de pruebas, carga un documento y un archivo de repositorio anidado, agrega un objeto sin referencia, descarga y valida la copia, cambia los objetos y los registros, y restaura. Compara UUID, rutas, conteos y SHA-256, y revisa los eventos `BACKUP` y `RESTORE`. Repite interrumpiendo una restauración con un objeto reemplazado y comprueba que **Recuperar restauración pendiente** devuelve los bytes anteriores.
