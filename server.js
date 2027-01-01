import {planImport} from './public/bookmarks.js'
import {imageSources,chromeFavicon,searchProviders} from './artwork.js'
import {files,iconCatalog,suggest,matchingProvider,directLookupEnabled,matchedImage,logMatchingConfig,logMatching} from './icons.js'
import {chmodSync,existsSync,createReadStream,readdirSync,unlinkSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join,parse} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {fileURLToPath} from 'node:url'
if(existsSync('.env')) process.loadEnvFile()
import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {readFile,mkdtemp,open,rm} from 'node:fs/promises'
import {sites} from './public/sites.js'
import openapi from './public/openapi.js'

const shutdown = new AbortController()
const dashboardOrigin = process.env.DASH_ORIGIN ? new URL(process.env.DASH_ORIGIN) : null
const dbFile=process.env.DB_FILE || 'dashboard.sqlite'
const db = new DatabaseSync(dbFile)
db.exec('CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, url TEXT, parent INTEGER REFERENCES items ON DELETE CASCADE, image TEXT)')
const columns=db.prepare('PRAGMA table_info(items)').all().map(column=>column.name)
if(!columns.includes('imageSource')) db.exec('ALTER TABLE items ADD COLUMN imageSource TEXT')
if(!columns.includes('position')) db.exec('ALTER TABLE items ADD COLUMN position INTEGER')
if(!columns.includes('backgroundColor')) db.exec('ALTER TABLE items ADD COLUMN backgroundColor TEXT')
const legacySettingsSchema='CREATE TABLE settings(id INTEGER PRIMARY KEY CHECK(id=1), title TEXT NOT NULL, theme TEXT NOT NULL)'
if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='settings'").get()) db.exec(legacySettingsSchema)
if(!db.prepare('PRAGMA table_info(settings)').all().some(column=>column.name==='tilesPerRow')){
  db.exec('ALTER TABLE settings ADD COLUMN tilesPerRow INTEGER NOT NULL DEFAULT 5')
}
const tileSettingsSchema=legacySettingsSchema.slice(0,-1)+', tilesPerRow INTEGER NOT NULL DEFAULT 5)'
if(!db.prepare('PRAGMA table_info(settings)').all().some(column=>column.name==='linkTarget')){
  db.exec("ALTER TABLE settings ADD COLUMN linkTarget TEXT NOT NULL DEFAULT 'new'")
}
db.exec("INSERT OR IGNORE INTO settings(id,title,theme) VALUES (1,'TZLab Dash','light')")
const readSettings=db.prepare('SELECT title,theme,tilesPerRow,linkTarget FROM settings WHERE id=1')
const saveSettings=db.prepare('UPDATE settings SET title=?,theme=?,tilesPerRow=?,linkTarget=? WHERE id=1')
const insert = db.prepare('INSERT INTO items(name,url,parent,image,imageSource,backgroundColor) VALUES (?,?,?,?,?,?)')
if (!db.prepare('PRAGMA user_version').get().user_version) {
  db.exec('BEGIN')
  function seed(index,parent=null) {
    const [name,host] = sites[index]
    insert.run(name,'https://'+host,parent,null,null,null)
  }
  for(let i=0;i<10;i++) seed(i)
  for(const [name,indices] of [['Design',[13,10,9,6]],['Work',[5,2,12,6]]]){
    const folder = insert.run(name,null,null,null,null,null).lastInsertRowid
    indices.forEach(i=>seed(i,folder))
  }
  seed(11)
  seed(14)
  db.exec('PRAGMA user_version=1; COMMIT')
}
const types = {html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml'}
const itemFields='id,name,url,parent,image,imageSource,backgroundColor'
const find=db.prepare('SELECT '+itemFields+' FROM items WHERE id=?')
// Untouched tiles retain their creation order. New IDs sort after all saved positions.
const tileOrder='ORDER BY coalesce(position,id),id'
const listItems=db.prepare('SELECT '+itemFields+' FROM items '+tileOrder)
const siblings=db.prepare('SELECT id FROM items WHERE parent IS ? AND id!=? '+tileOrder)
const setPosition=db.prepare('UPDATE items SET position=? WHERE id=?')
function placeItem(id,parent,position){
  const ids=siblings.all(parent,id).map(row=>row.id)
  if(position===undefined) position=ids.length+1
  check(Number.isSafeInteger(position) && position>=1 && position<=ids.length+1,'Invalid tile position')
  ids.splice(position-1,0,id)
  ids.forEach((itemId,index)=>setPosition.run(index+1,itemId))
  return position
}
function transaction(write,allowNonGrowing=true,message='The dashboard is too large to back up safely. Delete or shrink some tiles before adding more.'){
  const before=databaseBytes()
  db.exec('BEGIN IMMEDIATE')
  try{
    write()
    // Check live page usage inside the transaction, so a write that
    // would push the exported backup over the page budget (see
    // maxDatabaseBytes) rolls back instead of committing. Writes that
    // do not grow page usage stay allowed on a legacy dashboard already
    // over budget, so it can be shrunk back under it; restore passes
    // false, so a restored dashboard always fits the budget.
    const after=databaseBytes()
    check(after<=maxDatabaseBytes || (allowNonGrowing && after<=before),message)
    db.exec('COMMIT')
  }catch(error){
    db.exec('ROLLBACK')
    throw error
  }
}
function check(ok,message='Invalid item',status=400){
  if(!ok) throw Object.assign(new Error(message),{status})
}
// Control and bidirectional-formatting characters can make a shared tile
// or title visually impersonate another one.
const unsafeText=/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/
function validateSettings({title,theme,tilesPerRow=readSettings.get().tilesPerRow,linkTarget=readSettings.get().linkTarget},legacy=false){
  check(typeof title==='string' && title.trim() && title.length<=80 && (legacy || !unsafeText.test(title)),'Enter a dashboard title of 1 to 80 characters.')
  check(theme==='light' || theme==='dark','Choose a light or dark theme.')
  check(Number.isInteger(tilesPerRow) && tilesPerRow>=2 && tilesPerRow<=12,'Choose between 2 and 12 tiles per row.')
  check(['new','same'].includes(linkTarget),'Choose a new tab or the same tab.')
  return {title:title.trim(),theme,tilesPerRow,linkTarget}
}
const importLimit=128*1024*1024
// A stored image may be up to 500,000 bytes. The JSON body limit leaves
// room for that image plus the longest name and URL, so any stored image
// can be sent back unchanged when editing other fields. Images in older
// backups (under 500,000 bytes) therefore remain editable too.
const maxImageBytes=500000
const maxBodyBytes=512*1024
// Aggregate budget for stored bookmark text and images, enforced on
// create, edit, bookmark import and restore.
const maxStoredBytes=96*1024*1024
// Logical bytes alone do not bound the exported file: a row just over
// half a SQLite page occupies a whole leaf page, so about 70 MiB of
// such rows exports as about 137 MiB, over the 128 MiB restore limit.
// Also bound live page usage, checked in transaction() on every write,
// with margin below the restore limit for schema and interior pages,
// so an exported backup stays small enough to restore again.
const maxDatabaseBytes=120*1024*1024
async function readJSON(req,limit=maxBodyBytes){
  const contentType=req.headers['content-type']?.split(';')[0].trim().toLowerCase()
  check(contentType==='application/json','Expected JSON',415)
  // Count bytes, not UTF-16 code units, so multibyte text cannot expand
  // the request well past the documented limit.
  const chunks=[]
  let size=0
  for await(const part of req){
    size+=part.length
    check(size<limit,'Request too large',413)
    chunks.push(part)
  }
  const parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  check(parsed && typeof parsed==='object' && !Array.isArray(parsed),'Invalid JSON object')
  return parsed
}
function validateFields({name,url,image,imageSource,backgroundColor},suggestion=false,legacy=false){
  // legacy is true for a whole restored row, or {name,url} naming the exact
  // stored values an edit may keep while changing other fields.
  const keepName=legacy===true || legacy?.name
  const keepUrl=legacy===true || legacy?.url
  check(typeof name==='string' && (suggestion || name.trim()) && name.length<=100 && (keepName || !unsafeText.test(name)),'Enter a name')
  check(url===null || (typeof url==='string' && url.length<=4096 && /^https?:\/\//i.test(url) && URL.canParse(url)),'Enter a valid HTTP or HTTPS address')
  // Suggestions may inspect a credentialled address without storing it, and
  // older backups may already contain one. New and edited bookmarks may not:
  // credentials would otherwise sit in SQLite, exports and tile links.
  if(url && !suggestion && !keepUrl){
    const parsed=new URL(url)
    check(!parsed.username && !parsed.password,'Remove credentials from the website address')
  }
  check(backgroundColor===null || (typeof backgroundColor==='string' && /^#[0-9a-f]{6}$/i.test(backgroundColor)),'Invalid tile background colour')
  check(typeof image!=='string' || Buffer.byteLength(image)<=maxImageBytes,'Image too large.')
  const isIcon=!suggestion && typeof image==='string' && image.startsWith('/icons/') && image.endsWith('.svg') && files.has(image.slice(7,-4))
  check(image===null || isIcon || (typeof image==='string' && /^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/.test(image)),'Invalid image')
  check(imageSource===null || (isIcon && imageSource==='library') || (!suggestion && imageSources.includes(imageSource) && image?.startsWith('data:image/webp;base64,')),'Invalid image source')
}

// The dashboard is unauthenticated, so keep other sites from framing it,
// embedding its assets or learning its address from outbound links. Inline
// styles are still needed for the tile layout and artwork positioning.
const securityHeaders={
  'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Cross-Origin-Opener-Policy':'same-origin',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Permissions-Policy':'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
  'Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY'
}
// The same bounds apply to live writes and backup restore, so anything the
// dashboard can create, import or move can be exported and restored again.
const maxItems=100000
const maxFolderDepth=64
const countItems=db.prepare('SELECT count(*) AS count FROM items')
function checkCapacity(additional){
  check(countItems.get().count+additional<=maxItems,
    'The dashboard can contain at most 100,000 items. Delete something before adding more.')
}
const byteLength=value=>value?Buffer.byteLength(value):0
function storedBytes({name,url,image,imageSource,backgroundColor}){
  return byteLength(name)+byteLength(url)+byteLength(image)+byteLength(imageSource)+byteLength(backgroundColor)
}
// length() counts characters for TEXT, so cast to BLOB for byte counts.
const totalStoredBytes=db.prepare(`SELECT coalesce(sum(
  length(cast(name as blob))+coalesce(length(cast(url as blob)),0)+
  coalesce(length(cast(image as blob)),0)+coalesce(length(cast(imageSource as blob)),0)+
  coalesce(length(cast(backgroundColor as blob)),0)),0) AS bytes FROM items`)
// Export uses VACUUM INTO, which drops freelist pages and compacts
// fragmented ones, so live used pages bound the exported size. Counting
// fragmented pages is conservative: it can only reject a write whose
// export would have fitted, never allow one whose export would not.
const databaseSize=db.prepare(`SELECT (page_count-freelist_count)*page_size AS bytes
  FROM pragma_page_count(),pragma_freelist_count(),pragma_page_size()`)
const databaseBytes=()=>databaseSize.get().bytes
function checkStoredBytes(next,current){
  // A dashboard already over budget (written before this limit existed)
  // can still be edited, as long as the edit does not grow stored data;
  // exact unchanged legacy values therefore stay editable and tiles can
  // be shrunk back under the budget.
  check(next<=maxStoredBytes || next<=current,
    'The dashboard can store at most 96 MiB of bookmark text and images. Delete or shrink some tiles before adding more.')
}
function folderDepth(id){
  let depth=0
  for(let current=id;current!==null;){
    const row=find.get(current)
    if(!row || row.url!==null) break
    depth++
    current=row.parent
    if(depth>maxItems) break
  }
  return depth
}
const subtreeHeight=db.prepare(`
  WITH RECURSIVE contents(id,url,depth) AS (
    SELECT id,url,1 FROM items WHERE id=?
    UNION ALL
    SELECT i.id,i.url,c.depth+1 FROM items i JOIN contents c ON i.parent=c.id
  )
  SELECT coalesce(max(depth),0) AS height FROM contents WHERE url IS NULL
`)
function checkPlacement(parent,height,currentMaxDepth=0){
  if(!height) return
  const resulting=(parent===null?0:folderDepth(parent))+height
  // A move that does not make an already over-deep legacy subtree deeper is
  // still allowed, so it can be moved back towards Home.
  check(resulting<=Math.max(maxFolderDepth,currentMaxDepth),
    'Folders can be nested at most 64 levels deep.')
}
// Expensive unauthenticated work is bounded in parallel as well as in size:
// logo lookups fan out to providers, database operations stream up to
// 128 MiB through /tmp and block on SQLite, and a bookmark import buffers
// 32 MiB and decodes favicons. Excess requests fail fast with 429 rather
// than queueing behind work the caller cannot see.
let activeSuggestions=0
let activeDatabaseOperations=0
let databaseCleanup=Promise.resolve()
let activeBookmarkImports=0
const instance=randomUUID()
const dashboardRevision=db.prepare('SELECT total_changes() AS changes, data_version FROM pragma_data_version')
const descendantCounts=db.prepare(`
  WITH RECURSIVE contents(id,url) AS (
    SELECT id,url FROM items WHERE parent=?
    UNION ALL
    SELECT i.id,i.url FROM items i JOIN contents c ON i.parent=c.id
  )
  SELECT count(url) AS links, count(*)-count(url) AS folders FROM contents
`)
const orderedChildren=db.prepare('SELECT id FROM items WHERE parent IS ? '+tileOrder)
function removalToken(id){
  return createHash('sha256').update(instance).update(JSON.stringify([id,dashboardRevision.get()])).digest('hex')
}
function removeFolder(id,{action,token}){
  check(action==='keep' || action==='delete','Choose whether to keep or delete the contents.')
  transaction(()=>{
    check(token===removalToken(id),'Dashboard changed. Click Delete again to review the folder.',409)
    const folder=find.get(id)
    check(folder?.url===null,'Folder missing',404)
    if(action==='keep'){
      // Replace the folder in its parent's ordering with its direct children.
      const children=orderedChildren.all(id)
      const order=orderedChildren.all(folder.parent).flatMap(row=>row.id===id?children:[row])
      db.prepare('UPDATE items SET parent=? WHERE parent=?').run(folder.parent,id)
      order.forEach((row,index)=>setPosition.run(index+1,row.id))
    }
    db.prepare('DELETE FROM items WHERE id=?').run(id)
  })
}
const settingsSchema=db.prepare("SELECT sql FROM sqlite_schema WHERE name='settings'").get().sql
const schema=db.prepare("SELECT sql FROM sqlite_schema WHERE name='items'").get().sql

// Only read ordinary dashboard tables. Never execute uploaded SQL or replace the live file.
function inspectBackup(path){
  let source
  try{
    source=new DatabaseSync(path,{readOnly:true})
    source.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const tables=source.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name!='sqlite_sequence'").all()
    const uncoloured=schema.replace(', backgroundColor TEXT','')
    const unordered=uncoloured.replace(', position INTEGER','')
    const legacy=unordered.replace(', imageSource TEXT','')
    const items=tables.find(t=>t.name==='items' && t.type==='table')
    const settings=tables.find(t=>t.name==='settings' && t.type==='table')
    check(source.prepare('PRAGMA user_version').get().user_version===1 &&
      tables.length===(settings?2:1) && (!settings || settings.sql===settingsSchema || settings.sql===tileSettingsSchema || settings.sql===legacySettingsSchema) &&
      [schema,uncoloured,unordered,legacy].includes(items?.sql),'Choose a TZLab Dash SQLite backup.')
    check(source.prepare('PRAGMA quick_check(1)').get().quick_check==='ok','The backup is damaged.')
    let appearance=null
    if(settings){
      const saved=source.prepare('SELECT * FROM settings LIMIT 2').all()
      check(saved.length===1 && saved[0].id===1,'Invalid dashboard settings.')
      appearance=validateSettings(saved[0],true)
    }
    // Bound the work a crafted backup can make the server and browser do.
    // The file-size limit alone allows millions of tiny rows.
    check(source.prepare('SELECT count(*) AS count FROM items').get().count<=maxItems,
      'This backup contains too many items.')
    // A folder can be older than its parent. Walk from Home so parents
    // are inserted first and unreachable rows (cycles or orphans) fail.
    const children=new Map()
    const savedRows=source.prepare('SELECT * FROM items ORDER BY id').all()
    let stored=0
    for(const row of savedRows){
      if(items.sql===legacy) row.imageSource=null
      if(items.sql===legacy || items.sql===unordered) row.position=null
      if(items.sql!==schema) row.backgroundColor=null
      // Positions run 1..siblings, so maxItems bounds them too. IDs need
      // headroom for a full dashboard of future inserts: a near-maximum ID
      // would poison AUTOINCREMENT so every later insert fails. Accepted
      // IDs near this limit are remapped on restore (see restoreDatabase).
      check(row.position===null || (Number.isSafeInteger(row.position) && row.position>0 && row.position<=maxItems),'Invalid tile position.')
      check(Number.isSafeInteger(row.id) && row.id>0 && row.id<=Number.MAX_SAFE_INTEGER-maxItems,'Invalid item ID.')
      validateFields(row,false,true)
      stored+=storedBytes(row)
      if(!children.has(row.parent)) children.set(row.parent,[])
      children.get(row.parent).push(row)
    }
    check(stored<=maxStoredBytes,
      'This backup contains more than 96 MiB of bookmark text and images, so it cannot be restored.')
    const rows=children.get(null) || []
    const depths=new Map(rows.map(row=>[row.id,1]))
    let folders=0
    for(const row of rows){
      if(row.url!==null) continue
      folders++
      for(const child of children.get(row.id) || []){
        const depth=depths.get(row.id)+1
        check(child.url!==null || depth<=maxFolderDepth,'This backup contains folders nested too deeply.')
        depths.set(child.id,depth)
        rows.push(child)
      }
    }
    check(rows.length===savedRows.length,'Invalid folder structure.')
    return {rows,appearance,counts:{folders,links:rows.length-folders}}
  }catch(error){
    if(error.status) throw error
    check(false,'Cannot read this file. Choose a valid TZLab Dash SQLite backup.')
  }finally{source?.close()}
}

function restoreDatabase(rows,appearance){
  const restore=db.prepare('INSERT INTO items(id,name,url,parent,image,imageSource,position,backgroundColor) VALUES (?,?,?,?,?,?,?,?)')
  // Insert in ascending ID order to avoid page splits on large restores.
  // The remapping below preserves this order even for near-limit IDs.
  const ordered=[...rows].sort((a,b)=>a.id-b.id)
  const maxId=ordered.at(-1)?.id??0
  // Accepted IDs can still be too near the restore limit: filling the
  // dashboard from there would generate IDs above it, so the next export
  // would fail its own preview. Remap such restores to small sequential
  // IDs (in original ID order, parents rewritten through the same map);
  // ordinary restores keep their IDs unchanged.
  const remapped=new Map()
  const positions=new Map()
  if(maxId>Number.MAX_SAFE_INTEGER-2*maxItems){
    ordered.forEach((row,index)=>remapped.set(row.id,index+1))
    // Display order is coalesce(position,id),id, so a NULL position sorts
    // by ID: remapping a near-limit ID to a small one would move that tile
    // ahead of siblings with explicit positions. Freeze each sibling
    // group's original order as explicit one-based positions instead.
    const groups=new Map()
    for(const row of rows){
      if(!groups.has(row.parent)) groups.set(row.parent,[])
      groups.get(row.parent).push(row)
    }
    for(const group of groups.values()){
      group.sort((a,b)=>(a.position??a.id)-(b.position??b.id)||a.id-b.id)
        .forEach((row,index)=>positions.set(row.id,index+1))
    }
  }
  const restoredId=id=>remapped.get(id)??id
  // inspectBackup has already validated the rows as a reachable tree.
  // Deleting with foreign keys on scans the whole table for children of
  // every row (there is no parent index), which takes minutes for tens
  // of thousands of large rows, so turn enforcement off for this
  // synchronous replace and verify the references explicitly before
  // committing. The pragma is a no-op inside a transaction, so toggle
  // it outside; no other request can run while this synchronous code
  // holds the connection.
  db.exec('PRAGMA foreign_keys=OFF')
  try{
    transaction(()=>{
      db.exec('DELETE FROM items')
      for(const {id,name,url,parent,image,imageSource,position,backgroundColor} of ordered){
        restore.run(restoredId(id),name,url,parent===null?null:restoredId(parent),
          image,imageSource,positions.get(id)??position,backgroundColor)
      }
      check(!db.prepare('PRAGMA foreign_key_check').get(),'Invalid folder structure.')
      if(appearance) saveSettings.run(appearance.title,appearance.theme,appearance.tilesPerRow,appearance.linkTarget)
      // DELETE never lowers sqlite_sequence, so reset it to the restored
      // maximum (or clear it when empty). A previous dashboard's high IDs
      // must not keep poisoning inserts after the restore.
      db.exec("DELETE FROM sqlite_sequence WHERE name='items'")
      const sequence=remapped.size||maxId
      if(sequence) db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('items',?)").run(sequence)
    },false,'This backup would use more than 120 MiB of database pages, so it cannot be restored.')
  }finally{db.exec('PRAGMA foreign_keys=ON')}
}

// Keep a few timestamped copies next to the database file so a restore can
// be undone from the data directory. Best effort: a snapshot failure (full
// or read-only volume) is logged but never blocks the confirmed restore,
// and an in-memory database has no data directory to write to.
function snapshotBeforeRestore(){
  if(dbFile===':memory:') return
  const {dir,name}=parse(dbFile)
  const prefix=name+'.pre-restore-'
  const stamp=new Date().toISOString().replaceAll(':','-')
  const path=join(dir,prefix+stamp+'-'+randomUUID().slice(0,8)+'.sqlite')
  const warn=error=>console.warn(JSON.stringify({event:'restore.snapshot_failed',error:error.message}))
  try{
    db.prepare('VACUUM INTO ?').run(path)
  }catch(error){
    // Remove any partial copy so it is not mistaken for a usable snapshot.
    try{unlinkSync(path)}catch{}
    return warn(error)
  }
  try{
    chmodSync(path,0o600)
    const snapshots=readdirSync(dir||'.')
      .filter(file=>file.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f]{8}\.sqlite$/.test(file.slice(prefix.length)))
      .sort().reverse()
    for(const old of snapshots.slice(3)) unlinkSync(join(dir,old))
  }catch(error){warn(error)}
}

async function databaseRequest(action,req,res,json){
  const exporting=action==='export'
  check(req.method===(exporting?'GET':'POST'),'Method not allowed',405)
  // One export, preview or restore at a time, acquired before streaming
  // the upload so parallel requests cannot fill /tmp or queue on SQLite.
  check(!activeDatabaseOperations,'A database operation is already running. Try again shortly.',429)
  activeDatabaseOperations++
  let dir,released=false
  function release(){
    if(released) return
    released=true
    activeDatabaseOperations--
    if(dir) databaseCleanup=rm(dir,{recursive:true,force:true}).catch(()=>{})
  }
  // Release when the response is flushed, not when stream teardown
  // finishes: a sequential client can otherwise receive an export and
  // start its next operation before the slot frees. The finally below
  // covers errors and disconnected clients, which may never finish.
  res.once('finish',release)
  try{
    // The previous operation released the slot when its response was
    // sent, before deleting its temporary copy, so a sequential client
    // is not rejected for housekeeping. Wait for that deletion here so
    // temporary copies still never overlap in /tmp.
    await databaseCleanup
    dir=await mkdtemp(join(tmpdir(),'tzlab-dash-'))
    const path=join(dir,'backup.sqlite')
    if(exporting){
      db.prepare('VACUUM INTO ?').run(path)
      const stamp=new Date().toISOString().slice(0,19).replaceAll(':','-')
      // Let Node frame the stream. With Content-Length the client can
      // finish before the final EOF read and hit a busy slot on preview.
      res.writeHead(200,{...securityHeaders,
        'Content-Type':'application/vnd.sqlite3',
        'Content-Disposition':'attachment; filename="tzlab-dash-'+stamp+'.sqlite"',
        'Cache-Control':'no-store'
      })
      return await pipeline(createReadStream(path),res)
    }

    const contentType=req.headers['content-type']?.split(';')[0].trim().toLowerCase()
    check(contentType==='application/octet-stream','Expected a SQLite file.',415)
    check(Number(req.headers['content-length']||0)<=importLimit,'Backup exceeds 128 MiB.',413)
    const hash=createHash('sha256').update(instance)
    const file=await open(path,'wx',0o600)
    let size=0
    try{
      for await(const chunk of req){
        size+=chunk.length
        check(size<=importLimit,'Backup exceeds 128 MiB.',413)
        hash.update(chunk)
        await file.writeFile(chunk)
      }
    }finally{await file.close()}
    check(size>0,'The backup file is empty.')
    // Bind confirmation to both the reviewed bytes and the current dashboard.
    const revision=dashboardRevision.get()
    const token=hash.update(JSON.stringify(revision)).digest('hex')
    if(action==='import'){
      check(req.headers['x-backup-token']===token,'The dashboard or file changed. Choose the backup again to review it.',409)
    }
    const {rows,appearance,counts}=inspectBackup(path)
    if(action==='preview'){
      const current=db.prepare('SELECT count(url) AS links, count(*)-count(url) AS folders FROM items').get()
      return json({...counts,appearance,current,token})
    }
    snapshotBeforeRestore()
    restoreDatabase(rows,appearance)
    return json({...counts,appearance:readSettings.get()})
  }finally{release()}
}

async function importBookmarks({entries,parent=null,skipDuplicates=true}){
  check(parent===null || (Number.isSafeInteger(parent) && find.get(parent)?.url===null),'Folder missing')
  check(typeof skipDuplicates==='boolean','Invalid duplicate option')
  let total=0
  function validate(nodes,depth){
    check(Array.isArray(nodes) && nodes.length && depth<=33,'Invalid bookmark tree')
    for(const node of nodes){
      check(++total<=5001 && node && typeof node==='object','Invalid or oversized bookmark list')
      const folder=Array.isArray(node.children)
      check(folder ? node.url===undefined : node.children===undefined && typeof node.url==='string','Invalid bookmark entry')
      validateFields({name:node.name,url:folder?null:node.url,image:null,imageSource:null,backgroundColor:null})
      if(folder) validate(node.children,depth+1)
    }
  }
  validate(entries,0)
  // Plan against the current dashboard before decoding any favicon, so
  // duplicates, folders emptied by deduplication and imports that exceed
  // the capacity or depth limits cost no image work.
  function prepare(){
    check(parent===null || find.get(parent)?.url===null,'Folder missing')
    const existing=db.prepare('SELECT url FROM items WHERE url IS NOT NULL').all()
    const plan=planImport(entries,existing,skipDuplicates)
    checkCapacity(plan.counts.links+plan.counts.folders)
    const height=nodes=>Math.max(0,...nodes.map(node=>node.children?1+height(node.children):0))
    checkPlacement(parent,height(plan.entries))
    return plan
  }
  const planned=prepare()
  const revision=JSON.stringify(dashboardRevision.get())
  // Decode each distinct icon that will be saved once, outside the
  // SQLite transaction.
  const icons=new Map()
  function collect(nodes){
    for(const node of nodes){
      if(node.children) collect(node.children)
      else if(typeof node.favicon==='string') icons.set(node.favicon,null)
    }
  }
  collect(planned.entries)
  for(const value of icons.keys()) icons.set(value,await chromeFavicon(value))
  function save(nodes,destination){
    for(const node of nodes){
      const icon=node.url && icons.get(node.favicon)
      const id=insert.run(node.name.trim(),node.url??null,destination,icon||null,icon?'chrome-favicon':null,null).lastInsertRowid
      if(node.children) save(node.children,id)
    }
  }
  let plan
  transaction(()=>{
    // Decoding yielded the event loop: the destination folder may have
    // been deleted, moved or replaced by a restore, and duplicates,
    // capacity and depth may have changed. Reject rather than save a
    // plan made against a dashboard that no longer exists. The repeated
    // checks below stay authoritative if the revision somehow matches.
    check(JSON.stringify(dashboardRevision.get())===revision,
      'The dashboard changed while importing. Try the import again.',409)
    plan=prepare()
    let added=0
    const measure=nodes=>{
      for(const node of nodes){
        const icon=node.url && icons.get(node.favicon)
        added+=storedBytes({name:node.name.trim(),url:node.url??null,image:icon||null,
          imageSource:icon?'chrome-favicon':null,backgroundColor:null})
        if(node.children) measure(node.children)
      }
    }
    measure(plan.entries)
    const current=totalStoredBytes.get().bytes
    checkStoredBytes(current+added,current)
    save(plan.entries,parent)
  })
  return plan.counts
}

export const server = createServer(async (req,res)=>{
  // A request still active at server.close() can become idle after the initial sweep.
  res.once('finish',()=>{
    if(shutdown.signal.aborted) server.closeIdleConnections()
  })
  function json(data,status=200){
    res.writeHead(status,{...securityHeaders,'Content-Type':'application/json','Cache-Control':'no-store'})
    res.end(JSON.stringify(data))
  }
  const path = req.url.split('?')[0]
  try {
    if(shutdown.signal.aborted) return json({error:'Server shutting down'},503)
    const {host,origin} = req.headers
    const viaIngress = dashboardOrigin && host === dashboardOrigin.host
    check(viaIngress || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host),'Invalid host',403)
    const database=path.match(/^\/api\/database\/(export|preview|import)$/)
    if(database || req.method!=='GET'){
      check(!origin || origin === (viaIngress ? dashboardOrigin.origin : 'http://'+host),'Invalid origin',403)
    }
    if(database) return await databaseRequest(database[1],req,res,json)
    if(path==='/openapi.json' && req.method==='GET') return json(openapi)
    if(path==='/api/bookmarks/import'){
      check(req.method==='POST','Method not allowed',405)
      // Bound before buffering the 32 MiB body, not after parsing it.
      check(!activeBookmarkImports,'A bookmark import is already running. Try again shortly.',429)
      activeBookmarkImports++
      try{
        return json(await importBookmarks(await readJSON(req,32*1024*1024)))
      }finally{activeBookmarkImports--}
    }
    if(path==='/api/settings'){
      if(req.method==='GET') return json(readSettings.get())
      check(req.method==='PUT','Method not allowed',405)
      const settings=await readJSON(req,2048)
      // Keep an unchanged legacy title while editing other appearance fields.
      const keepTitle=typeof settings.title==='string' && settings.title.trim()===readSettings.get().title
      const {title,theme,tilesPerRow,linkTarget}=validateSettings(settings,keepTitle)
      saveSettings.run(title,theme,tilesPerRow,linkTarget)
      return json({title,theme,tilesPerRow,linkTarget})
    }
    if(path==='/api/icons' && req.method==='GET') return json(iconCatalog)
    const icon=path.match(/^\/icons\/([a-z0-9_-]+)\.svg$/)?.[1]
    if(files.has(icon)){
      check(req.method==='GET','Method not allowed',405)
      const svg=await readFile(files.get(icon))
      res.writeHead(200,{...securityHeaders,
        'Content-Type':'image/svg+xml',
        'Cache-Control':'public,max-age=86400',
        'Content-Security-Policy':"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
      })
      return res.end(svg)
    }
    const removal=path.match(/^\/api\/folders\/(\d+)\/removal$/)
    if(removal){
      const id=Number(removal[1])
      if(req.method==='GET'){
        const folder=find.get(id)
        check(folder?.url===null,'Folder missing',404)
        const parentName=folder.parent===null?null:find.get(folder.parent).name
        return json({name:folder.name,parentName,...descendantCounts.get(id),token:removalToken(id)})
      }
      check(req.method==='POST','Method not allowed',405)
      removeFolder(id,await readJSON(req,2048))
      return json({deleted:id})
    }
    const suggestion=path==='/api/suggest'
    if(suggestion && req.method==='GET') return json({provider:matchingProvider(),directLookup:directLookupEnabled(),searchProviders:searchProviders()})
    const route = suggestion ? [] : path.match(/^\/api\/items(?:\/(\d+))?$/)
    if(!route){
      const file = path==='/'?'/index.html':path==='/api/docs'?'/docs.html':path
      check(/^\/(?:favicon\.svg|hills\.svg|index\.html|style\.css|app\.js|bookmarks\.js|sites\.js|docs\.(?:html|css|js))$/.test(file),'Not found',404)
      const data = await readFile(new URL('./public'+file,import.meta.url))
      if(file.endsWith('.html')){
        const {title,theme,tilesPerRow,linkTarget}=validateSettings(readSettings.get(),true)
        const escaped=title.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
        res.writeHead(200,{...securityHeaders,'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
        return res.end(data.toString().replace('data-theme="light"','data-theme="'+theme+'"').replace('{{tilesPerRow}}',tilesPerRow).replace('{{linkTarget}}',linkTarget).replaceAll('{{title}}',()=>escaped))
      }
      res.writeHead(200,{...securityHeaders,'Content-Type':types[file.split('.').pop()]})
      return res.end(data)
    }
    const hasId = route[1]!==undefined
    const id = hasId ? Number(route[1]) : 0
    if(!suggestion && req.method==='GET' && !hasId){
      const items=listItems.all()
      for(const item of items) item.matchedImage=matchedImage(item)
      return json(items)
    }
    if(hasId && ['PUT','PATCH','DELETE'].includes(req.method)){
      check(Number.isSafeInteger(id) && id>=1,'Item missing',404)
    }
    if(req.method==='DELETE' && hasId){
      check(db.prepare('DELETE FROM items WHERE id=?').run(id).changes,'Item missing',404)
      return json({deleted:id})
    }
    if(req.method==='PATCH' && hasId){
      const {parent,position,destination}=await readJSON(req,2048)
      const item=find.get(id)
      check(item,'Item missing',404)
      check(parent===item.parent,'Tile moved to another folder. Refresh and try again.',409)
      if(destination!==undefined){
        check(position===undefined && Number.isSafeInteger(destination) && destination!==id,'Invalid folder drop')
        const target=find.get(destination)
        check(target?.url===null,'Folder missing')
        check(target.parent===parent,'Folder moved. Refresh and try again.',409)
        if(!item.url) checkPlacement(destination,subtreeHeight.get(id).height)
        let slot
        transaction(()=>{
          db.prepare('UPDATE items SET parent=? WHERE id=?').run(destination,id)
          slot=placeItem(id,destination)
        })
        return json({id,parent:destination,position:slot})
      }
      check(position!==undefined,'Choose a position')
      transaction(()=>placeItem(id,parent,position))
      return json({id,parent,position})
    }
    check(hasId ? req.method==='PUT' : req.method==='POST' && !hasId,'Method not allowed',405)
    const body=await readJSON(req)
    const item=id?find.get(id):null
    const {name="",url=null,parent=item?.parent ?? null,image=null,imageSource=null,kind="link"}=body
    const {backgroundColor=item?.backgroundColor ?? null}=body
    const legacy=item && !suggestion ? {
      name:name===item.name || (typeof name==='string' && name.trim()===item.name),
      url:url===item.url
    } : false
    validateFields({name,url,image,imageSource,backgroundColor},suggestion,legacy)
    if(suggestion){
      check(kind==='link' || (kind==='folder' && !url),'Invalid suggestion kind')
      check(name.trim()||url||image,'Enter a website or name')
      const {refresh=false,searchProvider='',searchTerm='',verify=false}=body
      check(['','brave','serpapi'].includes(searchProvider) && typeof verify==='boolean','Invalid logo options')
      check(typeof searchTerm==='string' && (!searchTerm || (searchProvider && /^[\p{L}\p{N} &+’-]{1,80}$/u.test(searchTerm))),'Enter a public brand name without a URL')
      check(typeof refresh==='boolean','Invalid refresh option')
      // Each suggestion can fan out to an AI provider and several logo
      // services. Bound parallel work and paid-quota use.
      check(activeSuggestions<4,'Too many logo lookups are already running. Try again shortly.',429)
      activeSuggestions++
      // Abort outbound AI and artwork work when the client disconnects,
      // not only on shutdown. The response 'close' event also fires after
      // a normal reply, by which time the signal is no longer in use.
      const client=new AbortController()
      const disconnect=()=>client.abort()
      if(res.destroyed) disconnect()
      else res.once('close',disconnect)
      try{
        const result=await suggest({name,url,image,kind,online:body.online===true,refresh,searchProvider,searchTerm:searchTerm.trim(),verify},
          AbortSignal.any([shutdown.signal,client.signal]))
        if(!res.destroyed && !res.writableEnded) return json(result)
      }finally{
        activeSuggestions--
        res.off('close',disconnect)
      }
      return
    }
    check(parent===null || (Number.isSafeInteger(parent) && find.get(parent)?.url===null),'Folder missing')
    if(id){
      check(item,'Item missing',404)
      check(Boolean(item.url)===Boolean(url),'Cannot change item type')
      if(!item.url && item.parent!==parent){
        for(let ancestor=parent;ancestor!==null;ancestor=find.get(ancestor).parent){
          check(ancestor!==id,'Cannot move a folder into itself or its descendants')
        }
        const height=subtreeHeight.get(id).height
        checkPlacement(parent,height,folderDepth(id)+height-1)
      }
      transaction(()=>{
        const current=totalStoredBytes.get().bytes
        checkStoredBytes(current-storedBytes(find.get(id))+
          storedBytes({name:name.trim(),url,image,imageSource,backgroundColor}),current)
        db.prepare('UPDATE items SET name=?,url=?,parent=?,image=?,imageSource=?,backgroundColor=? WHERE id=?').run(name.trim(),url,parent,image,imageSource,backgroundColor,id)
        if(parent!==item.parent || body.position!==undefined) placeItem(id,parent,body.position)
      })
      return json(find.get(id))
    }
    checkCapacity(1)
    if(!url) checkPlacement(parent,1)
    const current=totalStoredBytes.get().bytes
    checkStoredBytes(current+storedBytes({name:name.trim(),url,image,imageSource,backgroundColor}),current)
    let created
    transaction(()=>{created=insert.run(name.trim(),url,parent,image,imageSource,backgroundColor).lastInsertRowid})
    return json(find.get(created),201)
  }catch(error){
    if(res.headersSent || res.destroyed || (shutdown.signal.aborted && error.code==='ECONNRESET')) return
    const status=error.status || (error instanceof SyntaxError?400:error.code==='ENOENT'?404:500)
    if(path==='/api/suggest') logMatching('suggestion.rejected',{httpStatus:status})
    else if(status===500) console.error(error)
    json({error:error.status?error.message:status===500?'Server error':'Invalid request'},status)
  }
})

function stop(signal){
  if(shutdown.signal.aborted) return
  const start=performance.now()
  console.log(JSON.stringify({event:'shutdown.start',signal}))
  // Allow active writes to finish, but bound the wait for slow or stalled clients.
  const deadline=setTimeout(()=>{
    console.warn(JSON.stringify({event:'shutdown.close_connections'}))
    server.closeAllConnections()
  },3000)
  deadline.unref()
  server.close(()=>{
    clearTimeout(deadline)
    db.close()
    console.log(JSON.stringify({event:'shutdown.complete',durationMs:Math.round(performance.now()-start)}))
  })
  shutdown.abort()
}

if(import.meta.main || process.argv[1]===fileURLToPath(import.meta.url)){
  process.on('SIGTERM',stop)
  process.on('SIGINT',stop)
  server.listen(Number(process.env.PORT||3000),process.env.HOST||'127.0.0.1',()=>{
    const {address,port}=server.address()
    console.log('http://'+address+':'+port)
    logMatchingConfig()
  })
}
