// Bundle the *test* adapter from the same checkout used to build the browser
// validator. This never changes the chain's Supervisor, the compiler, or a CID.
// Build inputs: esbuild 0.28.2, @noble/curves 1.9.7 and @noble/hashes 1.8.0.
// Node and these packages are build tools only. No network module loads at runtime.
import {resolve, dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {readFileSync,cpSync,mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
const here=dirname(fileURLToPath(import.meta.url));
const [, , checkout, outfile, modules]=process.argv;
if (!checkout || !outfile) throw Error("Usage: node build-test-host.mjs PSIBASE_SOURCE OUTPUT_JS [NODE_MODULES]");
const source=resolve(checkout,"packages/user");
const supervisor=join(source,"Supervisor/ui/src");
const common=join(source,"CommonApi/common/packages/common-lib/src");
const paths=modules?[resolve(modules)]:[];
const esbuild=createRequire(import.meta.url)(modules?join(paths[0],"esbuild"):"esbuild");
const scratch=mkdtempSync(join(tmpdir(),"psinodew-host-"));
try {
// Use the pin's own PSIO query preparation, isolated from the source tree.
const psio=resolve(checkout,"external/psio/js");
mkdirSync(join(scratch,"tools"));
cpSync(join(psio,"tools/pql-prepare.mjs"),join(scratch,"tools/pql-prepare.mjs"));
cpSync(join(psio,"package.json"),join(scratch,"package.json"));
await esbuild.build({entryPoints:[join(psio,"src/pql-prepare.ts")],outfile:join(scratch,"dist/pql-prepare.js"),
    bundle:true,platform:"node",target:"node20",format:"esm",nodePaths:paths});
execFileSync(process.execPath,[resolve(checkout,"packages/prepare-page-queries.mjs"),
    "--tool",join(scratch,"tools/pql-prepare.mjs"),"--schema",resolve(checkout,"packages/system/AuthSig/schema.bin"),
    "--queries",join(supervisor,"queries"),"--out",join(scratch,"generated"),"--stamp",join(scratch,"queries.stamp")]);
await esbuild.build({
    entryPoints:[join(here,"test-host.ts")], outfile, platform:"browser", target:"es2022", bundle:true,
    minify:true, format:"esm", nodePaths:paths,
    alias:{
        "psibase-codec":resolve(checkout,"packages/shared-ui/lib/account-codec.ts"),
        "psio/pql-runtime":join(psio,"src/pql-runtime.ts"),
        "@psibase/common-lib/messaging":join(common,"messaging/index.ts"),
        "@psibase/common-lib/rpc":join(common,"rpc.ts"),
        "psibase-host":join(supervisor,"host")
    },
    plugins:[{
        name:"psinodew-test-accounts",
        setup(build) {
            build.onResolve({filter:/^\.\/deps$/},a=>a.importer===join(supervisor,"host/frame.ts")?{path:join(here,"test-events.ts")}:null);
            build.onLoad({filter:/\/host\/codec\.ts$/},a=>({
                loader:"ts",contents:readFileSync(a.path,"utf8")+"\nexport {EventSocketRequest,EventSocketMessage};"
            }));
            build.onResolve({filter:/^@psibase\/common-lib$/},()=>({path:"common",namespace:"common"}));
            build.onLoad({filter:/.*/,namespace:"common"},()=>({contents:'export * as transactionBytes from "./transaction-bytes.ts"; export {siblingUrl} from "./rpc.ts"; export {takeDockPreferences} from "./dock.ts";',resolveDir:common}));
            build.onResolve({filter:/^\.\/generated\/.*\.pql$/},a=>({path:join(scratch,a.path+".ts")}));
            // The frame receives a sandbox session instead of reading a real
            // key store. Run it in the supported ?host=frame test mode.
            build.onResolve({filter:/^\.\/session-reader$/},a=>a.importer===join(supervisor,"host/frame.ts")?{path:join(here,"test-session.ts")}:null);
            build.onResolve({filter:/^\.\/worker\.ts\?worker&url$/},()=>({path:"no-shared-worker",namespace:"local"}));
            build.onLoad({filter:/.*/,namespace:"local"},()=>({contents:'export default null;'}));
        }
    }]
});

} finally { rmSync(scratch,{recursive:true,force:true}); }
