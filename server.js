import {imageSources} from './artwork.js'
import {files,iconCatalog,suggest,matchingProvider,matchedImage,logMatchingConfig,logMatching} from './icons.js'
import {existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
if(existsSync('.env')) process.loadEnvFile()
import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {readFile} from 'node:fs/promises'
import {sites} from './public/sites.js'

const shutdown = new AbortController()
const dashboardOrigin = process.env.DASH_ORIGIN ? new URL(process.env.DASH_ORIGIN) : null
const db = new DatabaseSync(process.env.DB_FILE || 'dashboard.sqlite')
db.exec('CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, url TEXT, parent INTEGER REFERENCES items ON DELETE CASCADE, image TEXT)')
if(!db.prepare('PRAGMA table_info(items)').all().some(column=>column.name==='imageSource')){
  db.exec('ALTER TABLE items ADD COLUMN imageSource TEXT')
}
const insert = db.prepare('INSERT INTO items(name,url,parent,image,imageSource) VALUES (?,?,?,?,?)')
if (!db.prepare('PRAGMA user_version').get().user_version) {
  db.exec('BEGIN')
  function seed(index,parent=null) {
    const [name,host] = sites[index]
    insert.run(name,'https://'+host,parent,null,null)
  }
  for(let i=0;i<10;i++) seed(i)
  for(const [name,indices] of [['Design',[13,10,9,6]],['Work',[5,2,12,6]]]){
    const folder = insert.run(name,null,null,null,null).lastInsertRowid
    indices.forEach(i=>seed(i,folder))
  }
  seed(11)
  seed(14)
  db.exec('PRAGMA user_version=1; COMMIT')
}
const types = {html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml'}
const find = db.prepare('SELECT * FROM items WHERE id=?')
function check(ok,message='Invalid item',status=400){
  if(!ok) throw Object.assign(new Error(message),{status})
}
export const server = createServer(async (req,res)=>{
  // A request still active at server.close() can become idle after the initial sweep.
  res.once('finish',()=>{
    if(shutdown.signal.aborted) server.closeIdleConnections()
  })
  function json(data,status=200){
    res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'})
    res.end(JSON.stringify(data))
  }
  const path = req.url.split('?')[0]
  try {
    if(shutdown.signal.aborted) return json({error:'Server shutting down'},503)
    const {host,origin} = req.headers
    const viaIngress = dashboardOrigin && host === dashboardOrigin.host
    check(viaIngress || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host),'Invalid host',403)
    if(path==='/api/icons' && req.method==='GET') return json(iconCatalog)
    const icon=path.match(/^\/icons\/([a-z0-9_-]+)\.svg$/)?.[1]
    if(files.has(icon)){
      const svg=await readFile(files.get(icon))
      res.writeHead(200,{
        'Content-Type':'image/svg+xml',
        'Cache-Control':'public,max-age=86400',
        'Content-Security-Policy':"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
      })
      return res.end(svg)
    }
    const suggestion=path==='/api/suggest'
    if(suggestion && req.method==='GET') return json({provider:matchingProvider()})
    const route = suggestion ? [] : path.match(/^\/api\/items(?:\/(\d+))?$/)
    if(!route){
      const file = path==='/'?'/index.html':path
      check(/^\/(?:favicon\.svg|hills\.svg|index\.html|style\.css|app\.js|sites\.js)$/.test(file),'Not found',404)
      const data = await readFile(new URL('./public'+file,import.meta.url))
      res.writeHead(200,{'Content-Type':types[file.split('.').pop()]})
      return res.end(data)
    }
    const id = Number(route[1])
    if(!suggestion && req.method==='GET' && !route[1]){
      const items=db.prepare('SELECT * FROM items ORDER BY id').all()
      for(const item of items) item.matchedImage=matchedImage(item)
      return json(items)
    }
    check(!origin || origin === (viaIngress ? dashboardOrigin.origin : 'http://'+host),'Invalid origin',403)
    if(req.method==='DELETE' && id){
      check(db.prepare('DELETE FROM items WHERE id=?').run(id).changes,'Item missing',404)
      return json({deleted:id})
    }
    check(id ? req.method==='PUT' : req.method==='POST' && !route[1],'Method not allowed',405)
    check(req.headers['content-type']?.split(';')[0]==='application/json','Expected JSON',415)
    let body=''
    req.setEncoding('utf8')
    for await(const part of req){
      body+=part
      check(body.length<500000,'Image too large',413)
    }
    const {name="",url=null,parent=null,image=null,imageSource=null,kind="link"}=JSON.parse(body) || {}
    check(typeof name==='string' && (suggestion || name.trim()) && name.length<=100,'Enter a name')
    check(url===null || (typeof url==='string' && url.length<=4096 && /^https?:\/\//i.test(url) && URL.canParse(url)),'Enter a valid HTTP or HTTPS address')
    const isIcon=!suggestion && typeof image==='string' && image.startsWith('/icons/') && image.endsWith('.svg') && files.has(image.slice(7,-4))
    check(image===null || isIcon || (typeof image==='string' && /^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/.test(image)),'Invalid image')
    check(imageSource===null || (isIcon && imageSource==='library') || (!suggestion && imageSources.includes(imageSource) && image?.startsWith('data:image/webp;base64,')),'Invalid image source')
    if(suggestion){
      check(kind==='link' || (kind==='folder' && !url),'Invalid suggestion kind')
      check(name.trim()||url||image,'Enter a website or name')
      return json(await suggest({name,url,image,kind},shutdown.signal))
    }
    check(parent===null || (Number.isSafeInteger(parent) && find.get(parent)?.url===null),'Folder missing')
    if(id){
      const item=find.get(id)
      check(item && item.parent===parent && Boolean(item.url)===Boolean(url),'Cannot change parent or type')
      db.prepare('UPDATE items SET name=?,url=?,image=?,imageSource=? WHERE id=?').run(name.trim(),url,image,imageSource,id)
      return json(find.get(id))
    }
    return json(find.get(insert.run(name.trim(),url,parent,image,imageSource).lastInsertRowid),201)
  }catch(error){
    if(shutdown.signal.aborted && error.code==='ECONNRESET') return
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
