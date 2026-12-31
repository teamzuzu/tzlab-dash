import dns from 'node:dns/promises'
import https from 'node:https'
import {Readable} from 'node:stream'
import ipaddr from 'ipaddr.js'
import {Parser} from 'htmlparser2'
import {parse} from 'tldts'

export function publicDomain(host){
  if(typeof host!=='string' || !/^[a-z0-9.-]{3,253}$/i.test(host)) return null
  const site=parse(host,{allowPrivateDomains:true})
  if(!site.isIcann || !site.domain || /\.(arpa|onion|local|internal)$/.test(site.domain)) return null
  return site.domain
}

export function publicAddress(address){
  const ip=ipaddr.parse(address)
  if(ip.range()!=='unicast' || address==='168.63.129.16') return false
  return ip.kind()==='ipv4' || ip.match(ipaddr.parse('2000::'),3)
}

export function siteURL(value,base,domain){
  if(!value || value.length>2048 || !URL.canParse(value,base)) return null
  const url=new URL(value,base)
  if(url.protocol!=='https:' || url.port || url.username || url.password ||
     ![domain,'www.'+domain].includes(url.hostname)) return null
  url.hash=''
  return url
}

// Check every DNS answer and pin the connection, retaining TLS verification for the hostname.
async function resolveSite(host,signal){
  signal.throwIfAborted()
  let abort
  const cancelled=new Promise((_,reject)=>{
    abort=()=>reject(signal.reason)
    signal.addEventListener('abort',abort,{once:true})
  })
  try{
    const records=await Promise.race([dns.lookup(host+'.',{all:true,order:'ipv4first'}),cancelled])
    if(!records.length || !records.every(r=>publicAddress(r.address))) throw Error('non_public_address')
    return records[0]
  }finally{signal.removeEventListener('abort',abort)}
}

export function siteClient(domain,signal){
  const addresses=new Map()
  function resolve(host){
    if(!addresses.has(host)) addresses.set(host,resolveSite(host,signal))
    return addresses.get(host)
  }
  async function get(url,redirects=2){
    if(!siteURL(url.href,undefined,domain)) throw Error('blocked_url')
    const {address,family}=await resolve(url.hostname)
    const res=await new Promise((accept,reject)=>{
      https.get(url,{agent:false,signal,family,autoSelectFamily:false,
        lookup:(_host,_options,done)=>done(null,address,family)
      },accept).on('error',reject)
    })
    if(res.statusCode>=300 && res.statusCode<400){
      res.destroy()
      const next=siteURL(res.headers.location,url,domain)
      if(!next || !redirects) throw Error('blocked_redirect')
      return get(next,redirects-1)
    }
    if(res.statusCode!==200){
      res.destroy()
      return {url,response:new Response(null,{status:res.statusCode})}
    }
    return {url,response:new Response(Readable.toWeb(res),{headers:res.headers})}
  }
  return {get,resolve}
}

export async function readLimited(response,limit){
  if(!response.body) return Buffer.alloc(0)
  if(Number(response.headers.get('content-length'))>limit){
    await response.body?.cancel()
    throw Error('too_large')
  }
  const chunks=[]
  let size=0
  for await(const chunk of response.body){
    size+=chunk.length
    if(size>limit) throw Error('too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function pageIcons(html,base,domain){
  const icons=new Map()
  const brand=domain.split('.')[0].replace(/-/g,'')
  function add(value,priority){
    const url=siteURL(value,base,domain)
    if(url && (icons.get(url.href)??-1)<priority) icons.set(url.href,priority)
  }
  const parser=new Parser({onopentag(tag,attrs){
    const rel=attrs.rel?.toLowerCase().split(/\s+/) || []
    if(tag==='link' && rel.some(r=>['icon','apple-touch-icon','apple-touch-icon-precomposed'].includes(r))){
      const size=Math.min(512,parseInt(attrs.sizes)||0)
      add(attrs.href,600+size)
    }
    if(tag==='img'){
      const label=[attrs.alt,attrs.class,attrs.id].join(' ').trim().toLowerCase()
      const branded=(label+' '+(attrs.src||'').split('/').at(-1)).toLowerCase().replace(/[^a-z0-9]/g,'').includes(brand)
      if(label.includes('logo') && (branded || /^(site-|custom-)?logo$/.test(label))) add(attrs.src,550)
    }
    if(tag==='meta' && ['og:image','twitter:image','msapplication-TileImage'].includes(attrs.property||attrs.name)){
      add(attrs.content,100)
    }
  }})
  parser.end(html)
  return [...icons].sort((a,b)=>b[1]-a[1]).slice(0,4).map(([href,priority])=>({url:new URL(href),priority}))
}
