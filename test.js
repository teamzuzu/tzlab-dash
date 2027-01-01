import dns from 'node:dns/promises'
import https from 'node:https'
import sharp from 'sharp'
import {findArtwork} from './artwork.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {suggest,files,matchingProvider,matchedImage,logMatchingConfig} from './icons.js'
import {existsSync} from 'node:fs'

test.beforeEach(t=>{
  t.mock.method(console,'log',()=>{})
  const keys=['AI_PROVIDER','OPENAI_API_KEY','GEMINI_API_KEY','GEMINI_MODEL','OPENAI_MODEL','DB_FILE','DASH_ORIGIN']
  const saved={...process.env}
  for(const key of keys) delete process.env[key]
  t.after(()=>{
    for(const key of keys){
      if(saved[key]===undefined) delete process.env[key]
      else process.env[key]=saved[key]
    }
  })
})

test('the built-in API explorer serves a complete OpenAPI description and local assets',async t=>{
  process.env.DB_FILE=':memory:'
  // Isolate the server configuration from the ingress tests.
  const {server}=await import('./server.js?docs')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const base='http://127.0.0.1:'+server.address().port
  const home=await fetch(base)
  assert.match(await home.text(),/href="\/api\/docs"/)
  for(const path of ['/','/app.js','/api/items','/openapi.json']){
    const {headers}=path==='/'?home:await fetch(base+path)
    assert.match(headers.get('content-security-policy'),/script-src 'self'/)
    assert.match(headers.get('content-security-policy'),/frame-ancestors 'none'/)
    assert.equal(headers.get('x-frame-options'),'DENY')
    assert.equal(headers.get('x-content-type-options'),'nosniff')
    assert.equal(headers.get('referrer-policy'),'no-referrer')
    assert.equal(headers.get('cross-origin-resource-policy'),'same-origin')
  }
  const icon=await fetch(base+'/icons/local-video.svg')
  assert.equal(icon.status,200)
  assert.match(icon.headers.get('content-security-policy'),/^sandbox;/)
  assert.equal(icon.headers.get('x-content-type-options'),'nosniff')
  const page=await (await fetch(base+'/api/docs')).text()
  assert.match(page,/API explorer/)
  assert.doesNotMatch(page,/\{\{title\}\}/)
  for(const path of ['/docs.css','/docs.js']){
    assert.ok(page.includes(path))
    assert.equal((await fetch(base+path)).status,200)
  }
  const spec=await (await fetch(base+'/openapi.json')).json()
  assert.equal(spec.openapi,'3.0.3')
  const expected={
    '/api/bookmarks/import':['post'],
    '/api/items':['get','post'],
    '/api/folders/{id}/removal':['get','post'],
    '/api/items/{id}':['put','patch','delete'],
    '/api/icons':['get'],
    '/icons/{slug}.svg':['get'],
    '/api/suggest':['get','post'],
    '/api/settings':['get','put'],
    '/api/database/export':['get'],
    '/api/database/preview':['post'],
    '/api/database/import':['post']
  }
  for(const [path,methods] of Object.entries(expected)){
    assert.deepEqual(Object.keys(spec.paths[path]),methods)
    for(const method of methods){
      const op=spec.paths[path][method]
      assert.ok(op.summary && op.description && (op.responses[200] || op.responses[201]))
      if(method!=='get' && path!=='/api/database/preview') assert.ok(op['x-confirm'])
    }
  }
})

test('all icons resolve and local matching works without credentials',async()=>{
  for(const file of files.values()) assert.ok(existsSync(file))
  assert.deepEqual(await suggest({url:'https://python.org',name:''}),{name:'Python',icon:'local-python',status:'offline'})
})

test('OpenAI sees only hostname, label and thumbnail, with validated fallback',async t=>{
  process.env.OPENAI_API_KEY='mock'
  let input
  const mock=t.mock.method(globalThis,'fetch',async (_,options)=>{
    input=JSON.parse(options.body)
    const text=JSON.stringify({brand:'GitHub',category:'code',name:'GitHub'})
    return Response.json({output:[{type:'message',content:[{text}]}]})
  })
  const image='data:image/png;base64,AAAA'
  const args={name:'',url:'https://example.org/private?token=secret',image}
  assert.deepEqual(await suggest(args),{name:'GitHub',icon:'local-github',status:'ai',provider:'openai'})
  assert.equal(input.input[0].content[1].image_url,image)
  assert.doesNotMatch(JSON.stringify(input),/private|secret/)
  mock.mock.mockImplementation(async()=>new Response(null,{status:429}))
  assert.equal((await suggest(args)).status,'unavailable')
})

