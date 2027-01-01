import {test,before,after} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {ReadStream,mkdtempSync,readdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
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

test('an export can be previewed immediately even when the final file read is slow',async t=>{
  // Let the client receive all SQLite bytes before the stream reports EOF.
  const push=ReadStream.prototype.push
  t.mock.method(ReadStream.prototype,'push',function(chunk,...args){
    if(chunk===null && this.path?.endsWith('backup.sqlite')){
      setTimeout(()=>push.call(this,null),100)
      return false
    }
    return push.call(this,chunk,...args)
  })
  const data=await backup()
  await preview(data)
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
  for(const sql of ['ALTER TABLE items DROP COLUMN backgroundColor; ALTER TABLE items DROP COLUMN position; ALTER TABLE items DROP COLUMN imageSource','DELETE FROM items']){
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
  const defaults={title:'TZLab Dash',theme:'light',tilesPerRow:5,linkTarget:'new'}
  assert.deepEqual(await getSettings(),defaults)
  for(const invalid of [{title:''},{title:'   '},{title:'a'.repeat(81)},{title:12},{theme:'unknown'},{tilesPerRow:1},{tilesPerRow:13},{tilesPerRow:3.5},{tilesPerRow:'8'},{linkTarget:'invalid'}]){
    assert.equal((await updateSettings({...defaults,...invalid})).status,400)
  }
  const custom={title:'Music & </title><script> $& 🎵',theme:'dark',tilesPerRow:8,linkTarget:'same'}
  assert.equal((await updateSettings(custom,{Origin:'https://outside.test'})).status,403)
  assert.deepEqual(await getSettings(),defaults)
  assert.equal((await updateSettings({...custom,title:' '+custom.title+' '})).status,200)
  assert.deepEqual(await getSettings(),custom)
  await updateSettings({title:custom.title,theme:custom.theme})
  assert.deepEqual(await getSettings(),custom)
  for(const path of ['/','/index.html']){
    const html=await (await fetch(new URL(path,base))).text()
    assert.match(html,/data-link-target="same"/)
    assert.match(html,/--columns:8/)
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
  const custom={title:'My home lab',theme:'dark',tilesPerRow:8,linkTarget:'same'}
  const stale=await preview(data)
  await updateSettings(custom)
  assert.equal((await restore(data,stale.token)).status,409)
  const invalid=changeBackup(data,"UPDATE settings SET theme='invalid'")
  assert.equal((await upload('preview',invalid)).status,400)
  const legacy=await preview(old)
  assert.equal(legacy.appearance,null)
  assert.equal((await restore(old,legacy.token)).status,200)
  assert.deepEqual(await getSettings(),custom)
  const tileBackup=changeBackup(data,'ALTER TABLE settings DROP COLUMN linkTarget')
  assert.deepEqual((await preview(tileBackup)).appearance,{...original,linkTarget:'same'})
  const previous=changeBackup(tileBackup,'ALTER TABLE settings DROP COLUMN tilesPerRow')
  const previousPreview=await preview(previous)
  assert.deepEqual(previousPreview.appearance,{...original,tilesPerRow:8,linkTarget:'same'})
  assert.equal((await restore(previous,previousPreview.token)).status,200)
  assert.deepEqual(await getSettings(),previousPreview.appearance)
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

test('position changes stay within one page and survive backups, edits and deletions',async()=>{
  const group=await add({name:'Group'})
  const parent=group.id
  const a=await add({name:'One',parent,url:'https://one.example/',image:'/icons/topic-music.svg',imageSource:'library'})
  const b=await add({name:'Two',parent,url:'https://two.example/'})
  const c=await add({name:'Nested',parent})
  const child=await add({name:'Child',parent:c.id,url:'https://three.example/'})
  const order=async folder=>(await items()).filter(i=>i.parent===folder).map(i=>i.id)
  const original=await order(null)
  const update=(id,body,method='PATCH')=>fetch(base+'items/'+id,{
    method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  })
  for(const position of [0,4,-1,1.5,'1',null,undefined]){
    assert.equal((await update(b.id,{parent,position})).status,400)
  }
  assert.equal((await update(b.id,{parent:null,position:1})).status,409)
  assert.deepEqual(await order(parent),[a.id,b.id,c.id])
  assert.equal((await update(a.id,{parent,position:3})).status,200)
  assert.deepEqual(await order(parent),[b.id,c.id,a.id])
  assert.deepEqual(await order(null),original)
  assert.deepEqual(await order(c.id),[child.id])
  const data=await backup()
  const legacy=changeBackup(data,'ALTER TABLE items DROP COLUMN backgroundColor; ALTER TABLE items DROP COLUMN position')
  assert.equal((await restore(legacy,(await preview(legacy)).token)).status,200)
  assert.deepEqual(await order(parent),[a.id,b.id,c.id])
  assert.equal((await restore(data,(await preview(data)).token)).status,200)
  assert.deepEqual(await order(parent),[b.id,c.id,a.id])
  assert.deepEqual((await items()).find(i=>i.id===a.id),a)
  assert.equal((await update(c.id,{...c,position:1},'PUT')).status,200)
  assert.equal((await update(b.id,{...b,name:'Renamed'},'PUT')).status,200)
  assert.deepEqual(await order(parent),[c.id,b.id,a.id])
  assert.equal((await update(child.id,{...child,parent,position:9},'PUT')).status,400)
  assert.deepEqual(await order(c.id),[child.id])
  assert.equal((await update(child.id,{...child,parent,position:2},'PUT')).status,200)
  assert.deepEqual(await order(parent),[c.id,child.id,b.id,a.id])
  await fetch(base+'items/'+b.id,{method:'DELETE'})
  const d=await add({name:'Four',parent})
  assert.deepEqual(await order(parent),[c.id,child.id,a.id,d.id])
})

test('tile backgrounds persist through edits and backups and can be reset to automatic',async()=>{
  const link=await add({name:'Music',url:'https://music.example/',image:'/icons/topic-music.svg',imageSource:'library',backgroundColor:'#143c51'})
  assert.equal(link.backgroundColor,'#143c51')
  const folder=await add({name:'Audio',backgroundColor:'#7554c7'})
  assert.equal(folder.backgroundColor,'#7554c7')
  const save=(item,backgroundColor)=>fetch(base+'items/'+item.id,{
    method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...item,backgroundColor})
  })
  for(const invalid of ['red','#fff','#ffffff00','url(https://example.org)',123]){
    assert.equal((await save(link,invalid)).status,400)
    assert.equal((await save(folder,invalid)).status,400)
  }
  const moved=await (await save({...link,parent:folder.id})).json()
  assert.equal(moved.backgroundColor,link.backgroundColor)
  const data=await backup()
  const invalid=changeBackup(data,"UPDATE items SET backgroundColor='red' WHERE id="+link.id)
  assert.equal((await upload('preview',invalid)).status,400)
  const legacy=changeBackup(data,'ALTER TABLE items DROP COLUMN backgroundColor')
  assert.equal((await restore(legacy,(await preview(legacy)).token)).status,200)
  assert.equal((await items()).find(i=>i.id===link.id).backgroundColor,null)
  assert.equal((await items()).find(i=>i.id===folder.id).backgroundColor,null)
  assert.equal((await restore(data,(await preview(data)).token)).status,200)
  assert.deepEqual((await items()).find(i=>i.id===link.id),moved)
  assert.equal((await items()).find(i=>i.id===folder.id).backgroundColor,'#7554c7')
  assert.equal((await (await save(moved,null)).json()).backgroundColor,null)
  assert.equal((await (await save(folder,null)).json()).backgroundColor,null)
})

test('bookmark import preserves paths, skips duplicates and rejects invalid batches atomically',async()=>{
  const destination=await add({name:'Import destination'})
  const existing=await add({name:'Existing',url:'https://existing.example'})
  const before=await items()
  const post=(entries,options={})=>fetch(base+'bookmarks/import',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({entries,parent:destination.id,...options})})
  const link={name:'GitHub',url:'https://github.com/import-test'}
  const duplicate={name:'Duplicate',url:existing.url+'/'}
  for(const invalid of [{name:'Unsafe',url:'javascript:alert(1)'},{name:'Broken',children:[]},null]){
    assert.equal((await post([link,invalid])).status,400)
  }
  assert.equal((await post([link],{parent:existing.id})).status,400)
  assert.equal((await post([link],{skipDuplicates:'false'})).status,400)
  assert.deepEqual(await items(),before)
  const entries=[{name:'Work',children:[{name:'Code',children:[link]},link]},
    {name:'Empty after deduplication',children:[duplicate]}]
  assert.deepEqual(await (await post(entries)).json(),{links:1,folders:2,duplicates:2})
  const after=await items()
  assert.deepEqual(after.slice(0,before.length),before)
  const [work,code,bookmark]=after.slice(before.length)
  assert.equal(work.parent,destination.id)
  assert.equal(code.parent,work.id)
  assert.equal(bookmark.parent,code.id)
  assert.equal(bookmark.url,link.url)
  assert.ok(bookmark.matchedImage)
  assert.deepEqual(await (await post(entries)).json(),{links:0,folders:0,duplicates:3})
  assert.deepEqual(await (await post(entries,{skipDuplicates:false})).json(),{links:3,folders:3,duplicates:0})
})

test('Chrome import stores small embedded PNGs and ignores corrupt or remote icons',async()=>{
  const {default:sharp}=await import('sharp')
  const png=await sharp({create:{width:16,height:16,channels:4,background:'blue'}}).png().toBuffer()
  const icons=['data:image/png;base64,'+png.toString('base64'),'data:image/png;base64,iVBORw0KGgoAAAAA','https://invalid.example/icon.png']
  const entries=icons.map((favicon,i)=>({name:'Test '+i,url:'https://import.example/'+i,favicon}))
  entries.push({name:'Monitoring',url:'https://grafana.lab.example/',favicon:icons[0]})
  const result=await fetch(base+'bookmarks/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({entries})})
  assert.equal(result.status,200)
  const [saved,bad,remote,grafana]=(await items()).slice(-4)
  assert.equal(grafana.matchedImage,'/icons/local-grafana.svg')
  assert.equal(grafana.imageSource,'chrome-favicon')
  assert.equal(grafana.image,saved.image)
  assert.equal(saved.imageSource,'chrome-favicon')
  assert.match(saved.image,/^data:image\/webp;base64,/)
  assert.equal(saved.matchedImage,undefined)
  assert.equal(bad.image,null)
  assert.equal(remote.image,null)
  assert.equal((await preview(await backup())).links,(await items()).filter(i=>i.url).length)
})

test('folder drops append intact tiles, reject stale moves and restore newer parents',async()=>{
  const older=await add({name:'Older'})
  const nested=await add({name:'Inside',parent:older.id})
  const link=await add({name:'Keep artwork',url:'https://drag.example',backgroundColor:'#abc123',image:'/icons/topic-music.svg',imageSource:'library'})
  const newer=await add({name:'Newer'})
  const first=await add({name:'First',parent:newer.id})
  const drop=(id,destination,parent=null)=>fetch(base+'items/'+id,{method:'PATCH',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({parent,destination})})
  assert.equal((await drop(older.id,older.id)).status,400)
  assert.equal((await drop(older.id,link.id)).status,400)
  assert.equal((await drop(older.id,nested.id)).status,409)
  assert.deepEqual(await (await drop(link.id,newer.id)).json(),{id:link.id,parent:newer.id,position:2})
  assert.equal((await drop(link.id,older.id)).status,409)
  assert.equal((await drop(older.id,newer.id)).status,200)
  const saved=await items()
  assert.deepEqual(saved.filter(i=>i.parent===newer.id),[first,{...link,parent:newer.id},{...older,parent:newer.id}])
  assert.deepEqual(saved.find(i=>i.id===nested.id),nested)
  const data=await backup()
  assert.equal((await restore(data,(await preview(data)).token)).status,200)
  assert.deepEqual(await items(),saved)
  const move=parent=>fetch(base+'items/'+newer.id,{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...newer,parent})})
  assert.equal((await move(nested.id)).status,400)
  assert.equal((await move(newer.id)).status,400)
  assert.deepEqual(await items(),saved)
})

test('reviewed folder removal counts nested items and preserves their order or deletes the subtree',async()=>{
  const parent=await add({name:'Shelf'})
  const first=await add({name:'First',parent:parent.id})
  const folder=await add({name:'Reading',parent:parent.id})
  const last=await add({name:'Last',parent:parent.id})
  const nested=await add({name:'Books',parent:folder.id})
  const deep=await add({name:'Nested link',url:'https://deep.example',parent:nested.id})
  const direct=await add({name:'Direct link',url:'https://direct.example',parent:folder.id,backgroundColor:'#112233'})
  const endpoint=id=>base+'folders/'+id+'/removal'
  const review=async id=>(await fetch(endpoint(id))).json()
  const remove=(id,action,token)=>fetch(endpoint(id),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action,token})})
  assert.equal((await fetch(endpoint(deep.id))).status,404)
  const {token,...details}=await review(folder.id)
  assert.deepEqual(details,{name:'Reading',parentName:'Shelf',links:2,folders:1})
  assert.equal((await remove(folder.id,'delete')).status,409)
  assert.equal((await remove(folder.id,'other',token)).status,400)
  assert.equal((await remove(parent.id,'delete',token)).status,409)
  const extra=await add({name:'More',parent:nested.id})
  assert.equal((await remove(folder.id,'delete',token)).status,409)
  const updated=await review(folder.id)
  assert.equal(updated.folders,2)
  assert.equal((await remove(folder.id,'keep',updated.token)).status,200)
  const rows=await items()
  assert.ok(!rows.some(i=>i.id===folder.id))
  assert.deepEqual(rows.filter(i=>i.parent===parent.id),[first,{...nested,parent:parent.id},{...direct,parent:parent.id},last])
  assert.deepEqual(rows.filter(i=>i.parent===nested.id),[deep,extra])
  const home=await review(parent.id)
  assert.equal(home.parentName,null)
  assert.equal((await remove(parent.id,'delete',home.token)).status,200)
  const deleted=new Set([parent,first,last,nested,deep,direct,extra].map(i=>i.id))
  assert.deepEqual(await items(),rows.filter(i=>!deleted.has(i.id)))
})

