import sharp from 'sharp'
import {publicDomain,siteClient,pageIcons,readLimited} from './discovery.js'
import {imageInput} from './image-input.js'

export const imageSources=['dashboard-icons','google-favicon','duckduckgo','website','website-preview','chrome-favicon']

// Chrome embeds small PNGs in its export. Ignore malformed icons without
// failing the bookmark, and never follow ICON_URI or any other supplied URL.
export async function chromeFavicon(value){
  if(typeof value!=='string' || value.length>131072 || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(value)) return
  try{
    const png=Buffer.from(value.split(',')[1],'base64')
    const buffer=await sharp(png,{limitInputPixels:512*512,failOn:'warning'})
      .resize(128,128,{fit:'inside',withoutEnlargement:true}).webp({quality:95}).toBuffer()
    return 'data:image/webp;base64,'+buffer.toString('base64')
  }catch{return}
}

function google(domain){
  const url=new URL('https://t2.gstatic.com/faviconV2')
  url.search=new URLSearchParams({
    client:'SOCIAL',type:'FAVICON',fallback_opts:'TYPE,SIZE,URL',url:'https://'+domain,size:'256'
  })
  return url.href
}

async function thumbnail(res){
  const type=res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if(!res.ok || (!type?.startsWith('image/') && type!=='application/octet-stream')){
    await res.body?.cancel()
    return {reason:res.ok?'invalid_image':'http_error',httpStatus:res.status}
  }
  const input=imageInput(await readLimited(res,1024*1024),type)
  if(!input) return {reason:'invalid_image'}
  const {width,height,format}=await input.metadata()
  if(format!=='svg' && Math.min(width,height)<32) return {reason:'too_small'}
  if(Math.max(width,height)>8*Math.min(width,height)) return {reason:'too_wide'}

  const pixels=await input.clone().resize(32,32,{fit:'contain',background:'#0000'}).toColourspace('srgb').ensureAlpha().raw().toBuffer()
  let visible=0,colour=0,white=0
  for(let i=0;i<pixels.length;i+=4){
    if(pixels[i+3]<64) continue
    visible++
    const min=Math.min(pixels[i],pixels[i+1],pixels[i+2])
    if(Math.max(pixels[i],pixels[i+1],pixels[i+2])-min>32) colour++
    if(min>230) white++
  }
  if(visible<10 || white===32*32) return {reason:'blank'}
  if(white>visible*0.95) input.flatten({background:'#18395d'})
  const buffer=await input.resize(256,256,{fit:'inside',withoutEnlargement:format!=='svg'}).webp({quality:92}).toBuffer()
  return {image:'data:image/webp;base64,'+buffer.toString('base64'),pixels,width,height,
    transparent:visible<900,colour:colour>visible*0.02}
}

function similar(a,b){
  let difference=0
  for(let i=0;i<a.length;i++) difference+=Math.abs(a[i]-b[i])
  return difference/a.length<5
}

const reasons=new Set(['non_public_address','blocked_url','blocked_redirect','too_large','unsafe_svg'])
export async function findArtwork({logoSlug,domain},log,signal,bookmarkDomain){
  const timeout=AbortSignal.timeout(5000)
  const lookupSignal=signal?AbortSignal.any([signal,timeout]):timeout
  function failed(source,error){
    const reason=signal?.aborted?'cancelled':timeout.aborted?'timeout':
      reasons.has(error.message)?error.message:'fetch_or_decode_failed'
    log({source,success:false,reason})
  }
  async function load(source,request,bonus=0){
    try{
      const {image,pixels,...details}=await thumbnail(await request())
      log({source,...details,success:Boolean(image)})
      if(!image) return null
      const score=bonus+(details.colour?300:0)+(details.transparent?40:0)+Math.min(256,details.width,details.height)
      return {image,imageSource:source,pixels,score}
    }catch(error){failed(source,error);return null}
  }
  const remote=(source,url,bonus)=>load(source,()=>fetch(url,{redirect:'error',signal:lookupSignal}),bonus)
  const jobs=[]
  if(typeof logoSlug==='string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(logoSlug)){
    jobs.push(remote('dashboard-icons','https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@main/png/'+logoSlug+'.png',80))
  }
  const site=publicDomain(bookmarkDomain)
  const suggested=publicDomain(domain)
  if(suggested && suggested===domain.toLowerCase() && suggested!==site){
    jobs.push(remote('google-favicon',google(suggested),site?-70:0))
  }
  if(site){
    // Only the registered domain from the bookmark can trigger direct requests.
    const client=siteClient(site,lookupSignal)
    const root=new URL('https://'+site+'/')
    const icon=url=>load('website',async()=>(await client.get(url)).response,100)
    async function discover(){
      const {url,response}=await client.get(root)
      if(!response.ok || !/^text\/html\b/i.test(response.headers.get('content-type'))){
        await response.body?.cancel()
        log({source:'homepage',success:false,reason:'no_html',httpStatus:response.status})
        return []
      }
      const html=await readLimited(response,1024*1024)
      const links=pageIcons(html.toString('utf8'),url,site)
      log({source:'homepage',success:true,candidates:links.length})
      return Promise.all(links.filter(link=>link.url.href!==root.href+'favicon.ico').map(link=>
        link.priority===100?load('website-preview',async()=>(await client.get(link.url)).response,-620):icon(link.url)))
    }
    jobs.push(client.resolve(site).then(()=>Promise.all([
      remote('google-favicon',google(site),40),
      remote('duckduckgo','https://icons.duckduckgo.com/ip3/'+site+'.ico',20),
      icon(new URL('/favicon.ico',root)),
      discover().catch(error=>{failed('homepage',error);return []})
    ])).catch(error=>{failed('homepage',error);return []}))
  }
  if(!jobs.length) log({success:false,reason:'no_valid_lookup_terms'})
  const matches=(await Promise.all(jobs)).flat(2).filter(Boolean).sort((a,b)=>b.score-a.score)
  const unique=[]
  for(const match of matches){
    if(!unique.some(item=>similar(item.pixels,match.pixels))) unique.push(match)
    if(unique.length===6) break
  }
  if(matches.length) log({source:'gallery',success:true,matches:matches.length,choices:unique.length})
  return unique.map(({image,imageSource})=>({image,imageSource}))
}