test('ingress allows the configured host and same-origin edits',async t=>{
  process.env.DB_FILE=':memory:'
  process.env.DASH_ORIGIN='http://tzlab-dash.localhost'
  const {server}=await import('./server.js')
  const {request}=await import('node:http')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  function createFolder(host,origin){
    return new Promise((resolve,reject)=>{
      const req=request({
        hostname:'127.0.0.1',port:server.address().port,path:'/api/items',method:'POST',
        headers:{host,origin,'Content-Type':'application/json'}
      },res=>{
        res.resume()
        resolve(res.statusCode)
      })
      req.on('error',reject)
      req.end(JSON.stringify({name:'Example'}))
    })
  }
  assert.equal(await createFolder('tzlab-dash.localhost','http://tzlab-dash.localhost'),201)
  assert.equal(await createFolder('localhost:3001','http://localhost:3001'),201)
  assert.equal(await createFolder('other.example','http://other.example'),403)
  assert.equal(await createFolder('tzlab-dash.localhost','http://other.example'),403)
})

test('online logos survive bookmark creation, editing and reload',async t=>{
  process.env.DB_FILE=':memory:'
  const {server}=await import('./server.js')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const endpoint='http://127.0.0.1:'+server.address().port+'/api/items'
  const bytes=await sharp({create:{width:64,height:64,channels:4,background:'blue'}}).webp().toBuffer()
  const image='data:image/webp;base64,'+bytes.toString('base64')
  const item={name:'Test',url:'https://example.org',image,imageSource:'dashboard-icons'}
  const headers={'Content-Type':'application/json'}
  const create=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify(item)})
  assert.equal(create.status,201)
  const {id}=await create.json()
  const edit=await fetch(endpoint+'/'+id,{method:'PUT',headers,body:JSON.stringify({...item,name:'Edited'})})
  assert.equal(edit.status,200)
  const saved=(await (await fetch(endpoint)).json()).find(row=>row.id===id)
  assert.equal(saved.name,'Edited')
  assert.equal(saved.image,image)
  assert.equal(saved.imageSource,'dashboard-icons')
})

test('the icon browser lists all registered SVGs and supports aliases',async t=>{
  process.env.DB_FILE=':memory:'
  const {server}=await import('./server.js')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const base='http://127.0.0.1:'+server.address().port
  const icons=await (await fetch(base+'/api/icons')).json()
  assert.equal(icons.length,files.size)
  assert.deepEqual(new Set(icons.map(i=>i.slug)),new Set(files.keys()))
  for(const icon of icons){
    assert.match(icon.slug,/^[a-z0-9_-]+$/)
    assert.ok(icon.name)
    assert.ok(['dashboard','simple','lucide'].includes(icon.collection))
  }
  assert.ok(icons.find(i=>i.slug==='local-video').keywords.includes('media'))
  assert.ok(icons.find(i=>i.slug==='local-sonarr').keywords.includes('sonar'))
  const underscored=icons.find(i=>i.slug.includes('_'))
  const svg=await fetch(base+'/icons/'+underscored.slug+'.svg')
  assert.equal(svg.status,200)
  assert.match(svg.headers.get('content-type'),/^image\/svg\+xml/)
})

test('manual SVG choices override automatic artwork and require a registered icon',async t=>{
  process.env.DB_FILE=':memory:'
  const {server}=await import('./server.js')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const endpoint='http://127.0.0.1:'+server.address().port+'/api/items'
  const create=item=>fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(item)})
  const link={name:'sonar',url:'https://sonarr.tv',image:'/icons/topic-music.svg',imageSource:'library'}
  const folder={name:'Media',image:'/icons/local-video.svg',imageSource:'library'}
  for(const item of [link,folder]){
    const response=await create(item)
    assert.equal(response.status,201)
    const {id}=await response.json()
    const saved=(await (await fetch(endpoint)).json()).find(row=>row.id===id)
    assert.equal(saved.image,item.image)
    assert.equal(saved.imageSource,'library')
    assert.equal(saved.matchedImage,undefined)
  }
  for(const image of [null,'/icons/not-an-icon.svg','data:image/webp;base64,AAAA']){
    assert.equal((await create({...link,image})).status,400)
  }
})