test('credentialled URLs, spoofing names and oversized backups are rejected',async()=>{
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  assert.equal((await post('items',{name:'Cred',url:'https://user:pass@example.org'})).status,400)
  assert.equal((await post('bookmarks/import',{entries:[{name:'Cred',url:'https://user:pass@example.org'}]})).status,400)
  assert.equal((await post('items',{name:'Safe\u202eName',url:'https://example.org'})).status,400)
  // The settings limit is 2,048 bytes: this body is shorter in characters
  // but longer once the multibyte padding is encoded as UTF-8.
  const settings=await fetch(base+'settings',{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({title:'TZLab Dash',theme:'light',pad:'é'.repeat(1500)})})
  assert.equal(settings.status,413)
  const data=await backup()
  const many=changeBackup(data,`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x<100001)
    INSERT INTO items(name,url,parent) SELECT 'Item '||x,'https://example.org/'||x,NULL FROM cnt`)
  assert.equal((await upload('preview',many)).status,400)
  const deep=changeBackup(data,`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x<65)
    INSERT INTO items(id,name,url,parent)
    SELECT 1000000+x,'Folder '||x,NULL,CASE WHEN x=1 THEN NULL ELSE 1000000+x-1 END FROM cnt`)
  assert.equal((await upload('preview',deep)).status,400)
  // A backup made before credentialled URLs were rejected still restores.
  const legacy=changeBackup(data,
    "UPDATE items SET url='https://user:pass@example.org/' WHERE id=(SELECT min(id) FROM items WHERE url IS NOT NULL);"+
    "UPDATE items SET name='Bad'||char(8238)||'Name' WHERE id=(SELECT min(id) FROM items WHERE url IS NULL)")
  const {token}=await preview(legacy)
  assert.equal((await restore(legacy,token)).status,200)
  assert.ok((await items()).some(item=>item.url==='https://user:pass@example.org/'))
  assert.ok((await items()).some(item=>item.name==='Bad\u202eName'))
})

