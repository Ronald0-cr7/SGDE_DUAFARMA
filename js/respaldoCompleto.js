// Copia de datos de la aplicación. Requiere la función sgde-backup y su SQL.
// Las claves privilegiadas permanecen en Supabase, nunca en este archivo.
(function () {
    'use strict';
    const TABLAS = ['usuarios','productos','recepciones','recepcion_detalle','kardex_movimientos',
        'documentos','log_auditoria','repositorios','carpetas','archivos_repositorio'];
    const MAGIC = new TextEncoder().encode('SGDEBK02');
    let ocupado = false;
    const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
        .map(b => b.toString(16).padStart(2, '0')).join('');
    function progreso(texto) {
        const el = document.getElementById('rp-backup-estado');
        if (el) el.textContent = texto;
    }
    function bloquear(valor) {
        ocupado = valor;
        ['btn-crear-backup','btn-restaurar-backup','btn-recuperar-backup'].forEach(id => {
            const boton = document.getElementById(id);
            if (boton) boton.disabled = valor;
        });
    }
    function requisitos() {
        if (!exigirAdminRepositorio()) return false;
        if (!window.crypto?.subtle || typeof JSZip === 'undefined') {
            throw new Error('Abre el sistema mediante HTTPS o localhost y comprueba que cargó el componente ZIP.');
        }
        return true;
    }
    function pedirSecreto(titulo, explicacion, elegirDestino) {
        return new Promise(resolve => {
            const dialog = document.createElement('dialog');
            dialog.style.cssText = 'width:min(480px,95vw);border:1px solid #666;border-radius:12px;padding:24px';
            const form = document.createElement('form'); form.method = 'dialog';
            const heading = document.createElement('h3'); heading.textContent = titulo;
            const help = document.createElement('p'); help.textContent = explicacion;
            const label = document.createElement('label'); label.textContent = 'Contraseña';
            const input = document.createElement('input'); input.type = 'password'; input.required = true;
            input.autocomplete = 'current-password'; input.className = 'form-control mb-3';
            label.appendChild(input);
            form.append(heading, help, label);
            const cancelar = document.createElement('button'); cancelar.type = 'button'; cancelar.textContent = 'Cancelar';
            cancelar.className = 'btn btn-secondary mr-2'; cancelar.onclick = () => dialog.close();
            const aceptar = document.createElement('button'); aceptar.type = 'submit'; aceptar.textContent = 'Continuar';
            aceptar.className = 'btn btn-success'; form.append(cancelar, aceptar); dialog.appendChild(form);
            let resultado = null;
            form.addEventListener('submit', e => {
                e.preventDefault();
                const inputValue = input.value;
                resultado = elegirDestino ? elegirDestino().then(handle => ({password: inputValue, handle})) : input.value;
                dialog.close();
            });
            dialog.addEventListener('close', () => {
                input.value = '';
                dialog.remove(); resolve(resultado);
            }, { once: true });
            document.body.appendChild(dialog); dialog.showModal(); input.focus();
        });
    }
    async function api(action, body, sesion, headers = {}) {
        const client = window.supabaseClient;
        const { data: { session }, error } = await client.auth.getSession();
        if (error || !session) throw new Error('Vuelve a iniciar sesión para continuar.');
        const base = client.supabaseUrl;
        const response = await fetch(`${base}/functions/v1/sgde-backup?action=${action}`, {
            method: 'POST', headers: {
                apikey: client.supabaseKey,
                Authorization: `Bearer ${session.access_token}`,
                ...(body instanceof Blob ? { 'Content-Type': body.type || 'application/octet-stream' } : { 'Content-Type': 'application/json' }),
                ...(sesion ? { 'x-backup-job': sesion.id, 'x-backup-token': sesion.token } : {}), ...headers,
            }, body: body instanceof Blob ? body : JSON.stringify(body),
        }).catch(() => { throw new Error('No se pudo contactar al servicio de respaldo. Comprueba la conexión y la instalación de la función sgde-backup.'); });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `El servicio de respaldo respondió ${response.status}. Comprueba su instalación.`);
        return data;
    }
    async function clave(password, salt) {
        const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
            material, { name: 'AES-GCM', length: 256 }, false, ['encrypt','decrypt']);
    }
    async function descifrar(file, password) {
        const data = new Uint8Array(await file.arrayBuffer());
        if (data.length < 52 || !MAGIC.every((b, i) => data[i] === b)) {
            throw new Error('Selecciona una copia completa .sgde. Los ZIP antiguos solo contienen la biblioteca y no se pueden usar como copia completa.');
        }
        const key = await clave(password, data.slice(8,24));
        try {
            return await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(24,36), additionalData: MAGIC }, key, data.slice(36));
        } catch (_) { throw new Error('Contraseña de la copia incorrecta o archivo dañado. No se modificó ningún registro.'); }
    }
    function validar(m, zip) {
        if (!m || m.formato !== 'SGDE_DUAFARMA_COMPLETO' || ![2, 3, 4].includes(m.version) ||
            !m.tablas || !Array.isArray(m.esquema) || !Array.isArray(m.archivos) ||
            Object.keys(m.tablas).length !== TABLAS.length || TABLAS.some(t => !Array.isArray(m.tablas[t]))) {
            throw new Error('La copia no contiene los diez conjuntos de registros requeridos.');
        }
        const rutas = new Set();
        const entradas = new Set();
        for (const f of m.archivos) {
            const id = `${f.bucket}/${f.path}`;
            if (!['repositorios','documentos'].includes(f.bucket) || typeof f.path !== 'string' || f.path.length > 1024 || f.path.startsWith('sgde-backup-interno/') ||
                /[\\\x00-\x1f]/.test(f.path) || f.path.split('/').some(p => !p || p === '.' || p === '..') ||
                !(m.version === 2 ? /^archivos\/[0-9]+$/.test(f.zip_path) :
                    /^(repositorios|documentos|archivos-fisicos)\/(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\\x00]+$/.test(f.zip_path)) || !/^[a-f0-9]{64}$/.test(f.sha256) ||
                !Number.isSafeInteger(f.bytes) || f.bytes < 0 || f.bytes > 50000000 ||
                rutas.has(id) || entradas.has(f.zip_path) || !zip.file(f.zip_path)) {
                throw new Error('La lista de archivos está incompleta, duplicada o tiene un formato inválido.');
            }
            rutas.add(id); entradas.add(f.zip_path);
        }
        for (const [tabla, campo, bucket] of [['documentos','archivo_path','documentos'], ['archivos_repositorio','storage_path','repositorios']]) {
            for (const r of m.tablas[tabla]) {
                if (r[campo] != null && !rutas.has(`${bucket}/${r[campo]}`)) throw new Error(`Falta un archivo de ${tabla}.`);
            }
        }
    }
    function segmento(valor) {
        const limpio = String(valor || 'Sin nombre').normalize('NFC')
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 100);
        return !limpio || /^\.+$/.test(limpio) ? 'Sin nombre' :
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(limpio) ? `_${limpio}` : limpio;
    }
    function organizar(tablas) {
        const usadas = new Set();
        function unica(ruta) {
            let resultado = ruta; let n = 2;
            const punto = ruta.lastIndexOf('.');
            const extension = punto > ruta.lastIndexOf('/') ? ruta.slice(punto) : '';
            const base = extension ? ruta.slice(0, punto) : ruta;
            while (usadas.has(resultado.toLowerCase())) resultado = `${base} (${n++})${extension}`;
            usadas.add(resultado.toLowerCase()); return resultado;
        }
        const repos = new Map(tablas.repositorios.map(r => [String(r.id), unica(`repositorios/${segmento(r.nombre)}`)]));
        const carpetas = new Map(tablas.carpetas.map(c => [String(c.id), c]));
        const rutas = new Map();
        function carpeta(id, visitadas = new Set()) {
            id = String(id);
            if (rutas.has(id)) return rutas.get(id);
            const c = carpetas.get(id);
            if (!c || visitadas.has(id)) throw new Error('La jerarquía de carpetas es inválida.');
            visitadas.add(id);
            const padre = c.carpeta_padre_id ? carpeta(c.carpeta_padre_id, visitadas) : repos.get(String(c.repositorio_id));
            if (!padre) throw new Error('Falta el repositorio de una carpeta.');
            const ruta = unica(`${padre}/${segmento(c.nombre)}`);
            rutas.set(id, ruta); return ruta;
        }
        tablas.carpetas.forEach(c => carpeta(c.id));
        const archivos = new Map();
        for (const a of tablas.archivos_repositorio) {
            const padre = a.carpeta_id ? carpeta(a.carpeta_id) : repos.get(String(a.repositorio_id));
            if (!padre) throw new Error('Falta el repositorio de un archivo.');
            let nombre = segmento(a.nombre || a.nombre_original);
            const ext = segmento(a.extension || '').replace(/^\./, '');
            if (a.extension && !nombre.toLowerCase().endsWith(`.${ext.toLowerCase()}`)) nombre += `.${ext}`;
            const key = `repositorios/${a.storage_path}`;
            if (!archivos.has(key)) archivos.set(key, unica(`${padre}/${nombre}`));
        }
        const categorias = new Map();
        for (const d of tablas.documentos) {
            const categoria = d.categoria || 'Sin categoría';
            if (!categorias.has(categoria)) categorias.set(categoria, unica(`documentos/${segmento(categoria)}`));
            if (!d.archivo_path) continue;
            const key = `documentos/${d.archivo_path}`;
            if (!archivos.has(key)) archivos.set(key, unica(`${categorias.get(categoria)}/${segmento(d.archivo_nombre || d.nombre)}`));
        }
        return { archivos, directorios: [...repos.values(), ...rutas.values(), ...categorias.values()] };
    }
    function elegirZIP(prefijo) {
        if (!window.showSaveFilePicker) return Promise.reject(new Error('Abre el sistema en Chrome o Edge para guardar el ZIP.'));
        return window.showSaveFilePicker({
            suggestedName: `${prefijo}_SGDE_${new Date().toISOString().replace(/[:.]/g, '-')}.zip`,
            types: [{ description: 'Copia de seguridad ZIP', accept: { 'application/zip': ['.zip'] } }],
        });
    }
    async function guardarZIP(handle, credenciales, preventivo = false) {
        progreso('Leyendo registros e inventario de Storage…');
        const snapshot = await api('snapshot', credenciales);
        const organizacion = organizar(snapshot.tablas);
        const writer = await handle.createWritable();
        let cerrado = false;
        try {
            const zip = new BackupZip(writer);
            const archivos = [];
            const referencias_faltantes = [];
            for (const directorio of organizacion.directorios) await zip.agregar(`${directorio}/`, new Uint8Array());
            for (const [i, f] of snapshot.archivos.entries()) {
                progreso(`Descargando archivo ${i + 1} de ${snapshot.archivos.length}…`);
                if (preventivo && f.storage_record === null) {
                    referencias_faltantes.push({ bucket: f.bucket, path: f.path });
                    continue;
                }
                const { data, error } = await supabaseClient.storage.from(f.bucket).download(f.path);
                if (error || !data) throw new Error(`No se pudo respaldar ${f.bucket}/${f.path}.`);
                if (data.size > 50000000) throw new Error(`El archivo ${f.path} supera 50 MB.`);
                const bytes = await data.arrayBuffer();
                const zip_path = organizacion.archivos.get(`${f.bucket}/${f.path}`) ||
                    `archivos-fisicos/${f.bucket}/${i}/${segmento(f.path.split('/').at(-1))}`;
                await zip.agregar(zip_path, bytes);
                archivos.push({ ...f, zip_path, bytes: bytes.byteLength,
                    tipo_mime: f.metadata?.mimetype || data.type, sha256: await hash(bytes) });
            }
            const tablas_integridad = {};
            for (const tabla of TABLAS) {
                const json = JSON.stringify(snapshot.tablas[tabla], null, 2);
                tablas_integridad[tabla] = { registros: snapshot.tablas[tabla].length,
                    sha256: await hash(new TextEncoder().encode(json)) };
                await zip.agregar(`datos/${tabla}.json`, json);
            }
            const cantidad_registros = TABLAS.reduce((n, t) => n + tablas_integridad[t].registros, 0);
            const manifiesto = JSON.stringify({ formato: 'SGDE_DUAFARMA_COMPLETO', version: 4,
                creado_en: new Date().toISOString(), tablas: snapshot.tablas, esquema: snapshot.esquema,
                archivos, cantidad_archivos: archivos.length, cantidad_registros, tablas_integridad, referencias_faltantes });
            await zip.agregar('sgde.json', manifiesto);
            await zip.agregar('sgde.sha256', await hash(new TextEncoder().encode(manifiesto)));
            progreso('Comprobando que la información se mantuvo estable…');
            const final = await api('snapshot', credenciales);
            if (final.revision !== snapshot.revision) throw new Error('Hubo cambios durante la copia. Vuelve a intentarlo en una ventana de mantenimiento.');
            await zip.cerrar();
            cerrado = true;
            const audit = await api('audit', { ...credenciales, revision: snapshot.revision });
            progreso(`ZIP guardado: ${cantidad_registros} registros y ${archivos.length} archivos.`);
            return audit;
        } finally {
            if (!cerrado) await writer.abort().catch(() => {});
        }
    }
    async function crear() {
        if (ocupado) return;
        try {
            if (!requisitos()) return;
            bloquear(true);
            const handle = await elegirZIP('respaldo_completo');
            const password = await pedirSecreto('Autorizar descarga del respaldo', 'Ingresa tu contraseña actual de administrador.');
            if (password !== null) await guardarZIP(handle, { password });
        } catch (error) {
            progreso(error.name === 'AbortError' ? 'Descarga cancelada.' : error.message);
        } finally { bloquear(false); }
    }
    async function validarTablas(m, zip, manifiesto) {
        if (m?.version !== 4) return;
        if (m.referencias_faltantes?.length) throw new Error('Este respaldo preventivo documenta archivos que ya faltaban en el origen. Selecciona una copia completa para restaurar.');
        const checksum = await zip.file('sgde.sha256')?.async('string');
        if (checksum !== await hash(new TextEncoder().encode(manifiesto)) || m.cantidad_archivos !== m.archivos?.length) {
            throw new Error('Manifiesto dañado o inventario incompleto.');
        }
        let total = 0;
        for (const tabla of TABLAS) {
            const info = m.tablas_integridad?.[tabla];
            const json = await zip.file(`datos/${tabla}.json`)?.async('string');
            if (!json || info?.registros !== m.tablas?.[tabla]?.length ||
                json !== JSON.stringify(m.tablas[tabla], null, 2) ||
                info.sha256 !== await hash(new TextEncoder().encode(json))) {
                throw new Error(`Datos dañados o incompletos en ${tabla}.`);
            }
            total += info.registros;
        }
        if (m.cantidad_registros !== total) throw new Error('El total de registros no coincide con el manifiesto.');
    }
    async function revertir(action, credenciales, sesion) {
        let respuesta;
        let paso = 0;
        do {
            progreso(`Recuperando el estado anterior de Storage (${paso++} objetos revertidos)…`);
            respuesta = await api(action, credenciales, sesion);
        } while (respuesta.pendiente);
        return respuesta.estado;
    }
    async function recuperar() {
        if (ocupado) return;
        try {
            if (!requisitos()) return;
            bloquear(true);
            const password = await pedirSecreto('Recuperar restauración pendiente',
                'Confirma con tu contraseña actual para revertir cualquier restauración pendiente.');
            if (password === null) return;
            await revertir('recover', { password });
            progreso('No quedan restauraciones pendientes.');
        } catch (error) { progreso(error.message); }
        finally { bloquear(false); }
    }
    async function restaurar(file) {
        if (ocupado || !file) return;
        let sesion;
        try {
            if (!requisitos()) return;
            bloquear(true);
            const cabecera = new Uint8Array(await file.slice(0, 8).arrayBuffer());
            let contenido;
            if (MAGIC.every((b, i) => cabecera[i] === b)) {
                const secreto = await pedirSecreto('Abrir copia antigua', 'Ingresa la contraseña de esta copia antigua .sgde. Los ZIP nuevos no necesitan esta contraseña.');
                if (secreto === null) return;
                contenido = await descifrar(file, secreto);
            } else contenido = await file.arrayBuffer();
            progreso('Revisando la copia…');
            const zip = await JSZip.loadAsync(contenido);
            if (Object.values(zip.files).some(entry => entry.unsafeOriginalName && entry.name !== entry.unsafeOriginalName)) {
                throw new Error('El ZIP contiene rutas internas inválidas.');
            }
            const entrada = zip.file('sgde.json');
            if (!entrada) throw new Error('Falta el manifiesto sgde.json.');
            const manifiesto = await entrada.async('string');
            const m = JSON.parse(manifiesto);
            await validarTablas(m, zip, manifiesto);
            validar(m, zip);
            // Verificar TODOS los archivos antes de subir o reemplazar nada.
            for (let i=0; i<m.archivos.length; i++) {
                const f=m.archivos[i]; progreso(`Validando archivo ${i+1} de ${m.archivos.length}…`);
                const bytes=await zip.file(f.zip_path).async('uint8array');
                if (bytes.byteLength!==f.bytes || await hash(bytes)!==f.sha256) throw new Error(`Archivo dañado: ${f.path}. No se modificaron los registros.`);
            }
            const total = TABLAS.reduce((n, t) => n + m.tablas[t].length, 0);
            const autorizacion = await pedirSecreto('Confirmar restauración completa',
                `Se restaurarán ${total} registros y ${m.archivos.length} archivos. Al continuar, elige dónde guardar el respaldo preventivo e ingresa tu contraseña actual.`,
                () => elegirZIP('respaldo_preventivo'));
            if (!autorizacion) return;
            const { password, handle } = autorizacion;
            const respaldo = await guardarZIP(handle, { password }, true);
            sesion = await api('start', { password, ...respaldo, esquema: m.esquema, usuarios: m.tablas.usuarios });
            const archivos = [];
            for (const [i, f] of m.archivos.entries()) {
                progreso(`Restaurando y verificando archivo ${i + 1} de ${m.archivos.length}…`);
                const bytes = await zip.file(f.zip_path).async('uint8array');
                const info = { path: f.path, metadata: { mimetype: f.metadata?.mimetype || f.tipo_mime,
                    cacheControl: f.metadata?.cacheControl }, user_metadata: f.user_metadata };
                archivos.push(await api('upload', new Blob([bytes]), sesion, {
                    'x-file-bucket': f.bucket, 'x-file-sha256': f.sha256, 'x-file-info': encodeURIComponent(JSON.stringify(info)),
                }));
            }
            progreso('Restaurando todos los registros en una transacción…');
            try {
                await api('commit', { tablas: m.tablas, esquema: m.esquema, archivos }, sesion);
            } catch (error) {
                if ((await api('status', {}, sesion)).estado !== 'completado') throw error;
            }
            const completada = sesion;
            sesion = null;
            let limpiezaPendiente = false;
            try {
                progreso('Eliminando copias temporales de la restauración…');
                while ((await api('cleanup', {}, completada)).pendiente) { /* siguiente lote */ }
            } catch (_) { limpiezaPendiente = true; }
            progreso(`Restauración finalizada: ${total} registros y ${archivos.length} archivos.`);
            await supabaseClient.auth.signOut({ scope: 'local' });
            localStorage.removeItem('sesion_usuario'); sessionStorage.clear();
            alert('Restauración completa finalizada. Vuelve a ingresar con tu cuenta actual de Supabase Auth.' +
                (limpiezaPendiente ? ' Quedó pendiente la limpieza de copias temporales.' : ''));
            window.location.replace('../index.html');
        } catch (error) {
            let detalle = error.name === 'AbortError' ? 'Restauración cancelada.' : error.message;
            if (sesion) {
                try {
                    const estado = await revertir('rollback', {}, sesion);
                    detalle = estado === 'completado' ? 'La restauración ya estaba confirmada.' :
                        `${detalle} Se recuperó el estado anterior.`;
                } catch (recoveryError) {
                    detalle += ` Recuperación pendiente. Usa «Recuperar restauración pendiente». ${recoveryError.message}`;
                }
            }
            progreso(detalle);
            if (error.name !== 'AbortError') alert(detalle);
        } finally { bloquear(false); }
    }
    document.getElementById('btn-recuperar-backup')?.addEventListener('click', recuperar);
    window.SGDEBackup = { crear, restaurar, recuperar };
})();