test('provider selection defaults to Gemini and respects explicit choices',()=>{
  process.env.OPENAI_API_KEY='openai-test'
  assert.equal(matchingProvider(),'openai')
  process.env.GEMINI_API_KEY='gemini-test'
  assert.equal(matchingProvider(),'gemini')
  process.env.AI_PROVIDER='openai'
  assert.equal(matchingProvider(),'openai')
  process.env.AI_PROVIDER='local'
  assert.equal(matchingProvider(),'local')
  process.env.AI_PROVIDER='gemini'
  delete process.env.GEMINI_API_KEY
  assert.equal(matchingProvider(),'local')
})

function geminiResponse(result){
  return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(result)}]}}]})
}

test('Gemini identifies uploaded logos without sending full URLs or credentials in the body',async t=>{
  process.env.GEMINI_API_KEY='gemini-test'
  const mock=t.mock.method(globalThis,'fetch',async()=>geminiResponse({name:'GitHub',brand:'GitHub',category:'code'}))
  const args={name:'Source',url:'https://user:password@www.example.org/private?token=secret#fragment',image:'data:image/webp;base64,AAAA'}
  assert.deepEqual(await suggest(args),{name:'GitHub',icon:'local-github',status:'ai',provider:'gemini'})
  const [endpoint,options]=mock.mock.calls[0].arguments
  assert.equal(endpoint,'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent')
  assert.equal(options.headers['x-goog-api-key'],'gemini-test')
  assert.equal(options.redirect,'error')
  assert.doesNotMatch(options.body,/password|private|secret|fragment|gemini-test/)
  const {contents,generationConfig}=JSON.parse(options.body)
  assert.match(contents[0].parts[0].text,/Source.*example\.org/)
  assert.deepEqual(contents[0].parts[1],{inlineData:{mimeType:'image/webp',data:'AAAA'}})
  assert.equal(generationConfig.responseMimeType,'application/json')
  assert.ok(generationConfig.responseJsonSchema.properties.category.enum.includes('code'))
})

test('Gemini can select a local category icon from text alone',async t=>{
  process.env.GEMINI_API_KEY='gemini-test'
  process.env.GEMINI_MODEL='custom-model'
  const mock=t.mock.method(globalThis,'fetch',async()=>geminiResponse({name:'Music player',brand:'',category:'music'}))
  assert.equal((await suggest({url:'https://stream.example'})).icon,'topic-music')
  const [endpoint,options]=mock.mock.calls[0].arguments
  assert.ok(endpoint.endsWith('/custom-model:generateContent'))
  assert.doesNotMatch(options.body,/sonar/i)
  assert.equal(JSON.parse(options.body).contents[0].parts.length,1)
})

test('Gemini failures use local icons without a second provider request',async t=>{
  process.env.GEMINI_API_KEY='gemini-test'
  process.env.OPENAI_API_KEY='openai-test'
  const cases=[
    ()=>new Response(null,{status:429}),
    ()=>Response.json({candidates:[]}),
    ()=>geminiResponse({name:'Example',brand:'',category:'../invalid'}),
    ()=>{throw new Error('timeout')},
    ()=>new Response('x'.repeat(1024*1024+1),{headers:{'Content-Type':'application/json'}})
  ]
  const mock=t.mock.method(globalThis,'fetch')
  for(const response of cases){
    mock.mock.mockImplementation(response)
    assert.deepEqual(await suggest({url:'https://python.org',image:'data:image/png;base64,AAAA'}),{
      name:'Python',icon:'local-python',status:'unavailable',provider:'gemini'
    })
  }
  assert.equal(mock.mock.callCount(),cases.length)
})

