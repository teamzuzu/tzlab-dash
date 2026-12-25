import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {request} from 'node:http'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

async function start(t){
  const child=spawn(process.execPath,[fileURLToPath(new URL('./server.js',import.meta.url))],{
    env:{...process.env,AI_PROVIDER:'local',DB_FILE:':memory:',HOST:'127.0.0.1',PORT:'0'},
    stdio:['ignore','pipe','inherit']
  })
  t.after(()=>{
    if(child.exitCode===null && !child.signalCode) child.kill('SIGKILL')
  })
  const closed=once(child,'close')
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const {value:address}=await lines.next()
  assert.match(address,/^http:\/\/127\.0\.0\.1:\d+$/)
  async function event(){
    const entry=JSON.parse((await lines.next()).value)
    if(entry.event==='shutdown.complete') assert.ok(entry.durationMs<2000,'unnecessary drain delay')
    return entry.event
  }
  assert.equal(await event(),'suggestion.config')
  return {child,closed,address,event}
}

test('SIGTERM stops an idle server promptly with a clean exit',{timeout:5000},async t=>{
  const {child,closed,event}=await start(t)
  child.kill('SIGTERM')
  assert.equal(await event(),'shutdown.start')
  assert.equal(await event(),'shutdown.complete')
  assert.deepEqual(await closed,[0,null])
})

test('shutdown lets an accepted bookmark write finish before closing SQLite',{timeout:6000},async t=>{
  const {child,closed,address,event}=await start(t)
  const req=request(address+'/api/items',{
    method:'POST',headers:{'Content-Type':'application/json',Expect:'100-continue'}
  })
  const accepted=once(req,'continue')
  req.flushHeaders()
  await accepted
  child.kill('SIGTERM')
  assert.equal(await event(),'shutdown.start')
  const response=once(req,'response')
  req.end(JSON.stringify({name:'Last bookmark',url:'https://example.org'}))
  const [res]=await response
  res.resume()
  assert.equal(res.statusCode,201)
  assert.equal(await event(),'shutdown.complete')
  assert.deepEqual(await closed,[0,null])
})
