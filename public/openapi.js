// Shared by the built-in API explorer and external OpenAPI clients.
const json='application/json'
const string={type:'string'}
const id={type:'integer',minimum:1}
const parent={...id,nullable:true,description:'Folder ID, or null for Home.'}
const position={...id,description:'Position on the page, starting at 1.'}
const name={...string,maxLength:100,description:'Display name, up to 100 characters.'}
const url={...string,nullable:true,maxLength:4096,description:'HTTP or HTTPS URL without embedded credentials. Use null for a folder.'}
const image={...string,nullable:true,maxLength:500000,description:'Built-in /icons/{slug}.svg path or PNG, JPEG or WebP data URL of at most 500,000 bytes.'}
const imageSource={...string,nullable:true,enum:['library','dashboard-icons','google-favicon','chrome-favicon','duckduckgo','website','website-preview','brave','serpapi',null],
  description:'Use library for a manual SVG, chrome-favicon for an imported icon, an online source for a matched WebP or null for an upload.'}
const backgroundColor={...string,nullable:true,pattern:'^#[0-9a-fA-F]{6}$',description:'Link tile colour in #RRGGBB format. Use null for automatic colour.'}
const fields={name,url,parent,image,imageSource,backgroundColor}
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required})
const array=items=>({type:'array',items})
const body=(schema,example,type=json)=>({required:true,content:{[type]:{schema,example}}})
const response=(description,schema,example,type=json)=>({description,content:{[type]:{schema,example}}})
const error=response('Request failed. The error field explains why.',object({error:string}),{error:'Invalid request'})
const binary={type:'string',format:'binary'}
const backup=body(binary,undefined,'application/octet-stream')
const item=object({id,...fields})
const sample={name:'Python',url:'https://python.org',parent:null,image:'/icons/local-python.svg',imageSource:'library',backgroundColor:null}
const saved={id:23,...sample}
const appearance=object({
  title:{...string,minLength:1,maxLength:80,description:'Shared dashboard title, up to 80 characters.'},
  linkTarget:{type:'string',enum:['new','same'],default:'new',description:'Open bookmarks in a new tab or the same tab.'},
  tilesPerRow:{type:'integer',minimum:2,maximum:12,description:'Maximum tiles per row. Smaller screens show fewer.'},
  theme:{...string,enum:['light','dark'],description:'Colour theme for the entire dashboard.'}
})
const settings={title:'TZLab Dash',theme:'light',tilesPerRow:5,linkTarget:'new'}
const totals={links:{type:'integer'},folders:{type:'integer'}}
const counts={links:20,folders:2}
const params=[{name:'id',in:'path',required:true,description:'Item ID from GET /api/items.',schema:id}]
const docs={
  openapi:'3.0.3',
  info:{title:'TZLab Dash API',version:'1.0.0',description:'Shared bookmark dashboard. Keep this unauthenticated service on a private network.'},
  paths:{}
}
function add(tag,method,path,summary,description,result,{requestBody,parameters,confirm,status=200,errors=[]}={}){
  const responses={[status]:result,default:error}
  for(const code of errors) responses[code]={...error,description:{
    400:'Invalid request or data.',403:'Host or origin rejected.',404:'Item or icon not found.',
    409:'Dashboard state changed. Refresh or preview again.',413:'Request body too large.',415:'Incorrect Content-Type.',429:'Another expensive operation is already running. Try again shortly.'
  }[code]}
  docs.paths[path]??={}
  docs.paths[path][method]={tags:[tag],summary,description,parameters,requestBody,responses,'x-confirm':confirm}
}
const writeErrors=[400,403,413,415]
const bookmarks='Bookmarks & folders'
const bookmarkEntry={$ref:'#/components/schemas/BookmarkEntry'}
docs.components={schemas:{BookmarkEntry:{oneOf:[
  object({name,url:{...url,nullable:false},favicon:{...string,maxLength:131072,description:'Optional embedded PNG data URL.'}},['name','url']),
  object({name,children:array(bookmarkEntry)})
]}}}
add(bookmarks,'post','/api/bookmarks/import','Import bookmarks',
  'Append a tree of links and folders atomically. Skip matching URLs across the dashboard and within this batch by default. Omit empty folders. Up to 5,001 entries and 33 folder levels including the optional enclosing folder, within the dashboard limits of 100,000 items, 64 folder levels, 96 MiB of stored bookmark text and images and 120 MiB of SQLite pages. Only one bookmark import runs at a time, and a dashboard change while favicons are decoded returns 409 with nothing saved.',
  response('Added links and folders, and skipped URLs.',object({...totals,duplicates:{type:'integer'}}),{links:1,folders:1,duplicates:0}),{
    requestBody:body(object({entries:{...array(bookmarkEntry),description:'Links with name and url, or folders with name and a children array.'},parent,skipDuplicates:{type:'boolean',default:true,description:'Skip repeated URLs, including existing bookmarks.'}},['entries']),
      {entries:[{name:'Reading',children:[{name:'Example',url:'https://example.org'}]}],parent:null,skipDuplicates:true}),
    errors:[...writeErrors,409,429],confirm:'Add these bookmarks to the shared dashboard?'})
