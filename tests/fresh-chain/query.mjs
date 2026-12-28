import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
const sdk=process.env.PQL_SDK;
const {loadSchema,prepareArtifact,typedArtifact}=await import(pathToFileURL(sdk+'/pql-prepare.js'))
const {pqlQuery}=await import(pathToFileURL(sdk+'/pql-runtime.js'))
const schema=loadSchema(new Uint8Array(fs.readFileSync('schema.bin')))
const query=pqlQuery(typedArtifact(prepareArtifact(schema,fs.readFileSync('query.graphql','utf8'),{})))
if(process.argv[2]==='read'){
  const reply=query.read(new Uint8Array(fs.readFileSync(process.argv[3])))
  if(reply.kind!=='data'||reply.errors.length)throw Error(JSON.stringify(reply))
  console.log(JSON.stringify(reply.data,(k,v)=>typeof v==='bigint'?String(v):v instanceof Uint8Array?Array.from(v):v))
}else fs.writeFileSync('query.bin',query.request({}))
