import {test,before,after} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const dir=mkdtempSync(join(tmpdir(),'dash-test-'))
process.env.DB_FILE=join(dir,'live.sqlite')
process.env.DASH_ORIGIN='http://dashboard.test'
const {server}=await import('./server.js')
let base
before(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  base='http://127.0.0.1:'+server.address().port+'/api/'
})
after(async()=>{
  await new Promise(resolve=>server.close(resolve))
  rmSync(dir,{recursive:true,force:true})
})

async function items(){
  return (await fetch(base+'items')).json()
}
async function add(item){
  const r=await fetch(base+'items',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(item)})
  assert.equal(r.status,201)
  return r.json()
}
async function backup(){
  const r=await fetch(base+'database/export')
  assert.equal(r.status,200)
  assert.match(r.headers.get('content-disposition'),/^attachment; filename="tzlab-dash-.*\.sqlite"$/)
  assert.equal(r.headers.get('cache-control'),'no-store')
  const data=Buffer.from(await r.arrayBuffer())
  assert.equal(data.subarray(0,16).toString(),'SQLite format 3\0')
  return data
}
function upload(action,body,headers={}){
  return fetch(base+'database/'+action,{method:'POST',body,headers:{'Content-Type':'application/octet-stream',...headers}})
}
async function preview(body){
  const r=await upload('preview',body)
  assert.equal(r.status,200)
  return r.json()
}
function restore(body,token){
  return upload('import',body,{'X-Backup-Token':token})
}
function changeBackup(data,sql){
  const path=join(dir,'modified.sqlite')
  writeFileSync(path,data)
  const file=new DatabaseSync(path)
  try{file.exec(sql)}finally{file.close()}
  return readFileSync(path)
}

test('SQLite restore preserves nested bookmarks, images and IDs, including backups over the item size limit',async()=>{
  const folder=await add({name:'Media',image:'/icons/local-video.svg',imageSource:'library'})
  const nested=await add({name:'Music',parent:folder.id})
  const image='data:image/webp;base64,'+'A'.repeat(300000)
  await add({name:'Uploaded',url:'https://example.org/',parent:nested.id,image})
  await add({name:'Online',url:'https://example.com/',image,imageSource:'dashboard-icons'})
  const original=await items()
  const data=await backup()
  assert.ok(data.length>500000)
  await fetch(base+'items/'+folder.id,{method:'DELETE'})
  const changed=await items()
  const {token,folders,links}=await preview(data)
  assert.equal(folders,original.filter(i=>!i.url).length)
  assert.equal(links,original.length-folders)
  assert.deepEqual(await items(),changed)
  assert.equal((await restore(data,token)).status,200)
  assert.deepEqual(await items(),original)
  const next=await add({name:'New folder'})
  assert.ok(next.id>original.at(-1).id)
})

test('restore requires confirmation of the same backup and unchanged dashboard',async()=>{
  const data=await backup()
  const {token}=await preview(data)
  assert.equal((await upload('import',data)).status,409)
  assert.equal((await restore(data.subarray(0,4096),token)).status,409)
  await add({name:'Concurrent edit'})
  const changed=await items()
  assert.equal((await restore(data,token)).status,409)
  assert.deepEqual(await items(),changed)
})

test('invalid, unsafe and cross-origin uploads leave existing items untouched',async()=>{
  const original=await items()
  const data=await backup()
  assert.equal((await upload('preview',data,{Origin:'https://elsewhere.test'})).status,403)
  assert.equal((await upload('preview',data,{'Content-Type':'text/plain'})).status,415)
  for(const invalid of [
    Buffer.alloc(0),Buffer.from('wrong format'),data.subarray(0,1024),
    changeBackup(data,'PRAGMA user_version=50'),
    changeBackup(data,'CREATE TABLE unexpected(value)'),
    changeBackup(data,"UPDATE items SET url='javascript:alert(1)' WHERE id=1"),
    changeBackup(data,"UPDATE items SET image='/icons/missing.svg' WHERE id=1"),
    changeBackup(data,'UPDATE items SET parent=id WHERE url IS NULL')
  ]) assert.equal((await upload('preview',invalid)).status,400)
  assert.deepEqual(await items(),original)
})

