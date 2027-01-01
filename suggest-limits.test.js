import test from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import https from 'node:https'
import {request} from 'node:http'
import sharp from 'sharp'
import {suggest} from './icons.js'

function configure(t,vars){
  const env=process.env
  process.env={...env,AI_PROVIDER:'',GEMINI_API_KEY:'',OPENAI_API_KEY:'',
    BRAVE_SEARCH_API_KEY:'',SERPAPI_API_KEY:'',...vars}
  t.after(()=>{process.env=env})
  t.mock.method(console,'log',()=>{})
}
function limits(burst,perMinute,perDay){
  return {SUGGEST_PAID_BURST:String(burst),SUGGEST_PAID_PER_MINUTE:String(perMinute),
    SUGGEST_PAID_PER_DAY:String(perDay)}
}
function geminiResponse(result){
  return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(result)}]}}]})
}
async function logoResponse(background){
  const png=await sharp({create:{width:64,height:64,channels:4,background}}).png().toBuffer()
  return new Response(png,{headers:{'content-type':'image/png'}})
}
const upload={name:'Upload',image:'data:image/png;base64,AAAA'}

test('paid AI calls are token-bucket limited and refill over time',async t=>{
  configure(t,{GEMINI_API_KEY:'mock',...limits(2,60,100)})
  const mock=t.mock.method(globalThis,'fetch',async()=>
    geminiResponse({name:'Upload',brand:'',category:'code'}))
  const start=1_000_000_000_000
  const at=offset=>suggest(upload,undefined,{now:()=>start+offset})
  assert.equal((await at(0)).status,'ai')
  assert.equal((await at(0)).status,'ai')
  const denied=await at(0)
  assert.equal(denied.status,'unavailable')
  assert.equal(denied.rateLimited,true)
  assert.equal(denied.retryAfterSeconds,1)
  assert.equal(mock.mock.callCount(),2)
  const logs=console.log.mock.calls.map(call=>JSON.parse(call.arguments[0]))
  assert.equal(logs.at(-1).reason,'local_rate_limit')
  assert.equal((await at(1000)).status,'ai')
  assert.equal(mock.mock.callCount(),3)
})

test('paid AI calls have a rolling daily cap',async t=>{
  configure(t,{GEMINI_API_KEY:'mock',...limits(100,100,2)})
  const mock=t.mock.method(globalThis,'fetch',async()=>
    geminiResponse({name:'Upload',brand:'',category:'code'}))
  const start=1_100_000_000_000
  const at=offset=>suggest(upload,undefined,{now:()=>start+offset})
  assert.equal((await at(0)).status,'ai')
  assert.equal((await at(0)).status,'ai')
  const denied=await at(0)
  assert.equal(denied.rateLimited,true)
  assert.equal(denied.retryAfterSeconds,24*60*60)
  assert.equal(mock.mock.callCount(),2)
  assert.equal((await at(24*60*60*1000)).status,'ai')
  assert.equal(mock.mock.callCount(),3)
})

test('offline and cached suggestions do not consume paid tokens',async t=>{
  configure(t,limits(0,0,0))
  const offline=await suggest({url:'https://python.org',name:''})
  assert.deepEqual(offline,{name:'Python',icon:'local-python',status:'offline'})

  Object.assign(process.env,{GEMINI_API_KEY:'mock',...limits(1,0,10)})
  const mock=t.mock.method(globalThis,'fetch',async url=>{
    if(url.startsWith('https://generativelanguage.googleapis.com/')){
      return geminiResponse({name:'CachedExample',brand:'CachedExample',category:'code',
        logoSlug:'cachedexample',domain:'cachedexample.org'})
    }
    return logoResponse(url.includes('jsdelivr')?'red':'blue')
  })
  const args={name:'CachedExample'}
  const first=await suggest(args)
  assert.equal(first.status,'ai')
  assert.ok(first.image)
  const calls=mock.mock.callCount()
  const cached=await suggest(args)
  assert.equal(cached.cached,true)
  assert.equal(cached.image,first.image)
  assert.equal(mock.mock.callCount(),calls)
  const refreshed=await suggest({...args,refresh:true})
  assert.equal(refreshed.status,'unavailable')
  assert.equal(refreshed.rateLimited,true)
  assert.equal(mock.mock.callCount(),calls)
})

test('image search is gated by the paid limit while direct lookup still works',async t=>{
  configure(t,{BRAVE_SEARCH_API_KEY:'brave-key',...limits(0,0,0)})
  t.mock.method(dns,'lookup',async()=>[{address:'1.1.1.1',family:4}])
  t.mock.method(https,'get',()=>{throw Error('offline fixture')})
  const mock=t.mock.method(globalThis,'fetch',async url=>{
    if(url.includes('api.search.brave.com')) throw Error('search must not be called')
    return logoResponse(url.includes('jsdelivr')?'red':'blue')
  })
  const args={name:'SearchGate',url:'https://searchgate.example.org/',online:true,
    searchProvider:'brave',searchTerm:'SearchGate'}
  const result=await suggest(args)
  assert.equal(result.status,'direct')
  assert.ok(result.image)
  assert.equal(result.searchStatus,'rate_limited')
  assert.equal(result.rateLimited,true)
  const calls=mock.mock.callCount()
  assert.equal((await suggest(args)).cached,true)
  assert.equal(mock.mock.callCount(),calls)
})