test('restored legacy values can be kept while editing other fields',async()=>{
  const original=await backup()
  const before=await items()
  const link=before.find(item=>item.url)
  const folder=before.find(item=>!item.url)
  const legacy=changeBackup(original,
    "UPDATE items SET url='https://user:pass@example.org/' WHERE id="+link.id+";"+
    "UPDATE items SET name='Bad'||char(8238)||'Name' WHERE id="+folder.id+";"+
    "UPDATE settings SET title='Bad'||char(8238)||'Title'")
  assert.equal((await restore(legacy,(await preview(legacy)).token)).status,200)
  const saved=await items()
  const savedLink=saved.find(item=>item.id===link.id)
  const savedFolder=saved.find(item=>item.id===folder.id)
  const put=(item,changes)=>fetch(base+'items/'+item.id,{method:'PUT',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({...item,...changes})})
  const renamed=await put(savedLink,{name:'Renamed legacy link'})
  assert.equal(renamed.status,200)
  assert.equal((await renamed.json()).url,'https://user:pass@example.org/')
  assert.equal((await put(savedLink,{url:'https://other:pass@example.org/'})).status,400)
  assert.equal((await put(savedLink,{name:'New\u202eName'})).status,400)
  const artwork=await put(savedFolder,{image:'/icons/local-video.svg',imageSource:'library'})
  assert.equal(artwork.status,200)
  assert.equal((await artwork.json()).name,savedFolder.name)
  assert.equal((await put(savedFolder,{name:'Other\u202eName'})).status,400)
  const settings=await getSettings()
  assert.equal(settings.title,'Bad\u202eTitle')
  const theme=settings.theme==='dark'?'light':'dark'
  assert.equal((await updateSettings({...settings,theme})).status,200)
  assert.equal((await getSettings()).title,settings.title)
  assert.equal((await updateSettings({...settings,title:'Other\u202eTitle'})).status,400)
  assert.equal((await restore(original,(await preview(original)).token)).status,200)
})