test('failed writes roll back the entire restore',async t=>{
  const data=await backup()
  await add({name:'Keep after failure'})
  const original=await items()
  const db=new DatabaseSync(process.env.DB_FILE)
  db.exec("CREATE TRIGGER stop_restore BEFORE INSERT ON items WHEN NEW.id=2 BEGIN SELECT RAISE(ABORT,'write failed'); END")
  t.after(()=>{db.exec('DROP TRIGGER stop_restore');db.close()})
  const {token}=await preview(data)
  const log=t.mock.method(console,'error',()=>{})
  assert.equal((await restore(data,token)).status,500)
  assert.match(log.mock.calls[0].arguments[0].message,/write failed/)
  assert.deepEqual(await items(),original)
})

test('empty and pre-imageSource backups can be restored',async()=>{
  const data=await backup()
  for(const sql of ['ALTER TABLE items DROP COLUMN imageSource','DELETE FROM items']){
    const edited=changeBackup(data,sql)
    const {token}=await preview(edited)
    assert.equal((await restore(edited,token)).status,200)
    assert.ok((await items()).every(item=>item.imageSource===null))
  }
  assert.deepEqual(await items(),[])
})

function updateSettings(settings,headers={}){
  return fetch(base+'settings',{method:'PUT',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(settings)})
}
async function getSettings(){
  return (await fetch(base+'settings')).json()
}

test('dashboard title and theme are shared, validated and safely rendered at page load',async()=>{
  const defaults={title:'TZLab Dash',theme:'light'}
  assert.deepEqual(await getSettings(),defaults)
  for(const invalid of [{title:''},{title:'   '},{title:'a'.repeat(81)},{title:12},{theme:'unknown'}]){
    assert.equal((await updateSettings({...defaults,...invalid})).status,400)
  }
  const custom={title:'Music & </title><script> $& 🎵',theme:'dark'}
  assert.equal((await updateSettings(custom,{Origin:'https://outside.test'})).status,403)
  assert.deepEqual(await getSettings(),defaults)
  assert.equal((await updateSettings({...custom,title:' '+custom.title+' '})).status,200)
  assert.deepEqual(await getSettings(),custom)
  for(const path of ['/','/index.html']){
    const html=await (await fetch(new URL(path,base))).text()
    assert.match(html,/data-theme="dark"/)
    assert.ok(html.includes('<title>Music &amp; &lt;/title&gt;&lt;script&gt; $&amp; 🎵</title>'))
    assert.ok(!html.includes(custom.title))
  }
  await updateSettings(defaults)
})

test('restoring a database includes appearance and older backups retain current settings',async()=>{
  const original=await getSettings()
  const data=await backup()
  const old=changeBackup(data,'DROP TABLE settings')
  const custom={title:'My home lab',theme:'dark'}
  const stale=await preview(data)
  await updateSettings(custom)
  assert.equal((await restore(data,stale.token)).status,409)
  const invalid=changeBackup(data,"UPDATE settings SET theme='invalid'")
  assert.equal((await upload('preview',invalid)).status,400)
  const legacy=await preview(old)
  assert.equal(legacy.appearance,null)
  assert.equal((await restore(old,legacy.token)).status,200)
  assert.deepEqual(await getSettings(),custom)
  const current=await preview(data)
  assert.deepEqual(current.appearance,original)
  assert.equal((await restore(data,current.token)).status,200)
  assert.deepEqual(await getSettings(),original)
})

test('bookmarks move to newer nested folders and Home without changing identity or artwork',async()=>{
  const link=await add({name:'Radio',url:'https://radio.example/',image:'/icons/topic-music.svg',imageSource:'library'})
  const folder=await add({name:'Media'})
  const nested=await add({name:'Music',parent:folder.id})
  const update=(item,changes)=>fetch(base+'items/'+item.id,{
    method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...item,...changes})
  })
  const moved={...link,parent:nested.id}
  assert.deepEqual(await (await update(link,{parent:nested.id})).json(),moved)
  assert.deepEqual(await (await update(link,{parent:undefined})).json(),moved)
  for(const parent of [link.id,nested.id+100,'invalid']){
    assert.equal((await update(link,{parent})).status,400)
  }
  assert.equal((await update(folder,{parent:nested.id})).status,400)
  assert.equal((await update(link,{url:null})).status,400)
  const data=await backup()
  const {token}=await preview(data)
  assert.equal((await restore(data,token)).status,200)
  assert.deepEqual((await items()).filter(item=>item.id===link.id),[moved])
  assert.deepEqual(await (await update(link,{parent:folder.id})).json(),{...link,parent:folder.id})
  assert.deepEqual(await (await update(link,{parent:null})).json(),link)
  await fetch(base+'items/'+folder.id,{method:'DELETE'})
  assert.deepEqual((await items()).filter(item=>item.id===link.id),[link])
})