test('parallel logo lookups are bounded',async t=>{
  process.env.DB_FILE=':memory:'
  process.env.GEMINI_API_KEY='gemini-test'
  const {server}=await import('./server.js?suggest-limit')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const original=globalThis.fetch
  let release
  const gate=new Promise(resolve=>release=resolve)
  const mock=t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).includes('generativelanguage')){
      await gate
      return geminiResponse({name:'Example',brand:'',category:'globe'})
    }
    return original(url,options)
  })
  const endpoint='http://127.0.0.1:'+server.address().port+'/api/suggest'
  const request=()=>original(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:'Example',url:'https://example.org',image:'data:image/png;base64,AAAA'})})
  const pending=[request(),request(),request(),request()]
  const providerCalls=()=>mock.mock.calls.filter(call=>String(call.arguments[0]).includes('generativelanguage')).length
  for(let i=0;i<100 && providerCalls()<4;i++) await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal(providerCalls(),4)
  assert.equal((await request()).status,429)
  release()
  assert.deepEqual((await Promise.all(pending)).map(response=>response.status),[200,200,200,200])
})

test('explicit local mode matches filenames and aliases without external requests',async t=>{
  process.env.AI_PROVIDER='local'
  process.env.GEMINI_API_KEY='gemini-test'
  const fetchMock=t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected request')})
  for(const [name,icon] of [
    ['sonar','sonarr'],['SONARR','sonarr'],['SonarQube','sonarqube'],
    ['Sonarr 4K','sonarr'],['Home Assistant','home-assistant'],
    ['Amazon Web Services','aws']
  ]){
    const result=await suggest({name,url:'http://192.168.0.1:8989'})
    assert.deepEqual(result,{name,icon:'local-'+icon,status:'offline'})
    assert.ok(files.has(result.icon))
  }
  assert.deepEqual(await suggest({url:'https://sonar.example.net/'}),{
    name:'Sonarr',icon:'local-sonarr',status:'offline'
  })
  assert.equal(fetchMock.mock.callCount(),0)
})

test('existing bookmarks get artwork without losing custom images',()=>{
  const item={name:'sonar',url:'http://localhost:8989'}
  for(const image of [null,'/icons/sonar.svg','/icons/sonarr.svg','/icons/topic-globe.svg']){
    assert.equal(matchedImage({...item,image}),'/icons/local-sonarr.svg')
  }
  for(const image of ['/icons/local-sonarqube.svg','data:image/png;base64,AAAA']){
    assert.equal(matchedImage({...item,image}),undefined)
  }
})

function logEntries(){
  return console.log.mock.calls.map(call=>JSON.parse(call.arguments[0]))
}

test('startup and local matches explain why AI was skipped',async()=>{
  process.env.AI_PROVIDER='gemini'
  logMatchingConfig()
  process.env.GEMINI_API_KEY='secret-key'
  logMatchingConfig()
  process.env.AI_PROVIDER='local'
  await suggest({name:'sonar'})
  const [missing,configured,local]=logEntries()
  assert.equal(missing.event,'suggestion.config')
  assert.equal(missing.reason,'missing_key')
  assert.equal(missing.geminiKeyPresent,false)
  assert.equal(configured.provider,'gemini')
  assert.equal(configured.geminiKeyPresent,true)
  assert.equal(local.event,'suggestion.result')
  assert.equal(local.reason,'local_only')
  assert.equal(local.icon,'local-sonarr')
  assert.equal(local.render,'original')
  assert.equal(logEntries().length,3)
  assert.doesNotMatch(JSON.stringify(logEntries()),/secret-key/)
})

test('AI logs correlate requests with monochrome category results and omit raw input and output',async t=>{
  process.env.GEMINI_API_KEY='private-key'
  t.mock.method(globalThis,'fetch',async()=>geminiResponse({brand:'private-brand',name:'private-title',category:'music'}))
  await suggest({url:'https://private-host.example/private-path',name:'private-bookmark'})
  const [request,lookup,result]=logEntries()
  assert.equal(lookup.reason,'no_valid_lookup_terms')
  assert.equal(lookup.requestId,request.requestId)
  assert.equal(request.event,'ai.request')
  assert.equal(request.provider,'gemini')
  assert.equal(request.model,'gemini-3.1-flash-lite')
  assert.ok(request.requestId)
  assert.equal(result.requestId,request.requestId)
  assert.equal(result.httpStatus,200)
  assert.equal(result.status,'ai')
  assert.equal(result.selectedBy,'category')
  assert.equal(result.category,'music')
  assert.equal(result.icon,'topic-music')
  assert.equal(result.render,'monochrome')
  assert.ok(result.durationMs>=0)
  assert.doesNotMatch(JSON.stringify(logEntries()),/private-/)
})

