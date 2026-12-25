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
