import sharp from 'sharp'
import {SaxesParser} from 'saxes'

const png=Buffer.from('89504e470d0a1a0a','hex')
const starts=(bytes,signature)=>bytes.subarray(0,signature.length).equals(signature)

// Only pass simple vector geometry to the rasterizer. Rebuild the XML without
// external references, embedded resources, stylesheets, entities or animation.
function vector(bytes){
  if(bytes.length>256*1024) throw Error('too_large')
  const tags=new Set('svg g path rect circle ellipse line polygon polyline title desc'.split(' '))
  const attrs=new Set(('viewBox width height d x y x1 x2 y1 y2 cx cy r rx ry points transform opacity fill fill-opacity '+
    'fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-opacity').split(' '))
  const parser=new SaxesParser()
  let xml='',count=0,depth=0
  parser.on('error',()=>{throw Error('unsafe_svg')})
  parser.on('doctype',()=>{throw Error('unsafe_svg')})
  parser.on('opentag',({name,attributes})=>{
    if(!tags.has(name) || (!count && name!=='svg') || (count && !depth) || ++count>1024 || ++depth>32) throw Error('unsafe_svg')
    xml+='<'+name
    for(const [key,value] of Object.entries(attributes)){
      if(!attrs.has(key)) continue
      if(!/^[a-z0-9#.,%()+ \t\r\n-]+$/i.test(value) || /url/i.test(value)) throw Error('unsafe_svg')
      xml+=' '+key+'="'+value+'"'
    }
    xml+='>'
  })
  parser.on('closetag',({name})=>{xml+='</'+name+'>';depth--})
  parser.write(bytes.toString('utf8')).close()
  return Buffer.from(xml)
}

// ICO entries are either embedded PNGs or bottom-up DIB bitmaps with an AND mask.
function ico(bytes){
  if(bytes.length<6) return null
  const count=bytes.readUInt16LE(4)
  if(!count || count>128 || bytes.length<6+16*count) return null
  const entries=[]
  for(let i=6;i<6+16*count;i+=16){
    const width=bytes[i]||256,height=bytes[i+1]||256
    const offset=bytes.readUInt32LE(i+12),end=offset+bytes.readUInt32LE(i+8)
    if(end<=bytes.length) entries.push({width,height,data:bytes.subarray(offset,end)})
  }
  for(const {width,height,data} of entries.sort((a,b)=>b.width-a.width)){
    if(starts(data,png)) return {bytes:data}
    if(data.length<40 || data.readUInt32LE(0)!==40 || data.readUInt32LE(4)!==width ||
       data.readUInt32LE(8)!==height*2 || data.readUInt32LE(16)!==0) continue
    const step=data.readUInt16LE(14)/8
    if(step!==3 && step!==4) continue
    const stride=Math.ceil(width*step/4)*4,maskStride=Math.ceil(width/32)*4
    const mask=40+height*stride
    if(mask>data.length) continue
    const rgba=Buffer.alloc(width*height*4)
    let alpha=false
    for(let y=0;y<height;y++) for(let x=0;x<width;x++){
      const pos=40+y*stride+x*step,dest=((height-y-1)*width+x)*4
      rgba[dest]=data[pos+2]
      rgba[dest+1]=data[pos+1]
      rgba[dest+2]=data[pos]
      if(step===4 && data[pos+3]) alpha=true
      rgba[dest+3]=step===4?data[pos+3]:0
    }
    if(!alpha){
      if(mask+height*maskStride>data.length) continue
      for(let y=0;y<height;y++) for(let x=0;x<width;x++){
        const bits=data[mask+y*maskStride+(x>>3)]
        rgba[((height-y-1)*width+x)*4+3]=(bits & (128>>(x%8)))?0:255
      }
    }
    return {bytes:rgba,raw:{width,height,channels:4}}
  }
}

export function imageInput(bytes,type){
  let input
  if(type==='image/png' && starts(bytes,png)) input={bytes}
  if(type==='image/jpeg' && starts(bytes,Buffer.from('ffd8ff','hex'))) input={bytes}
  if(type==='image/webp' && bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP') input={bytes}
  if(type==='image/svg+xml') input={bytes:vector(bytes)}
  if(['image/x-icon','image/vnd.microsoft.icon','application/octet-stream','image/ico'].includes(type) &&
    bytes.length>=4 && bytes.readUInt32LE(0)===65536) input=ico(bytes)
  if(!input) return null
  return sharp(input.bytes,{raw:input.raw,limitInputPixels:2048*2048,failOn:'warning'})
}