test('provider failures log safe reasons without leaking keys, image data or error details',async t=>{
  process.env.OPENAI_API_KEY='secret-key'
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({
    error:{code:'invalid_api_key',message:'secret-key rejected'}
  },{status:401}))
  const args={image:'data:image/png;base64,QUJDRA=='}
  await suggest(args)
  const [request,result]=logEntries()
  assert.equal(request.provider,'openai')
  assert.equal(request.hasImage,true)
  assert.equal(result.status,'unavailable')
  assert.equal(result.httpStatus,401)
  assert.equal(result.reason,'invalid_api_key')
  mock.mock.mockImplementation(async()=>{throw new DOMException('secret-error','TimeoutError')})
  await suggest(args)
  assert.equal(logEntries().at(-1).reason,'timeout')
  assert.doesNotMatch(JSON.stringify(logEntries()),/secret-|QUJDRA/)
})

async function logoResponse(size,background){
  const png=await sharp({create:{width:size,height:size,channels:4,background}}).png().toBuffer()
  return new Response(png,{headers:{'content-type':'image/png'}})
}

test('AI looks up real artwork even for a local match and prefers colour',async t=>{
  process.env.GEMINI_API_KEY='private-key'
  const mock=t.mock.method(globalThis,'fetch',async url=>{
    if(url.startsWith('https://generativelanguage.googleapis.com/')){
      return geminiResponse({brand:'Sonarr',name:'Sonarr',category:'video',logoSlug:'sonarr',domain:'sonarr.tv'})
    }
    if(url.startsWith('https://cdn.jsdelivr.net/')) return logoResponse(512,'black')
    return logoResponse(96,'#0984de')
  })
  const result=await suggest({name:'sonar',url:'http://my-private-host.local:8989/path'})
  assert.equal(mock.mock.callCount(),3)
  const [,cdn,google]=mock.mock.calls.map(call=>call.arguments)
  assert.match(cdn[0],/^https:\/\/cdn\.jsdelivr\.net\/gh\/homarr-labs\/dashboard-icons@main\/png\/sonarr\.png$/)
  assert.equal(new URL(google[0]).searchParams.get('url'),'https://sonarr.tv')
  for(const args of [cdn,google]){
    assert.equal(args[1].redirect,'error')
    assert.doesNotMatch(JSON.stringify(args),/my-private-host|private-key/)
  }
  assert.equal(result.status,'ai')
  assert.equal(result.imageSource,'google-favicon')
  assert.equal(result.alternative.imageSource,'dashboard-icons')
  const metadata=await sharp(Buffer.from(result.image.split(',')[1],'base64')).metadata()
  assert.equal(metadata.format,'webp')
  assert.equal(metadata.width,96)
  assert.equal(logEntries().at(-1).render,'downloaded')
  assert.doesNotMatch(JSON.stringify(logEntries()),/data:image|sonarr\.tv|my-private-host|private-key/)
})

test('TxODDS-style JPEG favicons produce WebP thumbnails only when the content type matches',async t=>{
  const jpeg=await sharp({create:{width:256,height:256,channels:3,background:'navy'}}).jpeg().toBuffer()
  let type='image/jpeg; charset=binary'
  t.mock.method(globalThis,'fetch',async()=>new Response(jpeg,{headers:{'content-type':type}}))
  const lookup=()=>findArtwork({domain:'txodds.net'},()=>{})
  const [match]=await lookup()
  assert.equal(match.imageSource,'google-favicon')
  const metadata=await sharp(Buffer.from(match.image.split(',')[1],'base64')).metadata()
  assert.equal(metadata.format,'webp')
  assert.equal(metadata.width,256)
  type='image/png'
  assert.deepEqual(await lookup(),[])
})

test('untrusted paths, internal addresses and model URLs never become download targets',async t=>{
  const mock=t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected')})
  for(const domain of ['127.0.0.1','169.254.169.254','host.local','service.lan','https://example.com','user.example.com','a.com/path']){
    const result=await findArtwork({logoSlug:'../unsafe',domain},()=>{})
    assert.deepEqual(result,[])
  }
  assert.equal(mock.mock.callCount(),0)
})

