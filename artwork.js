import sharp from 'sharp'
import {parse} from 'tldts'

export const imageSources=['dashboard-icons','google-favicon','chrome-favicon']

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

// Lookup terms select files on fixed hosts only. Never connect to a bookmark or model-provided URL.
function candidates({logoSlug,domain}){
  const sources=[]
  if(typeof logoSlug==='string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(logoSlug)){
    sources.push({
      source:'dashboard-icons',
      url:'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@main/png/'+logoSlug+'.png'
    })
  }
  if(typeof domain==='string' && /^[a-z0-9.-]{3,253}$/i.test(domain)){
    const site=parse(domain)
    if(site.isIcann && site.domain===domain.toLowerCase()){
      const url=new URL('https://t2.gstatic.com/faviconV2')
      url.search=new URLSearchParams({
        client:'SOCIAL',type:'FAVICON',fallback_opts:'TYPE,SIZE,URL',url:'https://'+site.domain,size:'256'
      })
      sources.push({source:'google-favicon',url:url.href})
    }
  }
  return sources
}

const maxBytes=1024*1024
async function download(url,signal){
  const res=await fetch(url,{redirect:'error',signal})
  if(!res.ok || res.headers.get('content-type')?.split(';')[0]!=='image/png' ||
     Number(res.headers.get('content-length'))>maxBytes){
    await res.body?.cancel()
    return {reason:res.ok?'invalid_image':'http_error',httpStatus:res.status}
  }
  const chunks=[]
  let size=0
  for await(const chunk of res.body){
    size+=chunk.length
    if(size>maxBytes) return {reason:'too_large'}
    chunks.push(chunk)
  }
  const png=Buffer.concat(chunks)
  if(!png.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return {reason:'invalid_image'}
  const input=sharp(png,{limitInputPixels:2048*2048,failOn:'warning'})
  const {width,height}=await input.metadata()
  if(Math.min(width,height)<32) return {reason:'too_small'}

  // Prefer recognisable colour artwork over a larger monochrome mask.
  const pixels=await input.clone().resize(48,48).ensureAlpha().raw().toBuffer()
  let visible=0,colour=0,white=0
  for(let i=0;i<pixels.length;i+=4){
    if(pixels[i+3]<64) continue
    visible++
    const min=Math.min(pixels[i],pixels[i+1],pixels[i+2])
    if(Math.max(pixels[i],pixels[i+1],pixels[i+2])-min>32) colour++
    if(min>230) white++
  }
  if(visible<20 || white===48*48) return {reason:'blank'}
  if(white>visible*0.95) input.flatten({background:'#18395d'})
  const buffer=await input.resize(256,256,{fit:'inside',withoutEnlargement:true}).webp({quality:92}).toBuffer()
  return {image:'data:image/webp;base64,'+buffer.toString('base64'),width,height,colour:colour>visible*0.02}
}

export async function findArtwork(result,log,signal){
  const sources=candidates(result)
  if(!sources.length) log({success:false,reason:'no_valid_lookup_terms'})
  const timeout=AbortSignal.timeout(4500)
  const lookupSignal=signal?AbortSignal.any([signal,timeout]):timeout
  const matches=await Promise.all(sources.map(async ({source,url})=>{
    let outcome
    try{
      outcome=await download(url,lookupSignal)
    }catch(error){
      outcome={reason:signal?.aborted?'cancelled':error.name==='TimeoutError'?'timeout':'fetch_or_decode_failed'}
    }
    const {image,...details}=outcome
    log({source,...details,success:Boolean(image)})
    if(!image) return null
    return {image,imageSource:source,score:(details.colour?1000:0)+Math.min(256,details.width,details.height)}
  }))
  return matches.filter(Boolean).sort((a,b)=>b.score-a.score).map(({image,imageSource})=>({image,imageSource}))
}
