import test from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import https from 'node:https'
import {Readable} from 'node:stream'
import {EventEmitter} from 'node:events'
import sharp from 'sharp'
import {publicDomain,publicAddress,readLimited,siteClient,siteURL,pageIcons} from './discovery.js'
import {findArtwork} from './artwork.js'
import {suggest} from './icons.js'

test('discovery limits names, ports, redirects and DNS answers to public destinations',async t=>{
  assert.equal(publicDomain('admin.service.example.co.uk'),'example.co.uk')
  for(const host of ['app.internal','localhost','app.local','app.onion','a.home.arpa','10.1.1.1','[::1]']){
    assert.equal(publicDomain(host),null)
  }
  for(const ip of ['127.0.0.1','10.0.0.1','192.168.1.1','169.254.169.254','100.64.0.1','168.63.129.16',
    '::1','fe80::1','fd00::1','::ffff:10.0.0.1','64:ff9b::7f00:1']){
    assert.equal(publicAddress(ip),false)
  }
  const base='https://example.org/'
  for(const ref of ['//other.org/x','//staff.example.org','http://example.org','https://a:b@example.org',
    'https://example.org:8443','data:image/png,foo','file:///etc/hosts']){
    assert.equal(siteURL(ref,base,'example.org'),null)
  }
  t.mock.method(dns,'lookup',async()=>[{address:'1.1.1.1',family:4},{address:'::1',family:6}])
  const request=t.mock.method(https,'get',()=>{throw Error('unexpected')})
  await assert.rejects(siteClient('example.org',new AbortController().signal).get(new URL(base)),/non_public_address/)
  assert.equal(request.mock.callCount(),0)
  assert.deepEqual(await readLimited(new Response(null),10),Buffer.alloc(0))
})

test('homepage candidates prefer touch icons, remove duplicates and ignore unrelated logos',()=>{
  const icons=pageIcons(`
    <meta property="og:image" content="/preview.jpg"><img alt="Partner logo" src="/partner.png">
    <link href="/favicon.ico" rel="shortcut icon"><link rel="icon" href="/favicon.ico">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple.png">
    <link rel="icon" href="//other.org/image"><img alt="Example logo" src="/brand.png">`,
    'https://example.org/','example.org')
  assert.deepEqual(icons.map(i=>i.url.pathname),['/apple.png','/favicon.ico','/brand.png','/preview.jpg'])
})

test('WebP, simple SVG and PNG or bitmap ICO entries become WebP, unsafe vectors fail closed',async t=>{
  const create={width:48,height:48,channels:4,background:'red'}
  const png=await sharp({create}).png().toBuffer()
  const webp=await sharp({create}).webp().toBuffer()
  const svg='<svg viewBox="0 0 48 48"><rect width="48" height="48" fill="red"/></svg>'
  function ico(data){
    const header=Buffer.alloc(22)
    header[2]=header[4]=1
    header[6]=header[7]=48
    header.writeUInt32LE(data.length,14)
    header[18]=22
    return Buffer.concat([header,data])
  }
  const bmp=Buffer.alloc(40+48*48*4)
  bmp[0]=40
  bmp[4]=48
  bmp[8]=96
  bmp[14]=32
  bmp.fill(200,40)
  const truncatedZeroAlphaBmp=Buffer.alloc(40+48*48*4)
  truncatedZeroAlphaBmp[0]=40
  truncatedZeroAlphaBmp[4]=48
  truncatedZeroAlphaBmp[8]=96
  truncatedZeroAlphaBmp[14]=32
  let response
  t.mock.method(globalThis,'fetch',async()=>response)
  for(const [type,data,valid] of [['image/webp',webp,true],['image/x-icon',ico(png),true],
    ['image/vnd.microsoft.icon',ico(bmp),true],['image/svg+xml',svg,true],
    ['image/svg+xml','<svg><image href="file:///example"/></svg>',false],
    ['image/svg+xml','<!DOCTYPE svg><svg/>',false],
    ['image/svg+xml','<svg viewBox="0 0 48 48"></svg><svg viewBox="0 0 48 48"></svg>',false],
    ['image/x-icon',ico(Buffer.alloc(0)),false],
    ['image/x-icon',Buffer.alloc(2),false],
    ['image/x-icon',Buffer.from([0,0,1,0]),false],
    ['image/vnd.microsoft.icon',ico(truncatedZeroAlphaBmp),false],
    ['image/png',Buffer.alloc(1024*1024+1),false]]){
    response=new Response(data,{headers:{'content-type':type}})
    const results=await findArtwork({domain:'example.org'},()=>{})
    assert.equal(results.length,valid?1:0,type)
    if(valid) assert.match(results[0].image,/^data:image\/webp;base64,/)
  }
})