test('AI verification counts as a paid call',async t=>{
  configure(t,{GEMINI_API_KEY:'mock',...limits(1,0,10)})
  let aiCalls=0
  t.mock.method(globalThis,'fetch',async url=>{
    if(url.startsWith('https://generativelanguage.googleapis.com/')){
      aiCalls++
      return geminiResponse({name:'VerifyExample',brand:'VerifyExample',category:'code',
        logoSlug:'verifyexample',domain:'verifyexample.org'})
    }
    return logoResponse(url.includes('jsdelivr')?'red':'blue')
  })
  const result=await suggest({name:'VerifyExample',online:true,verify:true})
  assert.equal(result.status,'ai')
  assert.ok(result.image)
  assert.equal(result.verification,'failed')
  assert.equal(result.rateLimited,true)
  assert.equal(aiCalls,1)
})

test('failures are negative-cached briefly, including folders and direct lookups',async t=>{
  configure(t,{GEMINI_API_KEY:'mock',...limits(100,100,100)})
  t.mock.method(dns,'lookup',async()=>{throw Error('offline fixture')})
  t.mock.method(https,'get',()=>{throw Error('offline fixture')})
  let aiCalls=0
  const mock=t.mock.method(globalThis,'fetch',async url=>{
    if(url.startsWith('https://generativelanguage.googleapis.com/')){
      aiCalls++
      return new Response(null,{status:429})
    }
    return new Response(null,{status:404})
  })
  const start=1_200_000_000_000
  const args={name:'NegCache',url:'https://negcache.example.org/'}
  const at=offset=>suggest(args,undefined,{now:()=>start+offset})
  assert.equal((await at(0)).status,'unavailable')
  assert.equal(aiCalls,1)
  const calls=mock.mock.callCount()
  assert.equal((await at(1000)).cached,true)
  assert.equal(mock.mock.callCount(),calls)
  assert.equal((await suggest({...args,refresh:true},undefined,{now:()=>start+2000})).status,'unavailable')
  assert.equal(aiCalls,2)
  assert.equal((await at(63000)).status,'unavailable')
  assert.equal(aiCalls,3)

  const folder={kind:'folder',name:'Neg folder'}
  assert.equal((await suggest(folder)).status,'unavailable')
  assert.equal(aiCalls,4)
  assert.equal((await suggest(folder)).cached,true)
  assert.equal(aiCalls,4)

  delete process.env.GEMINI_API_KEY
  const direct={name:'DirectNeg',url:'https://directneg.example.net/',online:true}
  const first=await suggest(direct)
  assert.equal(first.status,'direct')
  assert.equal(first.image,undefined)
  const directCalls=mock.mock.callCount()
  assert.equal((await suggest(direct)).cached,true)
  assert.equal(mock.mock.callCount(),directCalls)
})

test('client disconnect aborts pending provider work',async t=>{
  configure(t,{DB_FILE:':memory:',GEMINI_API_KEY:'mock',...limits(100,101,100)})
  const {server}=await import('./server.js?disconnect')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const original=globalThis.fetch
  let providerCalls=0,providerAborted=false
  t.mock.method(globalThis,'fetch',(url,options)=>{
    if(!String(url).includes('generativelanguage')) return original(url,options)
    providerCalls++
    if(providerCalls>1) return Promise.resolve(geminiResponse({name:'Disconnect',brand:'',category:'code'}))
    return new Promise((resolve,reject)=>{
      options.signal.addEventListener('abort',()=>{
        providerAborted=true
        reject(options.signal.reason)
      },{once:true})
    })
  })
  const port=server.address().port
  const body=JSON.stringify(upload)
  const client=request({hostname:'127.0.0.1',port,path:'/api/suggest',method:'POST',
    headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}})
  client.on('error',()=>{})
  client.end(body)
  for(let i=0;i<100 && !providerCalls;i++) await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal(providerCalls,1)
  client.destroy()
  for(let i=0;i<200 && !providerAborted;i++) await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal(providerAborted,true)
  const retry=await original('http://127.0.0.1:'+port+'/api/suggest',{method:'POST',
    headers:{'Content-Type':'application/json'},body})
  assert.equal(retry.status,200)
  assert.equal((await retry.json()).status,'ai')
})

test('provider keys are trimmed and oversized AI responses log too_large',async t=>{
  configure(t,{GEMINI_API_KEY:'  trimmed-key\n',...limits(10,10,10)})
  let seenKey
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    seenKey=options.headers['x-goog-api-key']
    return new Response('x'.repeat(1024*1024+1),{headers:{'Content-Type':'application/json'}})
  })
  const result=await suggest(upload)
  assert.equal(seenKey,'trimmed-key')
  assert.equal(result.status,'unavailable')
  const logs=console.log.mock.calls.map(call=>JSON.parse(call.arguments[0]))
  assert.equal(logs.at(-1).reason,'too_large')
})
