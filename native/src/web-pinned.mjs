// Browser adapter for the standalone kit. Only the installed SDK supplies
// modules. The snapshot selects one of the two trusted project parsers.
import {checkSDK as standard} from './provenance.mjs';

function usesUnits(files) {
  const raw = files?.get('pside.json') ?? files?.get('source/pside.json');
  return raw && JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw)).format === 'units-v1';
}
async function installed() {
  try {
    return await import('./units/network/unit-project.mjs');
  } catch (cause) {
    throw Error('Units SDK unavailable. Run psidk install --sdk units --dest ../sdk and start ../sdk/psidk web.',{cause});
  }
}
export async function checkPinned(files) {
  if (!usesUnits(files)) return standard(files);
  await installed();
  const {checkSDK}=await import('./units/network/provenance.mjs');
  return checkSDK(files);
}
export async function toolchain(files) {
  if (!usesUnits(files)) return import('./verify.mjs');
  const kit = await installed();
  return {
    ...kit,
    async buildWithArtifacts(source, log, preview, context) {
      const {resolveBuildProfile,stampProfile}=await import('./units/build-profiles.mjs');
      const recipe=resolveBuildProfile(source);
      const built=await kit.buildWithArtifacts(source,log,preview,{...context,recipe});
      stampProfile(built.files,source,recipe);
      return built;
    },
    async verifyBundle(bundle,log,expected) {
      const report=await kit.verifyBundle(bundle,log,expected);
      if(report.counts) {
        // Only unchanged, supplied site assets are static. The locked web
        // bundler emits scripts and styles and rewrites the HTML entry.
        const source=kit.extractSource(bundle);
        const web=JSON.parse(new TextDecoder().decode(source.get('pside.json'))).web!==undefined;
        for (const file of report.files) {
          if(!source.has(file.path) || (web && file.path==='site/index.html'))file.kind='generated';
        }
        report.counts.generated=report.files.filter(f=>f.kind==='generated' && f.status==='match').length;
      }
      return report;
    },
    verify(source,release,log) {
      const output = new Map([...release].filter(([path])=>!path.startsWith('source/')));
      return kit.verifyBundle(kit.withSource(source,output),log);
    },
  };
}