test('live folder depth limits match restore and round-trip through a backup',async()=>{
  const chain=[]
  let parent=null
  for(let depth=1;depth<=64;depth++){
    const folder=await add({name:'Depth '+depth,parent})
    chain.push(folder)
    parent=folder.id
  }
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  assert.equal((await post('items',{name:'Too deep',parent})).status,400)
  await add({name:'Deep link',url:'https://deep-limit.example/',parent})
  const nestedImport=[{name:'Imported',children:[{name:'Too deep',children:[
    {name:'Link',url:'https://import-too-deep.example/'}]}]}]
  assert.equal((await post('bookmarks/import',{entries:nestedImport,parent:chain[62].id})).status,400)
  const fittingImport=[{name:'Imported',children:[{name:'Link',url:'https://import-fits.example/'}]}]
  assert.equal((await post('bookmarks/import',{entries:fittingImport,parent:chain[62].id})).status,200)
  const moveRoot=await add({name:'Move me'})
  const moveChild=await add({name:'Inside',parent:moveRoot.id})
  await add({name:'Moved link',url:'https://move-limit.example/',parent:moveChild.id})
  const move=parent=>fetch(base+'items/'+moveRoot.id,{method:'PUT',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({...moveRoot,parent})})
  assert.equal((await move(chain[62].id)).status,400)
  assert.equal((await move(chain[61].id)).status,200)
  const dropRoot=await add({name:'Drop me',parent:chain[61].id})
  const dropChild=await add({name:'Drop inside',parent:dropRoot.id})
  await add({name:'Drop link',url:'https://drop-limit.example/',parent:dropChild.id})
  const drop=await fetch(base+'items/'+dropRoot.id,{method:'PATCH',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({parent:chain[61].id,destination:chain[62].id})})
  assert.equal(drop.status,400)
  const before=await items()
  const data=await backup()
  assert.equal((await restore(data,(await preview(data)).token)).status,200)
  assert.deepEqual(await items(),before)
  await fetch(base+'items/'+chain[0].id,{method:'DELETE'})
})

