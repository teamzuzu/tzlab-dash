import test from 'node:test'
import assert from 'node:assert/strict'
import {suggest,files,matchingProvider,matchedImage} from './icons.js'
import {existsSync} from 'node:fs'

test.beforeEach(t=>{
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
  assert.equal(JSON.parse(options.body).contents[0].parts.length,1)
})

test('Gemini failures use local icons without a second provider request',async t=>{
  process.env.GEMINI_API_KEY='gemini-test'
  process.env.OPENAI_API_KEY='openai-test'
  const cases=[
    ()=>new Response(null,{status:429}),
    ()=>Response.json({candidates:[]}),
    ()=>geminiResponse({name:'Example',brand:'',category:'../invalid'}),
    ()=>{throw new Error('timeout')}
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

test('local filenames, aliases and service subdomains take priority without AI requests',async t=>{
  process.env.GEMINI_API_KEY='gemini-test'
  const fetchMock=t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected request')})
  for(const [name,icon] of [
    ['sonar','sonarr'],['SONARR','sonarr'],['SonarQube','sonarqube'],
    ['Sonarr 4K','sonarr-4k'],['Home Assistant','home-assistant'],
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