add(bookmarks,'get','/api/items','List bookmarks and folders',
  'Returns all items. Filter the result by parent to see a page in its saved order. A matchedImage is a suggested display override, separate from the stored image.',
  response('Items in display order.',array(object({id,...fields,matchedImage:string},Object.keys(item.properties))),[saved]))
add(bookmarks,'post','/api/items','Create a bookmark or folder',
  'Omit url to create a folder. New tiles appear at the end of the page. The dashboard holds at most 100,000 items with folders nested at most 64 levels deep, 96 MiB of stored bookmark text and images and 120 MiB of SQLite pages. Keep the JSON body under 524,288 bytes.',
  response('Created item.',item,saved),{
    status:201,requestBody:body(object(fields,['name']),sample),errors:writeErrors,
    confirm:'Create this item on the shared dashboard?'})
add(bookmarks,'put','/api/items/{id}','Edit or move a tile',
  'Include the existing name, URL, image and imageSource to keep them, including unchanged legacy values. Omit parent and backgroundColor to retain those values. Move links or folders, excluding a folder’s own subtree and beyond 64 folder levels. The item type cannot change. Keep the JSON body under 524,288 bytes; a stored image sent back unchanged always fits.',
  response('Updated item.',item,saved),{
    parameters:params,requestBody:body(object({...fields,position},['name']),sample),errors:[...writeErrors,404],
    confirm:'Replace the saved fields for this tile? Omitted images will be cleared.'})
const move={parent:null,position:1}
add(bookmarks,'patch','/api/items/{id}','Reorder or move a tile',
  'Send the current parent and either a position to reorder or a destination folder ID on the same page to append the tile.',
  response('Updated position.',object({id,parent,position}),{id:23,...move}),{
    parameters:params,requestBody:body({...object({parent,position,destination:{...id,description:'Sibling folder ID.'}},['parent']),
      oneOf:[{required:['position']},{required:['destination']}]},move),errors:[...writeErrors,404,409],
    confirm:'Move this tile?'})
const removalPath='/api/folders/{id}/removal'
add(bookmarks,'get',removalPath,'Review folder removal',
  'Count all descendants and return a confirmation token. A null parentName means Home.',
  response('Folder details and recursive counts.',object({name,parentName:{...string,nullable:true},...totals,token:string}),
    {name:'Reading',parentName:null,links:8,folders:2,token:'<confirmation token>'}),{parameters:params,errors:[403,404]})
add(bookmarks,'post',removalPath,'Remove a reviewed folder',
  'Use keep to move direct children into the folder’s position, preserving nested folders. Use delete to permanently remove the entire subtree. Review again after any dashboard change.',
  response('Removed folder ID.',object({deleted:id}),{deleted:23}),{
    parameters:params,errors:[...writeErrors,404,409],confirm:'Remove the reviewed folder with the selected action?',
    requestBody:body(object({action:{...string,enum:['keep','delete']},token:string}),{action:'keep',token:'<confirmation token>'})})
add(bookmarks,'delete','/api/items/{id}','Delete a bookmark or folder',
  'Immediately deletes all descendants. Use the folder removal endpoints to review counts or keep the contents.',
  response('Deleted item ID.',object({deleted:id}),{deleted:23}),{
    parameters:params,errors:[403,404],confirm:'Permanently delete this item and everything inside it?'})

const icons='Icons & suggestions'
add(icons,'get','/api/icons','List built-in icons',
  'Search the returned names, slugs and optional keywords locally. Use the slug to request an SVG.',
  response('Bundled icon catalogue.',array(object({slug:string,name:string,collection:string,keywords:array(string)},['slug','name','collection'])),
    [{slug:'local-video',name:'Video',collection:'dashboard',keywords:['media','movies','tv','videos']}]))
add(icons,'get','/icons/{slug}.svg','Get an SVG icon',
  'Use a slug without the extension. Save this path as the image with imageSource set to library.',
  response('SVG image.',string,undefined,'image/svg+xml'),{
    parameters:[{in:'path',name:'slug',required:true,description:'Icon slug from GET /api/icons.',schema:{...string,pattern:'^[a-z0-9_-]+$'},example:'local-video'}],errors:[404]})