test('live item capacity matches the restore limit',async()=>{
  const db=new DatabaseSync(process.env.DB_FILE)
  try{
    const current=db.prepare('SELECT count(*) AS count FROM items').get().count
    const insert=db.prepare("INSERT INTO items(name,url,parent) VALUES ('Capacity filler',?,NULL)")
    db.exec('BEGIN')
    for(let i=current;i<99999;i++) insert.run('https://capacity.example/'+i)
    db.exec('COMMIT')
  }finally{db.close()}
  try{
    await add({name:'Last item',url:'https://capacity.example/last'})
    const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    assert.equal((await post('items',{name:'One too many',url:'https://capacity.example/extra'})).status,400)
    assert.equal((await post('bookmarks/import',
      {entries:[{name:'Extra',url:'https://capacity.example/import'}]})).status,400)
    const counts=await preview(await backup())
    assert.equal(counts.links+counts.folders,100000)
  }finally{
    const cleanup=new DatabaseSync(process.env.DB_FILE)
    try{cleanup.exec("PRAGMA foreign_keys=OFF; DELETE FROM items WHERE name IN ('Capacity filler','Last item')")}
    finally{cleanup.close()}
  }
})

test('database operations run one at a time and reject concurrent work with 429',async()=>{
  const data=await backup()
  let controller
  const body=new ReadableStream({start(c){controller=c}})
  const previewing=fetch(base+'database/preview',
    {method:'POST',headers:{'Content-Type':'application/octet-stream'},body,duplex:'half'})
  controller.enqueue(data.subarray(0,1024))
  try{
    // Poll until the server is holding the preview upload open; exports
    // before that point may legitimately run first.
    let busy
    for(let attempt=0;attempt<100 && busy?.status!==429;attempt++){
      busy=await fetch(base+'database/export')
      if(busy.status!==429) await busy.arrayBuffer()
    }
    assert.equal(busy.status,429)
    assert.match((await busy.json()).error,/already running/)
    const rejected=await upload('preview',data)
    assert.equal(rejected.status,429)
    await rejected.text()
  }finally{
    controller.enqueue(data.subarray(1024))
    controller.close()
  }
  const previewed=await previewing
  assert.equal(previewed.status,200)
  await previewed.json()
  // The slot is released afterwards.
  await backup()
})

test('bookmark imports run one at a time and reject concurrent work with 429',async()=>{
  const payload=JSON.stringify({entries:[{name:'Held import',url:'https://held-import.example/'}]})
  let controller
  const body=new ReadableStream({start(c){controller=c}})
  const importing=fetch(base+'bookmarks/import',
    {method:'POST',headers:{'Content-Type':'application/json'},body,duplex:'half'})
  controller.enqueue(new TextEncoder().encode(payload.slice(0,10)))
  try{
    // An invalid import is rejected without side effects if it happens
    // to run before the held import reaches the server.
    let busy
    for(let attempt=0;attempt<100 && busy?.status!==429;attempt++){
      busy=await fetch(base+'bookmarks/import',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({entries:[]})})
      if(busy.status!==429) await busy.text()
    }
    assert.equal(busy.status,429)
    assert.match((await busy.json()).error,/already running/)
  }finally{
    controller.enqueue(new TextEncoder().encode(payload.slice(10)))
    controller.close()
  }
  const imported=await importing
  assert.equal(imported.status,200)
  assert.deepEqual(await imported.json(),{links:1,folders:0,duplicates:0})
})

test('bookmark import plans duplicates and empty folders before decoding favicons',async()=>{
  const {default:sharp}=await import('sharp')
  const existing=await add({name:'Already here',url:'https://planned-duplicate.example/'})
  const png=await sharp({create:{width:256,height:256,channels:4,background:'red'}}).png().toBuffer()
  // Distinct favicon strings, so decoding every one would take over a
  // second; planning first means none of them is decoded at all.
  const entries=[{name:'Duplicates',children:Array.from({length:300},(_,i)=>({
    name:'Duplicate '+i,url:existing.url,
    favicon:'data:image/png;base64,'+Buffer.concat([png,Buffer.from('variant-'+i)]).toString('base64')
  }))}]
  const start=performance.now()
  const result=await fetch(base+'bookmarks/import',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({entries})})
  assert.equal(result.status,200)
  assert.deepEqual(await result.json(),{links:0,folders:0,duplicates:300})
  assert.ok(performance.now()-start<1000,'duplicate favicons were decoded before planning')
})

test('a dashboard change during favicon decoding rejects the import with 409',async()=>{
  const {default:sharp}=await import('sharp')
  const png=await sharp({create:{width:256,height:256,channels:4,background:'green'}}).png().toBuffer()
  const entries=Array.from({length:150},(_,i)=>({
    name:'Concurrent '+i,url:'https://concurrent-import.example/'+i,
    favicon:'data:image/png;base64,'+Buffer.concat([png,Buffer.from('variant-'+i)]).toString('base64')
  }))
  const importing=fetch(base+'bookmarks/import',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({entries})})
  let settled=false
  importing.then(()=>{settled=true},()=>{settled=true})
  // Keep changing the dashboard until the import finishes, so at least
  // one change lands while favicons are being decoded.
  for(let i=0;!settled && i<100;i++){
    await add({name:'Concurrent edit '+i})
    await new Promise(resolve=>setTimeout(resolve,10))
  }
  const result=await importing
  assert.equal(result.status,409)
  assert.match((await result.json()).error,/changed while importing/)
  assert.ok(!(await items()).some(item=>item.url?.startsWith('https://concurrent-import.example/')))
})

