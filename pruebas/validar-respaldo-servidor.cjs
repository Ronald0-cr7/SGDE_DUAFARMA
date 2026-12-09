const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {stripTypeScriptTypes}=require('node:module');
const {webcrypto,randomUUID}=require('node:crypto');
(async()=>{
    let handler,role='admin',active=true,corrupt=false,commits=0,failCommit=false;
    const jobs=new Map(),objects=new Map(),files=[];
    const snapshot={revision:'revision-inicial',esquema:[{tabla:'usuarios',columna:'id'}],tablas:{},archivos:[]};
    const db={
        auth:{
            async getUser(token){return {data:{user:token==='token-admin'?{id:'auth-admin',email:'admin@example.com'}:null}};},
            async signInWithPassword({email,password}){
                return {data:{user:email==='admin@example.com'&&password==='clave-admin'?{id:'auth-admin'}:null}};
            },
            async signOut(){return {error:null};},
        },
        from(table){
            const filters={};
            let excludeNull;
            const matches=row=>Object.entries(filters).every(([key,value])=>row[key]===value) &&
                (!excludeNull || row[excludeNull]!=null);
            return {select(){return this;},eq(k,v){filters[k]=v;return this;},
                not(key){excludeNull=key;return this;},in(){return this;},
                async maybeSingle(){
                    if(table==='usuarios')return {data:filters.auth_user_id==='auth-admin'&&role===filters.rol&&active===filters.activo?{username:'admin'}:null,error:null};
                    if(table==='sgde_backup_jobs')return {data:filters.id?jobs.get(filters.id)||null:
                        [...jobs.values()].find(j=>['preparando','revirtiendo'].includes(j.estado))||null,error:null};
                    throw Error(`Consulta inesperada: ${table}`);
                },
                async limit(n){return {data:files.filter(matches).slice(0,n)};},
                async insert(row){files.push(row);return {data:null,error:null};},
                update(fields){
                    return {eq(k,v){
                        filters[k]=v;
                        if(table==='sgde_backup_jobs'){Object.assign(jobs.get(v),fields);return Promise.resolve({});}
                        if(k==='path'){Object.assign(files.find(matches),fields);return Promise.resolve({});}
                        return this;
                    }};
                },
                delete(){
                    return {eq(k,v){
                        filters[k]=v;
                        if(k==='path'){files.splice(files.findIndex(matches),1);return Promise.resolve({});}
                        return this;
                    }};
                }};
        },
        storage:{from(bucket){return {
            async upload(path,bytes){objects.set(`${bucket}/${path}`,{bytes:bytes.slice(0),revision:randomUUID()});return {data:{path},error:null};},
            async download(path){const object=objects.get(`${bucket}/${path}`);return {data:new Blob([corrupt===path?'alterado':object.bytes]),error:null};},
            async remove(paths){for(const path of paths)objects.delete(`${bucket}/${path}`);return {data:null,error:null};},
        };}},
        async rpc(name,args){
            if(name==='sgde_backup_snapshot')return {data:structuredClone(snapshot),error:null};
            if(name==='sgde_backup_object_revision')return {data:objects.get(`${args.p_bucket}/${args.p_path}`)?.revision||null,error:null};
            if(name==='sgde_backup_audit')return {data:snapshot.revision,error:null};
            if(name==='sgde_backup_start'){
                if(!args.p_receipt || JSON.stringify(args.p_schema)!==JSON.stringify(snapshot.esquema))
                    return {error:{message:'Esquema o respaldo preventivo inválido'}};
                jobs.set(args.p_id,{id:args.p_id,actor_id:args.p_actor_id,data_revision:'datos',
                    token_hash:args.p_token_hash,estado:'preparando',expires_at:new Date(Date.now()+3600000).toISOString()});
                return {data:null,error:null};
            }
            if(name==='sgde_backup_lease'){
                const j=jobs.get(args.p_job);
                const valid=['preparando','revirtiendo'].includes(j.estado) &&
                    (args.p_recover || (j.estado==='preparando' && Date.parse(j.expires_at)>Date.now()));
                if(valid&&args.p_recover)j.estado='revirtiendo';
                return {data:valid,error:null};
            }
            if(name==='sgde_backup_storage_metadata')return {data:{metadata:{mimetype:'application/pdf'}},error:null};
            if(name==='sgde_backup_aborted'){jobs.get(args.p_job).estado='revertido';return {data:null,error:null};}
            if(name==='sgde_backup_restore'){
                if(failCommit)return {error:{message:'Restricción FK'}};
                commits++;jobs.get(args.p_job).estado='completado';return {data:{registros:1,archivos:args.p_archivos.length},error:null};}
            throw Error(`RPC inesperado: ${name}`);
        },
    };
    const source=stripTypeScriptTypes(fs.readFileSync('supabase/functions/sgde-backup/index.ts','utf8').replace(/^import .*;\s*$/m,''));
    vm.runInNewContext(source,{createClient:()=>db,crypto:webcrypto,TextEncoder,Uint8Array,Response,URL,Date,
        Deno:{env:{get:key=>key==='SGDE_BACKUP_ORIGINS'?'https://sgde.example':'test'},serve:fn=>{handler=fn;}}});
    const request=async(action,body,session,extra={},origin='https://sgde.example')=>{
        const raw=body instanceof Blob;
        const response=await handler(new Request(`https://proyecto.supabase.co/functions/v1/sgde-backup?action=${action}`,{
            method:'POST',headers:{Origin:origin,Authorization:'Bearer token-admin','Content-Type':raw?body.type:'application/json',
                ...(session?{'x-backup-job':session.id,'x-backup-token':session.token}:{}),...extra},
            body:raw?body:JSON.stringify(body),
        }));
        return {status:response.status,data:await response.json()};
    };
    const credentials={password:'clave-admin',esquema:snapshot.esquema};
    assert.equal((await request('snapshot',credentials,null,{},'https://otro.example')).status,403);
    assert.equal((await request('snapshot',{password:'incorrecta'})).status,401);
    assert.equal((await request('snapshot',credentials,null,{Authorization:'Bearer anon-test'})).status,401);
    role='auxiliar';assert.equal((await request('snapshot',credentials)).status,403);role='admin';
    active=false;assert.equal((await request('start',credentials)).status,403);active=true;
    assert.equal((await request('snapshot',credentials)).status,200);
    assert.equal((await request('start',credentials)).status,400);
    const preventive=(await request('audit',{...credentials,revision:snapshot.revision})).data;
    const start=async()=>(await request('start',{...credentials,...preventive})).data;
    const session=await start();
    assert.ok(jobs.get(session.id).token_hash!==session.token);
    const blob=new Blob(['archivo'],{type:'application/pdf'});
    const sha=Buffer.from(await webcrypto.subtle.digest('SHA-256',await blob.arrayBuffer())).toString('hex');
    const path='original/carpeta/manual.pdf';
    const headers={'x-file-bucket':'documentos','x-file-sha256':sha,
        'x-file-info':encodeURIComponent(JSON.stringify({path,metadata:{mimetype:'application/pdf'}}))};
    assert.equal((await request('upload',blob,{...session,token:'incorrecto'},headers)).status,401);
    assert.equal((await request('upload',blob,session,{...headers,'x-file-bucket':'otro'})).status,400);
    assert.equal((await request('upload',blob,session,{...headers,'x-file-sha256':'0'.repeat(64)})).status,400);
    assert.equal(objects.size,0);
    const original=new TextEncoder().encode('anterior');
    objects.set(`documentos/${path}`,{bytes:original,revision:randomUUID()});
    const uploaded=await request('upload',blob,session,headers);
    assert.equal(uploaded.status,200,JSON.stringify(uploaded.data));assert.equal(uploaded.data.path,path);
    const newPath='nuevo.pdf';
    const newHeaders={...headers,'x-file-info':encodeURIComponent(JSON.stringify({path:newPath}))};
    assert.equal((await request('upload',blob,session,newHeaders)).status,200);
    failCommit=true;
    assert.equal((await request('commit',{archivos:[uploaded.data]},session)).status,400);
    assert.equal((await request('rollback',{},session)).data.pendiente,true);
    assert.equal((await request('recover',credentials)).data.pendiente,true);
    assert.equal((await request('recover',credentials)).data.pendiente,false);
    assert.equal(jobs.get(session.id).estado,'revertido');
    assert.equal(objects.size,1);
    assert.equal(await new Blob([objects.get(`documentos/${path}`).bytes]).text(),'anterior');
    assert.equal(files.length,0);
    const success=await start();
    failCommit=false;
    assert.equal((await request('upload',blob,success,headers)).status,200);
    assert.equal((await request('commit',{archivos:[uploaded.data]},success)).status,200);
    assert.equal((await request('status',{},success)).data.estado,'completado');
    assert.equal((await request('cleanup',{},success)).status,200);
    assert.equal(objects.size,1);
    assert.equal(await new Blob([objects.get(`documentos/${path}`).bytes]).text(),'archivo');
    assert.equal((await request('commit',{archivos:[]},success)).status,409);assert.equal(commits,1);
    const damaged=await start();
    corrupt=newPath;
    assert.equal((await request('upload',blob,damaged,newHeaders)).status,400);
    corrupt=false;
    assert.equal((await request('rollback',{},damaged)).data.pendiente,true);
    assert.equal((await request('rollback',{},damaged)).data.pendiente,false);
    assert.equal(objects.has(`documentos/${newPath}`),false);
    const expired=await start();jobs.get(expired.id).expires_at='2000-01-01';
    assert.equal((await request('upload',blob,expired,headers)).status,409);
    console.log('OK servidor: permisos, respaldo preventivo, rutas exactas, verificación, reversión y estado del trabajo.');
})().catch(e=>{console.error(e);process.exitCode=1;});