test('unusable remote images fall back to local artwork without losing the AI response',async t=>{
  process.env.OPENAI_API_KEY='test'
  const text=JSON.stringify({brand:'Python',name:'Python docs',category:'code',logoSlug:'python',domain:'python.org'})
  t.mock.method(globalThis,'fetch',async url=>{
    if(url.startsWith('https://api.openai.com/')) return Response.json({output:[{type:'message',content:[{text}]}]})
    if(url.startsWith('https://cdn.jsdelivr.net/')) return new Response('<svg/>',{headers:{'content-type':'image/png'}})
    return logoResponse(16,'blue')
  })
  const result=await suggest({name:'Docs'})
  assert.deepEqual(result,{name:'Python docs',icon:'local-python',status:'ai',provider:'openai',lookupReason:'too_small'})
  assert.deepEqual(logEntries().filter(r=>r.event==='artwork.lookup').map(r=>r.reason).sort(),['invalid_image','too_small'])
})

test('shutdown cancels pending AI requests and logo downloads',async t=>{
  process.env.GEMINI_API_KEY='mock'
  const pending=(_url,{signal})=>new Promise((resolve,reject)=>{
    signal.throwIfAborted()
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  })
  const mock=t.mock.method(globalThis,'fetch',pending)
  const provider=new AbortController()
  const suggestion=suggest({name:'sonar'},provider.signal)
  provider.abort()
  assert.equal((await suggestion).status,'unavailable')
  assert.equal(logEntries().at(-1).reason,'cancelled')

  const downloads=new AbortController()
  const events=[]
  const artwork=findArtwork({logoSlug:'sonarr',domain:'sonarr.tv'},event=>events.push(event),downloads.signal)
  downloads.abort()
  assert.deepEqual(await artwork,[])
  assert.equal(mock.mock.callCount(),3)
  assert.deepEqual(events.map(event=>event.reason),['cancelled','cancelled'])
})

test('Media folders get colour video artwork without product lookup, even with an AI key',async t=>{
  const mock=t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected request')})
  for(const provider of ['local','openai','gemini']){
    process.env.AI_PROVIDER=provider
    process.env.OPENAI_API_KEY='mock'
    process.env.GEMINI_API_KEY='mock'
    const result=await suggest({kind:'folder',name:'Media',url:null})
    assert.equal(result.icon,'local-video')
    assert.ok(files.has(result.icon))
    assert.equal(result.name,'Media')
  }
  assert.equal(mock.mock.callCount(),0)
})

test('a folder named for a product gets its bundled logo without product lookup',async t=>{
  const mock=t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected request')})
  for(const provider of ['local','openai','gemini']){
    process.env.AI_PROVIDER=provider
    const result=await suggest({kind:'folder',name:'Github',url:null,online:true})
    assert.equal(result.icon,'local-github')
    assert.ok(files.has(result.icon))
    assert.equal(result.name,'Github')
  }
  // Category titles keep their category artwork rather than a brand match.
  assert.equal((await suggest({kind:'folder',name:'Work',url:null})).icon,'topic-briefcase')
  assert.equal((await suggest({kind:'folder',name:'Code',url:null})).icon,'topic-code')
  assert.equal(mock.mock.callCount(),0)
})

test('a folder ignores invented brands and downloads no product logos',async t=>{
  process.env.GEMINI_API_KEY='mock'
  const mock=t.mock.method(globalThis,'fetch',async()=>geminiResponse({
    name:'Sonarr',brand:'Sonarr',logoSlug:'sonarr',domain:'sonarr.tv',category:'video'
  }))
  const result=await suggest({kind:'folder',name:'Movie night'})
  assert.deepEqual(result,{name:'Movie night',icon:'local-video',status:'ai',provider:'gemini'})
  assert.equal(mock.mock.callCount(),1)
  const body=JSON.parse(mock.mock.calls[0].arguments[1].body)
  assert.deepEqual(body.generationConfig.responseJsonSchema.required,['name','category'])
  assert.match(body.contents[0].parts[0].text,/bookmark folder/)
  assert.doesNotMatch(mock.mock.calls[0].arguments[1].body,/sonar/i)
})