test('restore rejects near-maximum IDs and oversized positions but remaps the boundary',async()=>{
  const original=await items()
  const data=await backup()
  const crafted=(id,position)=>changeBackup(data,
    `DELETE FROM items; INSERT INTO items(id,name,url,parent,position) VALUES (${id},'Crafted',NULL,NULL,${position})`)
  for(const invalid of [
    crafted(Number.MAX_SAFE_INTEGER-1,1),
    crafted(Number.MAX_SAFE_INTEGER-99999,1),
    crafted(1,100001),
    crafted(1,Number.MAX_SAFE_INTEGER)
  ]) assert.equal((await upload('preview',invalid)).status,400)
  assert.deepEqual(await items(),original)
  // The largest accepted ID (and position) restores, but near-limit IDs
  // are remapped to small sequential ones. Keeping them would let the
  // next insert generate an ID above the restore limit, so a fresh
  // export would fail its own preview.
  const boundaryId=Number.MAX_SAFE_INTEGER-100000
  const boundary=changeBackup(data,`DELETE FROM items;
    INSERT INTO items(id,name,url,parent,position) VALUES (${boundaryId},'Boundary folder',NULL,NULL,100000);
    INSERT INTO items(id,name,url,parent,position) VALUES (${boundaryId-1},'Boundary child','https://boundary.example/',${boundaryId},1)`)
  assert.equal((await restore(boundary,(await preview(boundary)).token)).status,200)
  const restored=await items()
  const folder=restored.find(item=>item.name==='Boundary folder')
  const child=restored.find(item=>item.name==='Boundary child')
  assert.deepEqual(restored.map(item=>item.id).sort((a,b)=>a-b),[1,2])
  assert.equal(child.parent,folder.id)
  const next=await add({name:'After boundary',url:'https://after-boundary.example/'})
  assert.equal(next.id,3)
  // The new export previews and restores cleanly, relationships intact.
  const exported=await backup()
  assert.equal((await restore(exported,(await preview(exported)).token)).status,200)
  const roundTripped=await items()
  assert.deepEqual(roundTripped.map(item=>item.name).sort(),
    ['After boundary','Boundary child','Boundary folder'])
  assert.equal(roundTripped.find(item=>item.name==='Boundary child').parent,
    roundTripped.find(item=>item.name==='Boundary folder').id)
  assert.equal((await restore(data,(await preview(data)).token)).status,200)
  assert.deepEqual(await items(),original)
})

test('remapping near-limit IDs preserves sibling order with mixed NULL and explicit positions',async()=>{
  const original=await items()
  const data=await backup()
  const boundaryId=Number.MAX_SAFE_INTEGER-100000
  // Display order is coalesce(position,id),id, so Third's NULL position
  // sorts by its near-limit ID, after First and Second. Remapping Third
  // to a small ID must not move it ahead of their explicit positions.
  const crafted=changeBackup(data,`DELETE FROM items;
    INSERT INTO items(id,name,url,parent,position) VALUES (41,'First','https://first.example/',NULL,3);
    INSERT INTO items(id,name,url,parent,position) VALUES (42,'Second','https://second.example/',NULL,4);
    INSERT INTO items(id,name,url,parent,position) VALUES (${boundaryId},'Third','https://third.example/',NULL,NULL)`)
  assert.equal((await restore(crafted,(await preview(crafted)).token)).status,200)
  const home=async()=>(await items()).filter(item=>item.parent===null).map(item=>item.name)
  assert.deepEqual(await home(),['First','Second','Third'])
  assert.deepEqual((await items()).map(item=>item.id).sort((a,b)=>a-b),[1,2,3])
  // The preserved order is stored, not just displayed: a second
  // export/restore (now with small IDs, so no remapping) keeps it.
  const exported=await backup()
  assert.equal((await restore(exported,(await preview(exported)).token)).status,200)
  assert.deepEqual(await home(),['First','Second','Third'])
  // Each sibling group is ordered separately, including folder children.
  const nested=changeBackup(data,`DELETE FROM items;
    INSERT INTO items(id,name,url,parent,position) VALUES (41,'Folder',NULL,NULL,1);
    INSERT INTO items(id,name,url,parent,position) VALUES (42,'Nested first','https://nested-first.example/',41,10);
    INSERT INTO items(id,name,url,parent,position) VALUES (43,'Nested second','https://nested-second.example/',41,11);
    INSERT INTO items(id,name,url,parent,position) VALUES (${boundaryId},'Nested third','https://nested-third.example/',41,NULL)`)
  assert.equal((await restore(nested,(await preview(nested)).token)).status,200)
  const folder=(await items()).find(item=>item.name==='Folder')
  assert.deepEqual((await items()).filter(item=>item.parent===folder.id).map(item=>item.name),
    ['Nested first','Nested second','Nested third'])
  const nestedExport=await backup()
  assert.equal((await restore(nestedExport,(await preview(nestedExport)).token)).status,200)
  const restoredFolder=(await items()).find(item=>item.name==='Folder')
  assert.deepEqual((await items()).filter(item=>item.parent===restoredFolder.id).map(item=>item.name),
    ['Nested first','Nested second','Nested third'])
  assert.equal((await restore(data,(await preview(data)).token)).status,200)
  assert.deepEqual(await items(),original)
})