test('public website discovery pins HTTPS, deduplicates and caches, even when AI misses the domain',async t=>{
  const env=process.env
  process.env={...env,AI_PROVIDER:'openai',OPENAI_API_KEY:'mock'}
  t.after(()=>{process.env=env})
  t.mock.method(console,'log',()=>{})
  const dnsMock=t.mock.method(dns,'lookup',async host=>{
    assert.equal(host,'example.org.')
    return [{address:'1.1.1.1',family:4}]
  })
  const png=await sharp({create:{width:96,height:96,channels:3,background:'navy'}}).png().toBuffer()
  const other=await sharp({create:{width:64,height:64,channels:3,background:'red'}}).png().toBuffer()
  const paths=[]
  t.mock.method(https,'get',(url,options,accept)=>{
    assert.equal(url.origin,'https://example.org')
    options.lookup(url.hostname,{},(_,ip)=>assert.equal(ip,'1.1.1.1'))
    paths.push(url.pathname)
    const html=url.pathname==='/'
    const data=html?Buffer.from('<link rel="icon" href="/icon.png">'):png
    const res=Readable.from([data])
    res.statusCode=200
    res.headers={'content-type':html?'text/html':'image/png'}
    accept(res)
    return new EventEmitter()
  })
  let calls=0
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.doesNotMatch(url+(opts.body||''),/internalhost|secret/)
    if(url.startsWith('https://api.openai.com/')){
      calls++
      if(calls===3) return Response.json({},{status:429})
      const text=JSON.stringify({name:'Example',category:'code',brand:'Example',domain:''})
      return Response.json({output:[{type:'message',content:[{text}]}]})
    }
    return new Response(url.includes('duckduckgo')?other:png,{headers:{'content-type':'image/png'}})
  })
  const args={url:'https://internalhost.example.org/secret?a=secret'}
  const result=await suggest(args)
  assert.equal(result.imageSource,'website')
  assert.equal(result.alternatives.length,1)
  assert.equal(result.alternative.imageSource,'duckduckgo')
  assert.deepEqual(paths.sort(),['/','/favicon.ico','/icon.png'])
  assert.equal((await suggest(args)).cached,true)
  assert.equal(dnsMock.mock.callCount(),1)
  await suggest({...args,refresh:true})
  assert.equal(calls,2)
  const fallback=await suggest({...args,refresh:true})
  assert.equal(fallback.status,'unavailable')
  assert.equal(fallback.imageSource,'website')
})

test('website redirects cannot move discovery to another domain',async t=>{
  t.mock.method(dns,'lookup',async()=>[{address:'1.1.1.1',family:4}])
  const request=t.mock.method(https,'get',(_url,_opts,accept)=>{
    const res=Readable.from([])
    res.statusCode=302
    res.headers={location:'https://example.net/logo.png'}
    accept(res)
    return new EventEmitter()
  })
  const client=siteClient('example.org',new AbortController().signal)
  await assert.rejects(client.get(new URL('https://example.org/')),/blocked_redirect/)
  assert.equal(request.mock.callCount(),1)
})