test('direct logo lookup uses only the registered domain and requires opt-in',async t=>{
  t.mock.method(dns,'lookup',async()=>[{address:'1.1.1.1',family:4}])
  t.mock.method(https,'get',()=>{throw Error('offline fixture')})
  const mock=t.mock.method(globalThis,'fetch',async url=>logoResponse(64,url.includes('jsdelivr')?'red':'blue'))
  const args={name:'Private label',url:'https://user:pass@secret.example.co.uk:8080/private?key=hidden'}
  await suggest(args)
  for(const url of ['http://192.168.0.1','http://nas.local','http://localhost:8080']){
    await suggest({url,online:true})
  }
  await suggest({...args,online:true,image:'data:image/png;base64,AAAA'})
  process.env.AI_PROVIDER='local'
  await suggest({...args,online:true})
  assert.equal(mock.mock.callCount(),0)
  delete process.env.AI_PROVIDER
  const result=await suggest({...args,online:true})
  assert.equal(result.status,'direct')
  assert.equal(result.imageSource,'dashboard-icons')
  assert.equal(result.alternative.imageSource,'google-favicon')
  const urls=mock.mock.calls.map(call=>call.arguments[0])
  assert.equal(urls.length,3)
  assert.equal(urls[2],'https://icons.duckduckgo.com/ip3/example.co.uk.ico')
  assert.match(urls[0],/\/png\/example\.png$/)
  assert.equal(new URL(urls[1]).searchParams.get('url'),'https://example.co.uk')
  assert.doesNotMatch(JSON.stringify(urls),/secret|private|hidden|user|pass/i)
})

test('missing matches and old globe suggestions use the dashboard logo without overriding a manual globe',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:404}))
  t.mock.method(dns,'lookup',async()=>[])
  const item={name:'Unlisted service',url:'https://unlisted-tzlab-service.org'}
  const logo='/icons/local-tzlab-dash.svg'
  for(const online of [false,true]){
    const result=await suggest({...item,online})
    assert.equal('/icons/'+result.icon+'.svg',logo)
    assert.equal(result.image,undefined)
  }
  assert.equal(matchedImage(item),undefined)
  assert.equal(matchedImage({...item,image:'/icons/topic-globe.svg'}),logo)
  assert.equal(matchedImage({...item,image:'/icons/topic-globe.svg',imageSource:'library'}),undefined)
})

test('route hardening rejects invalid item IDs, non-GET icon requests and non-object JSON',async t=>{
  process.env.DB_FILE=':memory:'
  const {server}=await import('./server.js?route-hardening')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const base='http://127.0.0.1:'+server.address().port
  assert.equal((await fetch(base+'/icons/local-video.svg',{method:'POST'})).status,405)
  for(const badId of ['0','9999999999999999999999']){
    assert.equal((await fetch(base+'/api/items/'+badId,{method:'DELETE'})).status,404)
    assert.equal((await fetch(base+'/api/items/'+badId,{method:'PATCH',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({parent:null,position:1})})).status,404)
    assert.equal((await fetch(base+'/api/items/'+badId,{method:'PUT',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Test'})})).status,404)
  }
  assert.equal((await fetch(base+'/api/items/0')).status,405)
  assert.equal((await fetch(base+'/api/items',{method:'POST',
    headers:{'Content-Type':'Application/JSON ; charset=utf-8'},body:JSON.stringify({name:'Case'})})).status,201)
  for(const body of ['null','[]','42','"text"']){
    assert.equal((await fetch(base+'/api/items',{method:'POST',
      headers:{'Content-Type':'application/json'},body})).status,400)
  }
})

test('only automatic Chrome thumbnails yield to bundled SVGs',()=>{
  const link={name:'Grafana',url:'https://monitoring.example',image:'data:image/webp;base64,AAAA'}
  assert.equal(matchedImage({...link,imageSource:'chrome-favicon'}),'/icons/local-grafana.svg')
  for(const imageSource of [null,'website','google-favicon','dashboard-icons']){
    assert.equal(matchedImage({...link,imageSource}),undefined)
  }
  assert.equal(matchedImage({...link,image:'/icons/topic-server.svg',imageSource:'library'}),undefined)
})