add(icons,'get','/api/suggest','Check the matching provider',
  'Checks configuration without contacting a provider or revealing credentials.',
  response('Active provider.',object({provider:{...string,enum:['local','openai','gemini']},directLookup:{type:'boolean'},searchProviders:array(string)}),{provider:'local',directLookup:true,searchProviders:[]}))
add(icons,'post','/api/suggest','Suggest a name and artwork',
  'Provide a name, URL or raster image. Folders use a category icon and no URL. For an online match, keep the returned image and imageSource together. Otherwise use /icons/{icon}.svg. Paid AI and image-search calls are rate-limited; a limited call falls back without contacting the provider and reports rateLimited. Failed suggestions are cached for one minute. This does not save a bookmark.',
  response('Suggested artwork.',object({name,icon:string,status:{...string,enum:['offline','direct','ai','unavailable']},provider:string,
    image,imageSource,alternative:object({image,imageSource}),alternatives:array(object({image,imageSource})),
    cached:{type:'boolean'},rateLimited:{type:'boolean'},retryAfterSeconds:{type:'integer'},lookupReason:string,searchStatus:string,verification:{...string,enum:['matched','uncertain','failed']}},['name','icon','status']),{name:'Python',icon:'local-python',status:'offline'}),{
    requestBody:body({type:'object',properties:{
      searchProvider:{...string,enum:['','brave','serpapi'],description:'Opt-in fallback for manual online logo lookup.'},
      searchTerm:{...string,maxLength:80,description:'Public brand name to force extra image search.'},
      verify:{type:'boolean',description:'Allow an additional AI request with the shortlisted thumbnails during online lookup.'},
      online:{type:'boolean',default:false,description:'Allow direct lookup in auto mode without AI keys.'},refresh:{type:'boolean',description:'Bypass cached logo suggestions.'},kind:{...string,enum:['link','folder'],default:'link',description:'Link or folder. Defaults to link.'},name,url:{...url,description:'HTTP or HTTPS URL to inspect. Credentials, paths, queries and fragments are not sent to providers or stored.'},
      image:{...string,nullable:true,maxLength:500000,description:'Optional PNG, JPEG or WebP data URL of at most 500,000 bytes.'}}},{kind:'link',name:'Python',url:'https://python.org'}),
    errors:[...writeErrors,429],confirm:'Matching may contact the public website and logo services, send the registered domain, name and image to your AI provider and use paid quota. Continue?'})

add('Settings','get','/api/settings','Read appearance settings','Returns the shared title, theme, tile limit and link target.',
  response('Current settings.',appearance,settings))
add('Settings','put','/api/settings','Update appearance settings','Title and theme are required. Omit tilesPerRow or linkTarget to keep its current value. Reload the dashboard to see the changes.',
  response('Saved settings.',appearance,settings),{requestBody:body({...appearance,required:['title','theme']},settings),errors:writeErrors,
    confirm:'Change appearance settings for everyone using this dashboard?'})

add('Database','get','/api/database/export','Download a backup',
  'Downloads a SQLite snapshot containing all links, folders, images and appearance settings. Keep the file private. Only one database export, preview or restore runs at a time; concurrent requests return 429.',
  response('SQLite file.',binary,undefined,'application/vnd.sqlite3'),{errors:[429]})
add('Database','post','/api/database/preview','Review a backup',
  'Upload a TZLab Dash SQLite file up to 128 MiB containing at most 96 MiB of stored bookmark text and images. Review the counts and copy the token for import. Older backups may have null appearance settings. No data is changed. Returns 429 while another database operation is running.',
  response('Backup details and confirmation token.',object({...totals,appearance:{...appearance,nullable:true},current:object(totals),token:string}),
    {...counts,appearance:settings,current:counts,token:'<confirmation token>'}),{requestBody:backup,errors:[...writeErrors,429]})
add('Database','post','/api/database/import','Restore a backup',
  'Use the same file and token as the preview. A change to the file or dashboard, or a server restart, requires a fresh preview. The server first saves a timestamped pre-restore snapshot beside the database file, keeping the three most recent. Download a backup first to keep your own copy. Returns 429 while another database operation is running.',
  response('Restored counts and settings.',object({...totals,appearance}),{...counts,appearance:settings}),{
    requestBody:backup,parameters:[{name:'X-Backup-Token',in:'header',required:true,schema:string,description:'Token from POST /api/database/preview.'}],
    errors:[...writeErrors,409,429],confirm:'Replace the entire shared dashboard with this backup? This cannot be undone.'})
export default docs
