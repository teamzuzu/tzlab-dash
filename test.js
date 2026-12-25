import test from 'node:test'
import assert from 'node:assert/strict'
import {suggest,files} from './icons.js'
import {existsSync} from 'node:fs'

test('all icons resolve and local matching works without credentials',async()=>{
  for(const file of files.values()) assert.ok(existsSync(file))
  delete process.env.OPENAI_API_KEY
  assert.deepEqual(await suggest({url:'https://python.org',name:''}),{name:'Python',icon:'python',status:'offline'})
})

test('AI sees only hostname, label and thumbnail, with validated fallback',async t=>{
  process.env.OPENAI_API_KEY='mock'
  let input
  const mock=t.mock.method(globalThis,'fetch',async (_,options)=>{
    input=JSON.parse(options.body)
    const text=JSON.stringify({brand:'GitHub',category:'code',name:'GitHub'})
    return Response.json({output:[{type:'message',content:[{text}]}]})
  })
  const image='data:image/png;base64,AAAA'
  const args={name:'',url:'https://example.org/private?token=secret',image}
  assert.deepEqual(await suggest(args),{name:'GitHub',icon:'github',status:'ai'})
  assert.equal(input.input[0].content[1].image_url,image)
  assert.doesNotMatch(JSON.stringify(input),/private|secret/)
  mock.mock.mockImplementation(async()=>new Response(null,{status:429}))
  assert.equal((await suggest(args)).status,'unavailable')
  delete process.env.OPENAI_API_KEY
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