test('restore resets the ID sequence, recovering a poisoned dashboard via an empty backup',async()=>{
  const original=await items()
  const data=await backup()
  const maxId=Math.max(...original.map(item=>item.id))
  // Simulate a dashboard poisoned by an earlier near-maximum restore.
  const poison=new DatabaseSync(process.env.DB_FILE)
  try{
    poison.exec("DELETE FROM sqlite_sequence WHERE name='items'")
    poison.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('items',?)").run(Number.MAX_SAFE_INTEGER-1)
  }finally{poison.close()}
  const empty=changeBackup(data,'DELETE FROM items')
  assert.equal((await restore(empty,(await preview(empty)).token)).status,200)
  assert.deepEqual(await items(),[])
  const first=await add({name:'Recovered'})
  assert.equal(first.id,1)
  await fetch(base+'items/'+first.id,{method:'DELETE'})
  assert.equal((await restore(data,(await preview(data)).token)).status,200)
  assert.deepEqual(await items(),original)
  const next=await add({name:'After restore'})
  assert.equal(next.id,maxId+1)
  await fetch(base+'items/'+next.id,{method:'DELETE'})
  // Export/restore round-trip leaves items and the sequence unchanged.
  const roundTrip=await backup()
  assert.equal((await restore(roundTrip,(await preview(roundTrip)).token)).status,200)
  assert.deepEqual(await items(),original)
})

test('restore keeps the three newest pre-restore snapshots beside the database',async()=>{
  const snapshots=()=>readdirSync(dir).filter(file=>/^live\.pre-restore-\d{4}-.*\.sqlite$/.test(file)).sort()
  for(const stamp of ['2020-01-01T00-00-00.000Z-aaaaaaaa','2020-01-02T00-00-00.000Z-bbbbbbbb',
    '2020-01-03T00-00-00.000Z-cccccccc','2020-01-04T00-00-00.000Z-dddddddd']){
    writeFileSync(join(dir,'live.pre-restore-'+stamp+'.sqlite'),'old snapshot')
  }
  writeFileSync(join(dir,'live.pre-restore-notes.txt'),'not a snapshot')
  writeFileSync(join(dir,'other.pre-restore-2020-01-01T00-00-00.000Z-aaaaaaaa.sqlite'),'other database')
  const data=await backup()
  const before=snapshots()
  await preview(data)
  assert.deepEqual(snapshots(),before)
  const marker=await add({name:'Before restore'})
  const reviewed=await preview(data)
  assert.equal((await restore(data,reviewed.token)).status,200)
  assert.ok(!(await items()).some(item=>item.id===marker.id))
  const kept=snapshots()
  assert.equal(kept.length,3)
  assert.ok(kept.every(file=>!file.includes('2020-')))
  assert.ok(readdirSync(dir).includes('live.pre-restore-notes.txt'))
  assert.ok(readdirSync(dir).includes('other.pre-restore-2020-01-01T00-00-00.000Z-aaaaaaaa.sqlite'))
  // The new snapshot holds the dashboard as it was before the restore.
  const [created]=kept.filter(file=>!before.includes(file))
  const newest=join(dir,created)
  assert.equal(statSync(newest).mode&0o777,0o600)
  const snapshot=new DatabaseSync(newest,{readOnly:true})
  try{
    assert.equal(snapshot.prepare('SELECT name FROM items WHERE id=?').get(marker.id).name,'Before restore')
  }finally{snapshot.close()}
})