test('manual image searches use provider thumbnails, suppress private labels and survive exhausted quota',async t=>{
  const env=process.env
  process.env={...env,AI_PROVIDER:'auto',GEMINI_API_KEY:'',OPENAI_API_KEY:'',BRAVE_SEARCH_API_KEY:'brave-key',SERPAPI_API_KEY:'serp-key'}
  t.after(()=>{process.env=env})
  const logs=t.mock.method(console,'log',()=>{})
  t.mock.method(dns,'lookup',async()=>[{address:'1.1.1.1',family:4}])
  t.mock.method(https,'get',()=>{throw Error('offline fixture')})
  const bytes=await sharp({create:{width:64,height:64,channels:3,background:'navy'}}).png().toBuffer()
  const calls=[]
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,options})
    const target=new URL(url)
    if(target.hostname==='api.search.brave.com'){
      if(target.searchParams.get('q')==='Limit official logo')return new Response(null,{status:429})
      return Response.json({results:[
        {thumbnail:{src:'https://127.0.0.1/secret'}},
        {thumbnail:{src:'https://imgs.search.brave.com.evil.example/secret'}},
        {thumbnail:{src:'https://imgs.search.brave.com/icon'},properties:{url:'https://other.example/secret'}}
      ]})
    }
    if(target.hostname==='serpapi.com')return Response.json({images_results:[{thumbnail:'https://encrypted-tbn0.gstatic.com/images?q=x'}]})
    if(['imgs.search.brave.com','encrypted-tbn0.gstatic.com'].includes(target.hostname)){
      return new Response(bytes,{headers:{'content-type':'image/png'}})
    }
    return new Response(null,{status:404})
  })
  const args={url:'https://internal.example.org/secret',name:'Sensitive',online:true,searchProvider:'brave'}
  const first=await suggest(args)
  assert.equal(first.imageSource,'brave')
  assert.equal(first.searchStatus,'found')
  const request=calls.find(c=>c.url.includes('api.search.brave.com'))
  assert.equal(request.options.headers['X-Subscription-Token'],'brave-key')
  assert.equal(new URL(request.url).searchParams.get('q'),'example.org official logo')
  assert.equal((await suggest({...args,searchProvider:'serpapi',searchTerm:'Example'})).imageSource,'serpapi')
  assert.equal((await suggest({...args,searchTerm:'Limit'})).searchStatus,'rate_limited')
  assert.doesNotMatch(JSON.stringify(calls),/secret|internal|Sensitive/)
  assert.doesNotMatch(JSON.stringify(logs.mock.calls),/brave-key|serp-key|Sensitive/)
  const count=calls.length
  await suggest({...args,online:false})
  await suggest({...args,url:'http://nas.local'})
  process.env.AI_PROVIDER='local'
  await suggest(args)
  assert.equal(calls.length,count)
})

for(const provider of ['gemini','openai']){
  test(provider+' can rerank a gallery, with no chargeable verification on automatic saves',async t=>{
    const env=process.env
    process.env={...env,AI_PROVIDER:provider,OPENAI_API_KEY:'fixture',GEMINI_API_KEY:'fixture'}
    t.after(()=>{process.env=env})
    t.mock.method(console,'log',()=>{})
    const first=await sharp({create:{width:128,height:128,channels:3,background:'red'}}).png().toBuffer()
    const second=await sharp({create:{width:64,height:64,channels:3,background:'blue'}}).png().toBuffer()
    let checks=0
    t.mock.method(globalThis,'fetch',async(url,options)=>{
      if(options.method!=='POST')return new Response(url.includes('jsdelivr')?first:second,{headers:{'content-type':'image/png'}})
      const body=JSON.parse(options.body)
      const inputs=body.contents?.[0].parts || body.input[0].content
      const verify=inputs.length>1
      if(verify){
        assert.equal(inputs.length,3)
        checks++
        if(checks===2)return new Response(null,{status:429})
      }
      const text=JSON.stringify(verify?{best:2}:{brand:'Example',name:'Example',logoSlug:'example',domain:'example.org',category:'code'})
      return Response.json(provider==='gemini'?{candidates:[{content:{parts:[{text}]}}]}:{output:[{type:'message',content:[{text}]}]})
    })
    const args={name:'Example',verify:true}
    assert.equal((await suggest(args)).imageSource,'dashboard-icons')
    assert.equal(checks,0)
    const result=await suggest({...args,online:true})
    assert.equal(result.verification,'matched')
    assert.equal(result.imageSource,'google-favicon')
    assert.equal(result.alternative.imageSource,'dashboard-icons')
    const retry=await suggest({...args,online:true,refresh:true})
    assert.equal(retry.verification,'failed')
    assert.equal(retry.imageSource,'dashboard-icons')
  })
}
