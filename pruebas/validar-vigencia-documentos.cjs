const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('../.test-tools/node_modules/jsdom');
const { PGlite } = require('../.test-tools/node_modules/@electric-sql/pglite');

(async () => {
    const migration = fs.readFileSync('sql/migracion_vigencia_documentos.sql', 'utf8');
    const db = new PGlite();

    await db.exec(`
        create table public.documentos (
            id uuid primary key,
            fecha_vigencia date
        );
        insert into public.documentos (id, fecha_vigencia)
        values ('00000000-0000-0000-0000-000000000001', '2030-01-01');
    `);
    await db.exec(migration);
    await db.exec(migration);

    const anterior = (await db.query(`
        select fecha_vigencia_desde from public.documentos
        where id = '00000000-0000-0000-0000-000000000001'
    `)).rows[0];
    assert.equal(anterior.fecha_vigencia_desde, null);
    await db.query(`
        insert into public.documentos (id, fecha_vigencia_desde, fecha_vigencia)
        values ('00000000-0000-0000-0000-000000000002', '2029-01-01', '2030-01-01')
    `);
    await assert.rejects(db.query(`
        insert into public.documentos (id, fecha_vigencia_desde, fecha_vigencia)
        values ('00000000-0000-0000-0000-000000000003', '2031-01-01', '2030-01-01')
    `), /documentos_vigencia_rango_check/);
    await db.close();

    const schemaDb = new PGlite();
    const schema = fs.readFileSync('sql/schema.sql', 'utf8')
        .replace('create extension if not exists "pgcrypto";', '');
    await schemaDb.exec('create schema auth; create table auth.users (id uuid primary key);');
    await schemaDb.exec(schema);
    await assert.rejects(schemaDb.query(`
        insert into public.documentos (categoria, nombre, version, fecha_vigencia_desde, fecha_vigencia)
        values ('POE', 'Prueba', 'v1', '2031-01-01', '2030-01-01')
    `), /documentos_vigencia_rango_check/);
    await schemaDb.close();

    const html = fs.readFileSync('html/documentos.html', 'utf8');
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost' });
    const alerts = [];
    dom.window.alert = message => alerts.push(message);
    const script = fs.readFileSync('js/documentos.js', 'utf8');
    dom.window.eval(`${script}
        window.fechaValida = validarFechasVigencia('2029-01-01', '2030-01-01');
        window.fechaInvalida = validarFechasVigencia('2031-01-01', '2030-01-01');
        documentosCargados.push({
            id: 'doc-prueba', codigo: 'P-1', categoria: 'POE', nombre: 'Prueba',
            version: 'v1', created_at: '2028-01-01T12:00:00.000Z',
            fecha_vigencia_desde: '2029-01-01', fecha_vigencia: '2030-01-01',
            estado: 'vigente'
        });
        renderizarDocumentos();
    `);
    assert.equal(dom.window.fechaValida, true);
    assert.equal(dom.window.fechaInvalida, false);
    assert.equal(alerts.length, 1);
    const encabezados = Array.from(dom.window.document.querySelectorAll('#tabla-documentos th'))
        .map(th => th.textContent.trim());
    assert.equal(encabezados.indexOf('Vigente desde') + 1, encabezados.indexOf('Vigente hasta'));
    assert.match(html, /id="dc-vigencia-desde"/);
    assert.match(html, /id="ed-vigencia-desde"/);
    const fila = dom.window.document.querySelector('#tabla-documentos tbody tr');
    assert.ok(fila, dom.window.document.querySelector('#tabla-documentos tbody').innerHTML);
    const celdas = Array.from(fila.cells)
        .map(td => td.textContent.trim());
    assert.equal(celdas[5], '2029-01-01');
    assert.equal(celdas[6], '2030-01-01');

    console.log('OK vigencia: schema y migración, compatibilidad de registros y visualización/validación.');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