test('a maximum-size stored image remains editable and larger images are rejected',async()=>{
  const prefix='data:image/webp;base64,'
  const image=prefix+'A'.repeat(500000-prefix.length)
  const item=await add({name:'Large image',url:'https://large.example/',image})
  assert.equal(item.image.length,500000)
  const put=(id,body)=>fetch(base+'items/'+id,{method:'PUT',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  const renamed=await put(item.id,{...item,name:'Renamed large image'})
  assert.equal(renamed.status,200)
  assert.equal((await renamed.json()).image,image)
  const post=body=>fetch(base+'items',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  assert.equal((await post({name:'Too large',url:'https://large.example/2',image:image+'A'})).status,400)
  assert.equal((await post({name:'Padded',pad:'x'.repeat(512*1024)})).status,413)
  // A near-cap image from an older backup restores and stays editable.
  const legacyImage=prefix+'B'.repeat(499999-prefix.length)
  const legacy=changeBackup(await backup(),
    "UPDATE items SET image='"+legacyImage+"' WHERE id="+item.id)
  assert.equal((await restore(legacy,(await preview(legacy)).token)).status,200)
  const saved=(await items()).find(row=>row.id===item.id)
  assert.equal(saved.image,legacyImage)
  assert.equal((await put(item.id,{...saved,name:'Legacy renamed'})).status,200)
  await fetch(base+'items/'+item.id,{method:'DELETE'})
})

test('aggregate stored-data budget blocks growth but allows non-growing edits',async()=>{
  const existing=(await items()).find(item=>item.url && !item.image && !item.imageSource)
  const prefix='data:image/webp;base64,'
  const image=prefix+'A'.repeat(500000-prefix.length)
  const db=new DatabaseSync(process.env.DB_FILE)
  try{
    const insert=db.prepare("INSERT INTO items(name,url,parent,image) VALUES ('Budget filler',?,NULL,?)")
    db.exec('BEGIN')
    for(let i=0;i<202;i++) insert.run('https://budget.example/'+i,image)
    db.exec('COMMIT')
  }finally{db.close()}
  try{
    const post=(path,body)=>fetch(base+path,{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    assert.equal((await post('items',{name:'One more',url:'https://budget.example/extra'})).status,400)
    assert.equal((await post('bookmarks/import',
      {entries:[{name:'Imported',url:'https://budget.example/import'}]})).status,400)
    const put=changes=>fetch(base+'items/'+existing.id,{method:'PUT',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({...existing,...changes})})
    assert.equal((await put({name:existing.name})).status,200)
    assert.equal((await put({name:existing.name+'x'})).status,400)
    // Export still works, but the over-budget backup cannot be restored.
    assert.equal((await upload('preview',await backup())).status,400)
  }finally{
    const cleanup=new DatabaseSync(process.env.DB_FILE)
    try{cleanup.exec("DELETE FROM items WHERE name='Budget filler'")}
    finally{cleanup.close()}
  }
})

test('half-page rows are bounded by page usage so an exported backup restores again',async()=>{
  // Regression: rows just over half a SQLite page occupy a whole leaf
  // page each, so the 96 MiB logical budget alone allowed about 70 MiB
  // of these links to export as a 137 MiB backup that preview then
  // rejected as over the 128 MiB restore limit.
  const existingLinks=(await items()).filter(item=>item.url).length
  let imported=0,rejected
  try{
    for(let batch=0;batch<8 && !rejected;batch++){
      const entries=Array.from({length:5000},(_,index)=>({name:'Site',
        url:'https://example.org/'+batch+'/'+index+'/'+'a'.repeat(2070)}))
      const result=await fetch(base+'bookmarks/import',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({entries})})
      if(result.status===200) imported+=(await result.json()).links
      else rejected=result
    }
    assert.ok(rejected,'the page budget never rejected an import')
    assert.equal(rejected.status,400)
    assert.match((await rejected.json()).error,/too large to back up/)
    assert.ok(imported>=25000,'imports were rejected well below the page budget')
    const data=await backup()
    assert.ok(data.length>100*1024*1024,'export is not near the restore limit')
    assert.ok(data.length<=128*1024*1024,'export exceeds the 128 MiB restore limit')
    // Preview immediately after export, then restore the same file: a
    // backup the dashboard produces must always be restorable, with no
    // spurious 429 from the export that just finished.
    const reviewed=await preview(data)
    assert.equal(reviewed.links,existingLinks+imported)
    const restored=await restore(data,reviewed.token)
    assert.equal(restored.status,200)
    assert.equal((await restored.json()).links,reviewed.links)
  }finally{
    const cleanup=new DatabaseSync(process.env.DB_FILE)
    try{cleanup.exec('PRAGMA foreign_keys=OFF; DELETE FROM items WHERE length(url)>2000')}
    finally{cleanup.close()}
  }
})

test('a near-budget export with links interleaved across folders restores again',async()=>{
  // Regression: backup inspection walks the tree folder by folder, so
  // reinserting rows in that order interleaves IDs from different
  // folders. The resulting page splits grew this valid 116 MiB export
  // past the 120 MiB page budget on restore, even though preview had
  // accepted it. Restore must insert in ascending ID order, packing
  // pages as they were when the dashboard was created and exported.
  // Positions are stored values, set here in reverse ID order within
  // each folder; insertion order must not change them or the display
  // order they define.
  try{
    const db=new DatabaseSync(process.env.DB_FILE)
    try{
      const insert=db.prepare('INSERT INTO items(id,name,url,parent,position) VALUES (?,?,?,?,?)')
      db.exec('PRAGMA foreign_keys=OFF; BEGIN; DELETE FROM items')
      for(let id=1;id<=10;id++) insert.run(id,'Folder',null,null,11-id)
      for(let i=0;i<89000;i++){
        insert.run(11+i,'Site','https://example.org/'+i+'/'+'a'.repeat(1040),1+(i%10),8900-Math.floor(i/10))
      }
      db.exec('COMMIT')
    }finally{db.close()}
    const data=await backup()
    assert.ok(data.length>110*1024*1024,'export is not near the page budget')
    assert.ok(data.length<=120*1024*1024,'export exceeds the page budget')
    const reviewed=await preview(data)
    assert.deepEqual({folders:reviewed.folders,links:reviewed.links},{folders:10,links:89000})
    const restored=await restore(data,reviewed.token)
    assert.equal(restored.status,200)
    assert.equal((await restored.json()).links,89000)
    const check=new DatabaseSync(process.env.DB_FILE,{readOnly:true})
    try{
      const mismatched=check.prepare(`SELECT count(*) AS count FROM items WHERE
        (id<=10 AND (url IS NOT NULL OR parent IS NOT NULL OR position!=11-id)) OR
        (id>10 AND (parent!=1+((id-11)%10) OR position!=8900-(id-11)/10))`).get().count
      assert.equal(mismatched,0)
      const order=check.prepare('SELECT id FROM items WHERE parent=1 ORDER BY coalesce(position,id),id').all()
      assert.equal(order.length,8900)
      assert.equal(order[0].id,89001)
      assert.equal(order.at(-1).id,11)
    }finally{check.close()}
  }finally{
    const cleanup=new DatabaseSync(process.env.DB_FILE)
    try{cleanup.exec('PRAGMA foreign_keys=OFF; DELETE FROM items')}finally{cleanup.close()}
  }
})
